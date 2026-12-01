import { HttpRequest } from '@azure/functions';
import type { AuthorizedEvent, RsvpRecord } from '../src/contracts.js';
import type { ApiDependencies } from '../src/dependencies.js';
import { createTestDependencies } from '../src/handlers.js';
import { InMemoryRsvpStore } from '../src/memoryStore.js';

export const eventA: AuthorizedEvent = {
  id: '11111111-1111-4111-8111-111111111111',
  slug: 'evento-a',
  title: 'Evento A',
  status: 'published',
  rsvpEnabled: true,
  demo: false,
  maxCompanions: 3,
};

export const eventB: AuthorizedEvent = {
  ...eventA,
  id: '22222222-2222-4222-8222-222222222222',
  slug: 'evento-b',
  title: 'Evento B',
};

export const draftEvent: AuthorizedEvent = {
  ...eventA,
  id: '33333333-3333-4333-8333-333333333333',
  slug: 'evento-borrador',
  status: 'draft',
};

export const disabledEvent: AuthorizedEvent = {
  ...eventA,
  id: '44444444-4444-4444-8444-444444444444',
  slug: 'evento-sin-rsvp',
  rsvpEnabled: false,
};

export const demoEvent: AuthorizedEvent = {
  ...eventA,
  id: '55555555-5555-4555-8555-555555555555',
  slug: 'evento-demo',
  demo: true,
};

export const adminUserId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const otherAdminUserId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

export function testDependencies(
  overrides: Partial<ApiDependencies> = {},
  events: readonly AuthorizedEvent[] = [eventA],
) {
  return createTestDependencies({
    events,
    store: new InMemoryRsvpStore(),
    config: {
      managedSwaIngress: true,
      trustForwardedIp: true,
      tableName: 'Rsvps',
      rateLimitTableName: 'RsvpRateLimits',
      retentionDays: 365,
      rateLimitSecret: 'test-secret',
      rateLimitWindowSeconds: 60,
      rateLimitMaxRequests: 5,
      adminAccessMap: {
        [adminUserId]: [eventA.id],
        [otherAdminUserId]: [eventB.id],
      },
      storageConnectionString: 'UseDevelopmentStorage=true',
    },
    createId: () => '66666666-6666-4666-8666-666666666666',
    ...overrides,
  });
}

export function rsvpRequest(
  eventId: string,
  body: unknown,
  idempotencyKey = '77777777-7777-4777-8777-777777777777',
  headers: Record<string, string> = {},
) {
  return new HttpRequest({
    method: 'POST',
    url: `http://localhost/api/invitations/${eventId}/rsvp`,
    params: { eventId },
    headers: {
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
      'x-forwarded-for': '203.0.113.10',
      ...headers,
    },
    body: { string: JSON.stringify(body) },
  });
}

export function adminPrincipal(userId = adminUserId, roles = ['anonymous', 'authenticated', 'rsvp_admin']) {
  return Buffer.from(
    JSON.stringify({
      identityProvider: 'aad',
      userId,
      userDetails: 'admin@example.test',
      userRoles: roles,
    }),
    'utf8',
  ).toString('base64');
}

export function adminRequest(
  method: string,
  path: string,
  params: Record<string, string> = {},
  query: Record<string, string> = {},
  userId = adminUserId,
  roles?: string[],
) {
  return new HttpRequest({
    method,
    url: `http://localhost/api${path}`,
    params,
    query,
    headers: {
      'x-ms-client-principal': adminPrincipal(userId, roles),
    },
  });
}

export function sampleRecord(overrides: Partial<RsvpRecord> = {}): RsvpRecord {
  return {
    id: '88888888-8888-4888-8888-888888888888',
    eventId: eventA.id,
    guestName: 'Invitado Uno',
    attendance: 'yes',
    companions: 2,
    message: 'Mensaje',
    createdAt: '2026-11-26T12:00:00.000Z',
    status: 'submitted',
    expiresAt: '2027-11-26T12:00:00.000Z',
    ...overrides,
  };
}
