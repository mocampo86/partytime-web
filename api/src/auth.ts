import { createHash } from 'node:crypto';
import type { RuntimeConfig } from './config.js';
import type { ApiFailure } from './contracts.js';

export type ClientPrincipal = {
  userId: string;
  identityProvider: string;
  roles: readonly string[];
};

export type AdminAccessMap = Readonly<Record<string, readonly string[]>>;

export type AuthorizationResult =
  | { ok: true; principal: ClientPrincipal; eventIds: readonly string[] }
  | { ok: false; failure: ApiFailure };

function unauthorized(): ApiFailure {
  return {
    status: 401,
    code: 'unauthorized',
    message: 'Se requiere iniciar sesión con Microsoft Entra.',
  };
}

function forbidden(): ApiFailure {
  return {
    status: 403,
    code: 'forbidden',
    message: 'No tiene autorización para administrar este recurso.',
  };
}

export function sha256Hex(value: string) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function parseClientPrincipalHeader(headerValue: string | null): ClientPrincipal | undefined {
  if (!headerValue || headerValue.length > 16_384) return undefined;

  try {
    const parsed = JSON.parse(Buffer.from(headerValue, 'base64').toString('utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;

    const candidate = parsed as {
      identityProvider?: unknown;
      userId?: unknown;
      userRoles?: unknown;
    };
    if (
      typeof candidate.identityProvider !== 'string' ||
      typeof candidate.userId !== 'string' ||
      !candidate.userId.trim() ||
      candidate.userId.length > 128 ||
      !Array.isArray(candidate.userRoles) ||
      candidate.userRoles.some((role) => typeof role !== 'string')
    ) {
      return undefined;
    }

    return {
      userId: candidate.userId,
      identityProvider: candidate.identityProvider,
      roles: candidate.userRoles,
    };
  } catch {
    return undefined;
  }
}

export function getClientPrincipal(request: { headers: Headers }): ClientPrincipal | undefined {
  return parseClientPrincipalHeader(request.headers.get('x-ms-client-principal'));
}

export function parseAdminAccessMap(value: string | undefined): AdminAccessMap {
  if (!value?.trim()) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('RSVP_ADMIN_EVENT_ACCESS_JSON no es JSON válido.');
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('RSVP_ADMIN_EVENT_ACCESS_JSON debe ser un objeto.');
  }

  return Object.fromEntries(
    Object.entries(parsed).map(([userId, eventIds]) => {
      if (
        !userId.trim() ||
        !Array.isArray(eventIds) ||
        eventIds.some((eventId) => typeof eventId !== 'string' || !eventId.trim())
      ) {
        throw new Error('RSVP_ADMIN_EVENT_ACCESS_JSON contiene una asignación inválida.');
      }
      return [
        userId.trim().toLowerCase(),
        [...new Set(eventIds.map((eventId) => eventId.toLowerCase()))],
      ];
    }),
  );
}

function requireOperatorRole(
  request: { headers: Headers },
  config: Pick<RuntimeConfig, 'managedSwaIngress'>,
  role: 'invitation_admin' | 'rsvp_admin',
): { ok: true; principal: ClientPrincipal } | { ok: false; failure: ApiFailure } {
  // The principal is injected by managed SWA, not a signed token for direct HTTP access.
  if (!config.managedSwaIngress) return { ok: false, failure: forbidden() };
  const principal = getClientPrincipal(request);
  if (!principal || principal.identityProvider !== 'aad' || !principal.roles.includes('authenticated')) {
    return { ok: false, failure: unauthorized() };
  }

  if (!principal.roles.includes(role)) {
    return { ok: false, failure: forbidden() };
  }

  return { ok: true, principal };
}

export function authorizeInvitationAdmin(request: { headers: Headers }, config: Pick<RuntimeConfig, 'managedSwaIngress'>) {
  return requireOperatorRole(request, config, 'invitation_admin');
}

export function authorizeAdmin(
  request: { headers: Headers },
  config: Pick<RuntimeConfig, 'managedSwaIngress' | 'adminAccessMap'>,
): AuthorizationResult {
  const result = requireOperatorRole(request, config, 'rsvp_admin');
  if (!result.ok) return result;
  const { principal } = result;
  const normalizedUserId = principal.userId.toLowerCase();
  const accessMap = config.adminAccessMap;
  const key = Object.hasOwn(accessMap, normalizedUserId) ? normalizedUserId : sha256Hex(normalizedUserId);
  const eventIds = Object.hasOwn(accessMap, key) ? accessMap[key]! : [];
  return { ok: true, principal, eventIds };
}

export function isAuthorizedForEvent(eventIds: readonly string[], eventId: string) {
  return eventIds.includes(eventId.toLowerCase());
}
