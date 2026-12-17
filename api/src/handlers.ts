import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { HttpRequest, InvocationContext } from '@azure/functions';
import {
  authorizeAdmin,
  isAuthorizedForEvent,
  parseAdminAccessMap,
  sha256Hex,
  type AdminAccessMap,
} from './auth.js';
import { parseForwardedClientIp } from './clientIp.js';
import { ConfigurationError, hmacSha256Hex } from './config.js';
import {
  RSVP_LIMITS,
  type AdminRsvpListItem,
  type AdminRsvpSummary,
  type ApiFailure,
  type AuthorizedEvent,
  type RsvpRecord,
} from './contracts.js';
import { rsvpsToCsv } from './csv.js';
import type { ApiDependencies } from './dependencies.js';
import { findAuthorizedEvent, toAdminEvent } from './eventCatalog.js';
import { errorResponse, isApiFailure, jsonResponse, textResponse } from './http.js';
import { DuplicateSubmissionError, IdempotencyConflictError } from './store.js';
import {
  isUuid,
  parseJsonBody,
  validateContentType,
  validateIdempotencyKey,
  validateRequestSize,
  validateRsvpBody,
} from './validation.js';

type AdminAuthorization = ReturnType<typeof authorizeAdmin>;

const internalError: ApiFailure = {
  status: 503,
  code: 'storage_unavailable',
  message: 'La confirmación no está disponible temporalmente. Intente nuevamente.',
};

const notFound: ApiFailure = {
  status: 404,
  code: 'not_found',
  message: 'El recurso solicitado no existe.',
};

const eventNotFound: ApiFailure = {
  status: 404,
  code: 'event_not_found',
  message: 'La invitación no existe o no admite confirmaciones.',
};

function failure(
  status: number,
  code: ApiFailure['code'],
  message: string,
  headers?: Record<string, string>,
): ApiFailure {
  return { status, code, message, ...(headers ? { headers } : {}) };
}

function logSafeError(context: InvocationContext | undefined, operation: string, error: unknown) {
  context?.error(
    JSON.stringify({
      event: 'rsvp_api_error',
      operation,
      errorType: error instanceof Error ? error.name : 'unknown',
    }),
  );
}

function dependencyFailure(error: unknown): ApiFailure {
  if (error instanceof ConfigurationError) {
    return failure(503, 'configuration_unavailable', 'El servicio no está configurado.');
  }
  return internalError;
}

function rateLimitBucket(request: HttpRequest, eventId: string, config: ApiDependencies['config']) {
  const peer = config.trustForwardedIp
    ? parseForwardedClientIp(request.headers.get('x-forwarded-for'))
    : undefined;
  const family = peer && isIP(peer);
  const ip = peer && family ? (family === 6 ? new URL(`http://[${peer}]/`).hostname : peer) : 'shared';
  return hmacSha256Hex(config.rateLimitSecret, `${ip}:${eventId}`);
}

function filterByAttendance(records: readonly RsvpRecord[], attendance: string | null) {
  if (!attendance || attendance === 'all') return records;
  if (attendance === 'yes' || attendance === 'no') {
    return records.filter((record) => record.attendance === attendance);
  }
  return [];
}

function sortedRecords(records: readonly RsvpRecord[]) {
  return [...records].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

function summarizeRecords(records: readonly RsvpRecord[]): AdminRsvpSummary {
  const attending = records.filter((record) => record.attendance === 'yes');
  return {
    total: records.length,
    attending: attending.length,
    absent: records.length - attending.length,
    companions: attending.reduce((total, record) => total + record.companions, 0),
    totalGuests: attending.reduce((total, record) => total + 1 + record.companions, 0),
  };
}

function toAdminRsvpListItem(record: RsvpRecord): AdminRsvpListItem {
  const { id, guestName, attendance, companions, message, createdAt } = record;
  return { id, guestName, attendance, companions, message, createdAt };
}

function parsePageQuery(request: HttpRequest) {
  const limitValue = request.query.get('limit');
  const offsetValue = request.query.get('offset');
  const limit = limitValue === null ? 100 : Number(limitValue);
  const offset = offsetValue === null ? 0 : Number(offsetValue);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    return failure(400, 'invalid_request', 'El parámetro limit debe ser un entero entre 1 y 200.');
  }
  if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) {
    return failure(400, 'invalid_request', 'El parámetro offset no es válido.');
  }
  return { limit, offset };
}

function parseAttendanceQuery(request: HttpRequest) {
  const attendance = request.query.get('attendance') ?? 'all';
  if (!['all', 'yes', 'no'].includes(attendance)) {
    return failure(400, 'invalid_request', 'El filtro attendance debe ser all, yes o no.');
  }
  return attendance;
}

