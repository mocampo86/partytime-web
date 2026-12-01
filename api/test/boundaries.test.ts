import { randomUUID } from 'node:crypto';
import { HttpRequest } from '@azure/functions';
import { describe, expect, it } from 'vitest';
import {
  handleDeleteAdminRsvp, handleExportAdminRsvpsCsv, handleListAdminEvents,
  handleListAdminRsvps, handleRetentionPurge, handleSubmitRsvp,
} from '../src/handlers.js';
import { InMemoryRsvpStore } from '../src/memoryStore.js';
import { adminRequest, adminUserId, eventA, eventB, rsvpRequest, sampleRecord, testDependencies } from './helpers.js';

const payload = { guestName: 'Persona invitada', attendance: 'yes', companions: 1, message: '' };

describe('frontera administrativa', () => {
  it.each([
    handleListAdminEvents, handleListAdminRsvps, handleExportAdminRsvpsCsv,
    handleDeleteAdminRsvp, handleRetentionPurge,
  ])('rechaza peticiones antes de acceder al almacenamiento', async (handler) => {
    const deps = testDependencies();
    const params = { eventId: eventA.id, responseId: sampleRecord().id };
    for (const principal of [undefined, 'invalid', Buffer.from(JSON.stringify({
      identityProvider: 'github', userId: adminUserId, userRoles: ['authenticated', 'rsvp_admin'],
    })).toString('base64')]) {
      const request = new HttpRequest({
        method: 'GET', url: 'http://localhost/api/admin', params,
        headers: principal ? { 'x-ms-client-principal': principal } : {},
      });
      expect((await handler(request, undefined, deps)).status).toBe(401);
    }
    const noRole = adminRequest('GET', '/admin', params, {}, adminUserId, ['authenticated']);
    expect((await handler(noRole, undefined, deps)).status).toBe(403);
    deps.config.managedSwaIngress = false;
    expect((await handler(adminRequest('GET', '/admin', params), undefined, deps)).status).toBe(403);
  });

  it.each([handleListAdminRsvps, handleExportAdminRsvpsCsv, handleDeleteAdminRsvp])(
    'no permite consultar, exportar ni eliminar respuestas de otro evento', async (handler) => {
      const deps = testDependencies({}, [eventA, eventB]);
      const record = sampleRecord({ eventId: eventB.id });
      await deps.store.createRsvp(record, randomUUID(), 'hash');
      const response = await handler(adminRequest('GET', '/admin', {
        eventId: eventB.id, responseId: record.id,
      }), undefined, deps);
      expect(response.status).toBe(404);
      expect(JSON.stringify(response)).not.toContain(record.guestName);
      expect(await deps.store.listRsvps(eventB.id)).toHaveLength(1);
    });
});

describe('reintentos y retención', () => {
  it('dos envíos simultáneos reciben la misma confirmación', async () => {
    const deps = testDependencies({ createId: randomUUID });
    const responses = await Promise.all([0, 1].map(() =>
      handleSubmitRsvp(rsvpRequest(eventA.id, payload), undefined, deps)));
    expect(responses.map(r => r.status).sort()).toEqual([200, 201]);
    expect(responses[0]?.jsonBody).toEqual(responses[1]?.jsonBody);
    expect(await deps.store.listRsvps(eventA.id)).toHaveLength(1);
  });

  it.each([
    [true, '192.0.2.1, 203.0.113.1', '192.0.2.2, 203.0.113.1'],
    [true, 'invalid-a', 'invalid-b'],
    [false, '192.0.2.1', '192.0.2.2'],
  ] as const)('cabeceras no confiables no multiplican el cupo', async (trust, first, second) => {
    const deps = testDependencies();
    deps.config.trustForwardedIp = trust;
    deps.config.rateLimitMaxRequests = 1;
    const submit = (ip: string) => handleSubmitRsvp(rsvpRequest(eventA.id, payload, randomUUID(),
      { 'x-forwarded-for': ip }), undefined, deps);
    expect((await submit(first)).status).toBe(201);
    expect((await submit(second)).status).toBe(429);
  });

  it('la purga elimina marcadores y ventanas vencidos solo del evento autorizado', async () => {
    const store = new InMemoryRsvpStore();
    const start = new Date('2026-01-01T00:00:00Z');
    const end = new Date(start.getTime() + 60_000);
    const key = randomUUID();
    for (const event of [eventA, eventB]) {
      await store.createRsvp(sampleRecord({ eventId: event.id, expiresAt: end.toISOString() }), key, 'hash');
      await store.hitRateLimit(event.id, 'bucket', 60, 1, start);
    }
    await store.deleteRsvp(eventA.id, sampleRecord().id);
    await store.purgeExpired([eventA.id], start);
    await expect(store.createRsvp(sampleRecord(), key, 'hash')).rejects.toThrow();
    expect((await store.hitRateLimit(eventA.id, 'bucket', 60, 1, start)).allowed).toBe(false);
    await store.purgeExpired([eventA.id], end);
    expect((await store.createRsvp(sampleRecord(), key, 'hash')).outcome).toBe('created');
    expect((await store.hitRateLimit(eventA.id, 'bucket', 60, 1, start)).allowed).toBe(true);
    expect((await store.hitRateLimit(eventB.id, 'bucket', 60, 1, start)).allowed).toBe(false);
    expect((await store.createRsvp(sampleRecord({ eventId: eventB.id }), key, 'hash')).outcome).toBe('replayed');
  });
});
