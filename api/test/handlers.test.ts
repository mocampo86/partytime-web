import { randomUUID } from 'node:crypto';
import { HttpRequest } from '@azure/functions';
import { describe, expect, it } from 'vitest';
import {
  handleDeleteAdminRsvp,
  handleExportAdminRsvpsCsv,
  handleListAdminEvents,
  handleListAdminRsvps,
  handleRetentionPurge,
  handleSubmitRsvp,
} from '../src/handlers.js';
import { InMemoryRsvpStore } from '../src/memoryStore.js';
import type { RsvpStore } from '../src/store.js';
import {
  adminRequest,
  adminUserId,
  demoEvent,
  disabledEvent,
  draftEvent,
  eventA,
  eventB,
  otherAdminUserId,
  rsvpRequest,
  sampleRecord,
  testDependencies,
} from './helpers.js';

const validBody = {
  guestName: 'Invitado Uno',
  attendance: 'yes',
  companions: 2,
  message: 'Nos vemos',
};

async function responseJson(response: { jsonBody?: unknown }) {
  return response.jsonBody as { error?: { code: string }; [key: string]: unknown };
}

function responseText(response: unknown) {
  const body = (response as { body?: unknown }).body;
  return typeof body === 'string' ? body : '';
}

describe('POST /api/invitations/{eventId}/rsvp', () => {
  it('rechaza un evento inexistente sin exponer configuración', async () => {
    const response = await handleSubmitRsvp(
      rsvpRequest('99999999-9999-4999-8999-999999999999', validBody),
      undefined,
      testDependencies(),
    );

    expect(response.status).toBe(404);
    expect((await responseJson(response)).error?.code).toBe('event_not_found');
  });

  it.each([
    ['borrador', draftEvent],
    ['demostración', demoEvent],
  ])('rechaza un evento %s', async (_label, event) => {
    const response = await handleSubmitRsvp(
      rsvpRequest(event.id, validBody),
      undefined,
      testDependencies({}, [event]),
    );

    expect(response.status).toBe(404);
    expect((await responseJson(response)).error?.code).toBe('event_not_found');
  });

  it('rechaza un evento con RSVP deshabilitado', async () => {
    const response = await handleSubmitRsvp(
      rsvpRequest(disabledEvent.id, validBody),
      undefined,
      testDependencies({}, [disabledEvent]),
    );

    expect(response.status).toBe(409);
    expect((await responseJson(response)).error?.code).toBe('rsvp_disabled');
  });

  it('guarda una confirmación válida una sola vez por clave de idempotencia', async () => {
    const store = new InMemoryRsvpStore();
    const dependencies = testDependencies({ store });
    const request = rsvpRequest(eventA.id, validBody);

    const first = await handleSubmitRsvp(request, undefined, dependencies);
    const replay = await handleSubmitRsvp(
      rsvpRequest(eventA.id, validBody),
      undefined,
      dependencies,
    );

    expect(first.status).toBe(201);
    expect(replay.status).toBe(200);
    expect(await store.listRsvps(eventA.id)).toHaveLength(1);
    expect((await store.listRsvps(eventA.id))[0]?.guestName).toBe('Invitado Uno');
  });

  it('rechaza una clave de idempotencia reutilizada con contenido distinto', async () => {
    const dependencies = testDependencies();
    const first = await handleSubmitRsvp(
      rsvpRequest(eventA.id, validBody),
      undefined,
      dependencies,
    );
    const conflict = await handleSubmitRsvp(
      rsvpRequest(eventA.id, { ...validBody, companions: 1 }),
      undefined,
      dependencies,
    );

    expect(first.status).toBe(201);
    expect(conflict.status).toBe(409);
    expect((await responseJson(conflict)).error?.code).toBe('idempotency_conflict');
  });

  it('rechaza payload, tipo de contenido y claves de idempotencia inválidas', async () => {
    const dependencies = testDependencies();
    const invalidJson = new HttpRequest({
      method: 'POST',
      url: `http://localhost/api/invitations/${eventA.id}/rsvp`,
      params: { eventId: eventA.id },
      headers: {
        'content-type': 'application/json',
        'idempotency-key': '77777777-7777-4777-8777-777777777777',
      },
      body: { string: '{' },
    });

    const badType = rsvpRequest(eventA.id, validBody, undefined, {
      'content-type': 'text/plain',
    });
    const missingKey = new HttpRequest({
      method: 'POST',
      url: `http://localhost/api/invitations/${eventA.id}/rsvp`,
      params: { eventId: eventA.id },
      headers: { 'content-type': 'application/json' },
      body: { string: JSON.stringify(validBody) },
    });

    expect((await handleSubmitRsvp(badType, undefined, dependencies)).status).toBe(400);
    expect((await handleSubmitRsvp(missingKey, undefined, dependencies)).status).toBe(400);
    expect(
      ((await responseJson(await handleSubmitRsvp(invalidJson, undefined, dependencies))).error?.code),
    ).toBe('invalid_json');
  });

  it('rechaza acompañantes fuera del rango autorizado del evento', async () => {
    const response = await handleSubmitRsvp(
      rsvpRequest(eventA.id, { ...validBody, companions: 4 }),
      undefined,
      testDependencies(),
    );

    expect(response.status).toBe(400);
    expect((await responseJson(response)).error?.code).toBe('invalid_request');
  });

  it('rechaza payloads demasiado grandes y limita reintentos por IP/evento', async () => {
    const store = new InMemoryRsvpStore();
    const dependencies = testDependencies({ store });
    const oversized = rsvpRequest(
      eventA.id,
      { ...validBody, message: 'x'.repeat(9_000) },
      undefined,
      { 'content-length': '9001' },
    );
    expect((await handleSubmitRsvp(oversized, undefined, dependencies)).status).toBe(413);

    for (let index = 0; index < 5; index += 1) {
      await handleSubmitRsvp(rsvpRequest(eventA.id, validBody, randomUUID()), undefined, dependencies);
    }
    const limited = await handleSubmitRsvp(
      rsvpRequest(eventA.id, validBody, randomUUID()),
      undefined,
      dependencies,
    );
    expect(limited.status).toBe(429);
    expect((limited.headers as Record<string, string> | undefined)?.['Retry-After']).toBeDefined();
  });

  it('devuelve 503 cuando falla el almacenamiento', async () => {
    const store: RsvpStore = {
      async hitRateLimit() {
        return { allowed: true };
      },
      async createRsvp() {
        throw new Error('table unavailable');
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
    };
    const response = await handleSubmitRsvp(
      rsvpRequest(eventA.id, validBody),
      undefined,
      testDependencies({ store }),
    );

    expect(response.status).toBe(503);
    expect((await responseJson(response)).error?.code).toBe('storage_unavailable');
  });
});

describe('API administrativa', () => {
  it('exige Entra y el rol rsvp_admin', async () => {
    const dependencies = testDependencies();
    const anonymous = new HttpRequest({ method: 'GET', url: 'http://localhost/api/rsvp-admin/events' });
    const authenticatedWithoutRole = adminRequest(
      'GET',
      '/rsvp-admin/events',
      {},
      {},
      adminUserId,
      ['anonymous', 'authenticated'],
    );

    expect((await handleListAdminEvents(anonymous, undefined, dependencies)).status).toBe(401);
    expect(
      (await handleListAdminEvents(authenticatedWithoutRole, undefined, dependencies)).status,
    ).toBe(403);
  });

  it('un administrador sin asignaciones recibe una lista vacía', async () => {
    const deps = testDependencies();
    deps.config.adminAccessMap = {};
    const response = await handleListAdminEvents(adminRequest('GET', '/rsvp-admin/events'), undefined, deps);
    expect(response.status).toBe(200);
    expect(await responseJson(response)).toEqual({ events: [] });
  });

  it('lista solo eventos autorizados para el administrador', async () => {
    const dependencies = testDependencies({}, [eventA, eventB]);
    const response = await handleListAdminEvents(
      adminRequest('GET', '/rsvp-admin/events'),
      undefined,
      dependencies,
    );
    const body = await responseJson(response);

    expect(response.status).toBe(200);
    expect(body.events).toEqual([
      { id: eventA.id, slug: eventA.slug, title: eventA.title },
    ]);
  });

  it('autoriza consultas, exportación y eliminación por evento', async () => {
    const store = new InMemoryRsvpStore();
    const dependencies = testDependencies({ store }, [eventA, eventB]);
    await store.createRsvp(
      sampleRecord(),
      '99999999-9999-4999-8999-999999999999',
      'request-hash-a',
    );
    await store.createRsvp(
      sampleRecord({ id: '77777777-7777-4777-8777-777777777777', eventId: eventB.id }),
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'request-hash-b',
    );

    const allowedList = await handleListAdminRsvps(
      adminRequest('GET', `/rsvp-admin/events/${eventA.id}/rsvps`, { eventId: eventA.id }),
      undefined,
      dependencies,
    );
    const deniedList = await handleListAdminRsvps(
      adminRequest('GET', `/rsvp-admin/events/${eventB.id}/rsvps`, { eventId: eventB.id }),
      undefined,
      dependencies,
    );

    const allowedListBody = await responseJson(allowedList);
    expect(allowedList.status).toBe(200);
    expect(allowedListBody.total).toBe(1);
    expect(allowedListBody.summary).toMatchObject({
      total: 1,
      attending: 1,
      absent: 0,
      companions: 2,
      totalGuests: 3,
    });
    expect(allowedListBody.items).toEqual([
      {
        id: sampleRecord().id,
        guestName: sampleRecord().guestName,
        attendance: 'yes',
        companions: 2,
        message: 'Mensaje',
        createdAt: sampleRecord().createdAt,
      },
    ]);
    expect(deniedList.status).toBe(404);

    const csv = await handleExportAdminRsvpsCsv(
      adminRequest('GET', `/rsvp-admin/events/${eventA.id}/rsvps.csv`, { eventId: eventA.id }),
      undefined,
      dependencies,
    );
    expect(csv.status).toBe(200);
    expect(responseText(csv)).toContain('Invitado Uno');
    expect(responseText(csv)).not.toContain('Evento B');

    const deleted = await handleDeleteAdminRsvp(
      adminRequest(
        'DELETE',
        `/rsvp-admin/events/${eventA.id}/rsvps/${sampleRecord().id}`,
        { eventId: eventA.id, responseId: sampleRecord().id },
      ),
      undefined,
      dependencies,
    );
    expect(deleted.status).toBe(200);
    expect(await store.listRsvps(eventA.id)).toHaveLength(0);
    expect(await store.listRsvps(eventB.id)).toHaveLength(1);
  });

  it('sanitiza CSV contra inyección de fórmulas', async () => {
    const store = new InMemoryRsvpStore();
    const dependencies = testDependencies({ store });
    await store.createRsvp(
      sampleRecord({ guestName: '=2+5', message: '+cmd|/C calc' }),
      '99999999-9999-4999-8999-999999999999',
      'request-hash-csv',
    );

    const response = await handleExportAdminRsvpsCsv(
      adminRequest('GET', `/rsvp-admin/events/${eventA.id}/rsvps.csv`, { eventId: eventA.id }),
      undefined,
      dependencies,
    );

    expect(responseText(response)).toContain("'=2+5");
    expect(responseText(response)).toContain("'+cmd|/C calc");
    expect(responseText(response)).toMatch(/^\ufeff/);
  });

  it('purga solo los eventos autorizados', async () => {
    const store = new InMemoryRsvpStore();
    const dependencies = testDependencies({ store }, [eventA, eventB]);
    const expired = '2020-01-01T00:00:00.000Z';
    await store.createRsvp(
      sampleRecord({ expiresAt: expired }),
      randomUUID(),
      'request-hash-expired-a',
    );
    await store.createRsvp(
      sampleRecord({ id: '77777777-7777-4777-8777-777777777777', eventId: eventB.id, expiresAt: expired }),
      randomUUID(),
      'request-hash-expired-b',
    );

    const response = await handleRetentionPurge(
      adminRequest('POST', '/rsvp-admin/retention-purge'),
      undefined,
      dependencies,
    );

    expect(response.status).toBe(200);
    expect((await responseJson(response)).removed).toBe(1);
    expect(await store.listRsvps(eventA.id)).toHaveLength(0);
    expect(await store.listRsvps(eventB.id)).toHaveLength(1);
  });

  it('otro administrador autorizado no accede a datos del evento A', async () => {
    const store = new InMemoryRsvpStore();
    const dependencies = testDependencies({ store }, [eventA, eventB]);
    await store.createRsvp(sampleRecord(), randomUUID(), 'request-hash-list');

    const response = await handleListAdminRsvps(
      adminRequest(
        'GET',
        `/rsvp-admin/events/${eventA.id}/rsvps`,
        { eventId: eventA.id },
        {},
        otherAdminUserId,
      ),
      undefined,
      dependencies,
    );

    expect(response.status).toBe(404);
  });
});
