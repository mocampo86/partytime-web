import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { app, HttpRequest, InvocationContext, type HttpFunctionOptions } from '@azure/functions';
import { describe, expect, it, vi } from 'vitest';
import * as runtime from '../src/dependencies.js';
import {
  handleDeleteAdminRsvp, handleExportAdminRsvpsCsv, handleListAdminRsvps, handleSubmitRsvp,
} from '../src/handlers.js';
import { InMemoryRsvpStore } from '../src/memoryStore.js';
import { adminRequest, adminUserId, eventA, eventB, rsvpRequest, sampleRecord, testDependencies } from './helpers.js';

const payload = { guestName: 'Persona invitada', attendance: 'yes', companions: 1, message: '' };

describe('frontera administrativa', () => {
  it('protege cada registro HTTP privado en SWA y en la Function antes de tocar storage', async () => {
    const deps = testDependencies();
    const registry: { method: string; options: HttpFunctionOptions }[] = [];
    const rules = JSON.parse(readFileSync('../public/staticwebapp.config.json', 'utf8')).routes as {
      route: string; methods?: string[]; allowedRoles?: string[];
    }[];
    const storeCalls = (['listRsvps', 'deleteRsvp', 'purgeExpired', 'hitRateLimit', 'createRsvp'] as const)
      .map(key => vi.spyOn(deps.store, key));
    const params = { eventId: eventA.id, responseId: sampleRecord().id };
    try {
      vi.spyOn(runtime, 'createRuntimeDependencies').mockReturnValue(deps);
      vi.spyOn(app, 'http').mockImplementation((_name, options) => {
        registry.push({ method: options.methods![0]!, options });
      });
      for (const [name, method] of [['get', 'GET'], ['post', 'POST'], ['deleteRequest', 'DELETE']] as const) {
        vi.spyOn(app, name).mockImplementation((_name, options) => { registry.push({ method, options }); });
      }
      await import('../src/index.js');
      expect(registry.map(({ method, options }) => `${method} ${options.route}`).sort()).toEqual([
        'GET galleries/{eventId}', 'POST galleries/{eventId}/session', 'GET galleries/{eventId}/photos',
        'POST galleries/{eventId}/photos/resolve', 'POST galleries/{eventId}/selections',
        'POST invitations/{eventId}/rsvp', 'GET rsvp-admin/events', 'GET rsvp-admin/events/{eventId}/rsvps',
        'GET rsvp-admin/events/{eventId}/rsvps.csv', 'DELETE rsvp-admin/events/{eventId}/rsvps/{responseId}',
        'POST rsvp-admin/retention-purge',
        'GET invitation-admin/invitations', 'POST invitation-admin/invitations',
        'GET invitation-admin/invitations/{id}', 'PUT invitation-admin/invitations/{id}',
        'GET invitation-admin/invitations/{id}/preview', 'POST invitation-admin/invitations/{id}/archive',
        'POST invitation-admin/invitations/{id}/publish',
      ].sort());
      for (const { method, options } of registry) {
        const path = `/api/${options.route}`.replace('{eventId}', params.eventId).replace('{responseId}', params.responseId);
        const rule = rules.find(r => (!r.methods || r.methods.includes(method)) &&
          (r.route.endsWith('*') ? path.startsWith(r.route.slice(0, -1)) : path === r.route));
        if (options.route?.startsWith('galleries/')) {
          vi.stubEnv('GALLERY_EVENTS_JSON', '[]');
          expect(rule?.allowedRoles ?? ['anonymous']).toContain('anonymous');
          const req = new HttpRequest({method,url:`http://localhost${path}`,params});
          expect(await options.handler(req,new InvocationContext())).toMatchObject({status:404});
          continue;
        }
        if (options.route === 'invitations/{eventId}/rsvp') {
          expect(rule?.allowedRoles ?? ['anonymous']).toContain('anonymous');
          continue;
        }
        if (options.route?.startsWith('invitation-admin/')) {
          expect(rule?.allowedRoles, path).toEqual(['invitation_admin']);
          vi.stubEnv('RSVP_INGRESS', 'managed-swa');
          for (const principal of ['not-json', Buffer.from(JSON.stringify({
            identityProvider: 'github', userId: adminUserId, userRoles: ['authenticated', 'invitation_admin'],
          })).toString('base64')]) {
            const req = new HttpRequest({ method, url: `http://localhost${path}`,
              headers: { 'x-ms-client-principal': principal } });
            expect(await options.handler(req, new InvocationContext()), path)
              .toMatchObject({ status: 401, headers: { 'Cache-Control': 'no-store' } });
          }
          for (const [ingress, roles, status] of [
            ['managed-swa', undefined, 401], ['managed-swa', ['authenticated', 'rsvp_admin'], 403],
            ['managed-swa', ['invitation_admin'], 401], ['', ['authenticated', 'invitation_admin'], 403],
          ] as const) {
            vi.stubEnv('RSVP_INGRESS', ingress);
            const req = roles ? adminRequest(method, path.slice('/api'.length), {}, {}, adminUserId, [...roles]) :
              new HttpRequest({ method, url: `http://localhost${path}` });
            const result = await options.handler(req, new InvocationContext());
            expect(result, path).toMatchObject({ status, headers: { 'Cache-Control': 'no-store' } });
          }
          continue;
        }
        expect(rule?.allowedRoles, path).toEqual(['rsvp_admin']);
        const invoke = async (request: HttpRequest) =>
          (await options.handler(request, new InvocationContext()) as { status: number }).status;
        deps.config.managedSwaIngress = true;
        for (const principal of [undefined, 'invalid', Buffer.from(JSON.stringify({
          identityProvider: 'github', userId: adminUserId, userRoles: ['authenticated', 'rsvp_admin'],
        })).toString('base64')]) {
          expect(await invoke(new HttpRequest({ method, url: `http://localhost${path}`, params,
            headers: principal ? { 'x-ms-client-principal': principal } : {},
          })), path).toBe(401);
        }
        const privatePath = path.slice('/api'.length);
        expect(await invoke(adminRequest(method, privatePath, params, {}, adminUserId, ['rsvp_admin']))).toBe(401);
        expect(await invoke(adminRequest(method, privatePath, params, {}, adminUserId, ['authenticated']))).toBe(403);
        deps.config.managedSwaIngress = false;
        expect(await invoke(adminRequest(method, privatePath, params))).toBe(403);
      }
      for (const spy of storeCalls) expect(spy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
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

  it('cabeceras verificadas de SWA separan el cupo por cliente aunque incluyan puertos', async () => {
    const deps = testDependencies({ createId: randomUUID });
    deps.config.rateLimitMaxRequests = 1;
    const submit = (ip: string) => handleSubmitRsvp(rsvpRequest(eventA.id, payload, randomUUID(),
      { 'x-forwarded-for': `${ip}:5500, 20.205.82.199:46830` }), undefined, deps);
    expect((await submit('203.0.113.10')).status).toBe(201);
    expect((await submit('203.0.113.11')).status).toBe(201);
  });

  it.each([
    [true, '198.51.100.1, 203.0.113.10:5500, 20.205.82.199:46830', '198.51.100.2, 203.0.113.11:5500, 20.205.82.199:46830'],
    [true, 'invalid-a', 'invalid-b'],
    [false, '192.0.2.1', '192.0.2.2'],
  ] as const)('cabeceras no confiables o ambiguas no multiplican el cupo', async (trust, first, second) => {
    const deps = testDependencies({ createId: randomUUID });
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