function getAuthorizedEventOrFailure(
  eventId: string | undefined,
  authorization: Extract<AdminAuthorization, { ok: true }>,
  events: readonly AuthorizedEvent[],
) {
  if (!eventId || !isUuid(eventId) || !isAuthorizedForEvent(authorization.eventIds, eventId)) {
    return failure(404, 'not_found', 'El evento no existe o no está autorizado.');
  }
  const event = findAuthorizedEvent(eventId, events);
  if (!event) return eventNotFound;
  return event;
}

export async function handleSubmitRsvp(
  request: HttpRequest,
  context: InvocationContext | undefined,
  dependencies: ApiDependencies,
) {
  try {
    const eventId = request.params.eventId;
    const event = findAuthorizedEvent(eventId, dependencies.events);
    if (!event || event.status !== 'published' || event.demo) {
      return errorResponse(eventNotFound);
    }
    if (!event.rsvpEnabled) {
      return errorResponse(
        failure(409, 'rsvp_disabled', 'Las confirmaciones no están habilitadas para este evento.'),
      );
    }

    const contentTypeFailure = validateContentType(request.headers.get('content-type'));
    if (contentTypeFailure) return errorResponse(contentTypeFailure);

    const declaredLength = Number(request.headers.get('content-length') ?? '');
    if (Number.isFinite(declaredLength) && declaredLength > RSVP_LIMITS.maxRequestBytes) {
      return errorResponse(
        failure(413, 'payload_too_large', 'La solicitud supera el tamaño permitido.'),
      );
    }

    const idempotencyKey = validateIdempotencyKey(request.headers.get('idempotency-key'));
    if (isApiFailure(idempotencyKey)) return errorResponse(idempotencyKey);

    const rateLimit = await dependencies.store.hitRateLimit(
      event.id,
      rateLimitBucket(request, event.id, dependencies.config),
      dependencies.config.rateLimitWindowSeconds,
      dependencies.config.rateLimitMaxRequests,
      dependencies.now(),
    );
    if (!rateLimit.allowed) {
      return errorResponse(
        failure(
          429,
          'rate_limited',
          'Demasiados intentos. Espere antes de volver a intentar.',
          {
            'Retry-After': String(
              rateLimit.retryAfterSeconds ?? dependencies.config.rateLimitWindowSeconds,
            ),
          },
        ),
      );
    }

    const bodyText = await request.text();
    const sizeFailure = validateRequestSize(
      Number.isFinite(declaredLength) ? declaredLength : undefined,
      bodyText,
    );
    if (sizeFailure) return errorResponse(sizeFailure);

    const parsedBody = parseJsonBody(bodyText);
    if (isApiFailure(parsedBody)) return errorResponse(parsedBody);
    const validatedBody = validateRsvpBody(
      parsedBody,
      event.maxCompanions ?? RSVP_LIMITS.companionsMax,
    );
    if (isApiFailure(validatedBody)) return errorResponse(validatedBody);

    const requestHash = sha256Hex(JSON.stringify(validatedBody));
    const now = dependencies.now();
    const record: RsvpRecord = {
      id: dependencies.createId(),
      eventId: event.id,
      ...validatedBody,
      createdAt: now.toISOString(),
      status: 'submitted',
      expiresAt: new Date(
        now.getTime() + dependencies.config.retentionDays * 24 * 60 * 60 * 1_000,
      ).toISOString(),
    };

    try {
      const result = await dependencies.store.createRsvp(record, idempotencyKey, requestHash);
      return jsonResponse(result.outcome === 'created' ? 201 : 200, {
        responseId: result.record.id,
        status: result.record.status,
        createdAt: result.record.createdAt,
      });
    } catch (error) {
      if (error instanceof IdempotencyConflictError) {
        return errorResponse(
          failure(
            409,
            'idempotency_conflict',
            'La clave de confirmación ya fue utilizada con otros datos.',
          ),
        );
      }
      if (error instanceof DuplicateSubmissionError) {
        return errorResponse(
          failure(409, 'duplicate_submission', 'Esta confirmación ya fue procesada.'),
        );
      }
      throw error;
    }
  } catch (error) {
    logSafeError(context, 'submitRsvp', error);
    return errorResponse(dependencyFailure(error));
  }
}

export async function handleListAdminEvents(
  request: HttpRequest,
  context: InvocationContext | undefined,
  dependencies: ApiDependencies,
) {
  try {
    const authorization = authorizeAdmin(request, dependencies.config);
    if (!authorization.ok) return errorResponse(authorization.failure);
    const allowedEventIds = new Set(authorization.eventIds);
    const events = dependencies.events
      .filter((event) => allowedEventIds.has(event.id.toLowerCase()))
      .map(toAdminEvent);
    return jsonResponse(200, { events });
  } catch (error) {
    logSafeError(context, 'listAdminEvents', error);
    return errorResponse(dependencyFailure(error));
  }
}

export async function handleListAdminRsvps(
  request: HttpRequest,
  context: InvocationContext | undefined,
  dependencies: ApiDependencies,
) {
  try {
    const authorization = authorizeAdmin(request, dependencies.config);
    if (!authorization.ok) return errorResponse(authorization.failure);
    const event = getAuthorizedEventOrFailure(
      request.params.eventId,
      authorization,
      dependencies.events,
    );
    if (isApiFailure(event)) return errorResponse(event);

    const page = parsePageQuery(request);
    if (isApiFailure(page)) return errorResponse(page);
    const attendance = parseAttendanceQuery(request);
    if (isApiFailure(attendance)) return errorResponse(attendance);

    const records = sortedRecords(await dependencies.store.listRsvps(event.id));
    const filteredRecords = filterByAttendance(records, attendance);
    const items = filteredRecords
      .slice(page.offset, page.offset + page.limit)
      .map(toAdminRsvpListItem);
    return jsonResponse(200, {
      items,
      total: filteredRecords.length,
      limit: page.limit,
      offset: page.offset,
      nextOffset:
        page.offset + page.limit < filteredRecords.length
          ? page.offset + page.limit
          : undefined,
      summary: summarizeRecords(records),
    });
  } catch (error) {
    logSafeError(context, 'listAdminRsvps', error);
    return errorResponse(dependencyFailure(error));
  }
}

export async function handleExportAdminRsvpsCsv(
  request: HttpRequest,
  context: InvocationContext | undefined,
  dependencies: ApiDependencies,
) {
  try {
    const authorization = authorizeAdmin(request, dependencies.config);
    if (!authorization.ok) return errorResponse(authorization.failure);
    const event = getAuthorizedEventOrFailure(
      request.params.eventId,
      authorization,
      dependencies.events,
    );
    if (isApiFailure(event)) return errorResponse(event);

    const attendance = parseAttendanceQuery(request);
    if (isApiFailure(attendance)) return errorResponse(attendance);
    const records = filterByAttendance(
      sortedRecords(await dependencies.store.listRsvps(event.id)),
      attendance,
    );
    return textResponse(200, rsvpsToCsv(records), 'text/csv; charset=utf-8', {
      'Content-Disposition': `attachment; filename="rsvps-${event.slug}.csv"`,
    });
  } catch (error) {
    logSafeError(context, 'exportAdminRsvpsCsv', error);
    return errorResponse(dependencyFailure(error));
  }
}

export async function handleDeleteAdminRsvp(
  request: HttpRequest,
  context: InvocationContext | undefined,
  dependencies: ApiDependencies,
) {
  try {
    const authorization = authorizeAdmin(request, dependencies.config);
    if (!authorization.ok) return errorResponse(authorization.failure);
    const event = getAuthorizedEventOrFailure(
      request.params.eventId,
      authorization,
      dependencies.events,
    );
    if (isApiFailure(event)) return errorResponse(event);
    const responseId = request.params.responseId;
    if (!responseId || !isUuid(responseId)) return errorResponse(notFound);

    const deleted = await dependencies.store.deleteRsvp(event.id, responseId);
    if (!deleted) return errorResponse(notFound);
    return jsonResponse(200, { deleted: true });
  } catch (error) {
    logSafeError(context, 'deleteAdminRsvp', error);
    return errorResponse(dependencyFailure(error));
  }
}

export async function handleRetentionPurge(
  request: HttpRequest,
  context: InvocationContext | undefined,
  dependencies: ApiDependencies,
) {
  try {
    const authorization = authorizeAdmin(request, dependencies.config);
    if (!authorization.ok) return errorResponse(authorization.failure);
    const removed = await dependencies.store.purgeExpired(
      authorization.eventIds,
      dependencies.now(),
    );
    return jsonResponse(200, { removed });
  } catch (error) {
    logSafeError(context, 'retentionPurge', error);
    return errorResponse(dependencyFailure(error));
  }
}

export function createTestDependencies(overrides: Partial<ApiDependencies>): ApiDependencies {
  return {
    config: {
      managedSwaIngress: false,
      trustForwardedIp: false,
      tableName: 'Rsvps',
      rateLimitTableName: 'RsvpRateLimits',
      retentionDays: 365,
      rateLimitSecret: 'test-secret',
      rateLimitWindowSeconds: 60,
      rateLimitMaxRequests: 5,
      adminAccessMap: parseAdminAccessMap('{}'),
      storageConnectionString: 'UseDevelopmentStorage=true',
    },
    events: [],
    store: {
      async createRsvp() {
        throw new Error('store not configured');
      },
      async listRsvps() {
        return [];
      },
      async deleteRsvp() {
        return false;
      },
      async purgeExpired() {
        return 0;
      },
      async hitRateLimit() {
        return { allowed: true };
      },
    },
    now: () => new Date('2026-11-26T12:00:00.000Z'),
    createId: () => randomUUID(),
    ...overrides,
  };
}
