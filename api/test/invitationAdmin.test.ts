import { readFileSync } from 'node:fs';
import { HttpRequest, InvocationContext } from '@azure/functions';
import { describe, expect, it, vi } from 'vitest';
import { adminRoutes, invitationAdmin } from '../src/invitations/admin.js';
import { InvitationError } from '../src/invitations/model.js';
import { MemoryInvitationStorage, StoredInvitations, type InvitationRepository } from '../src/invitations/repository.js';
import { TableInvitationStorage } from '../src/invitations/table.js';
import { adminPrincipal } from './helpers.js';

const { status: _status, eventId: _id, ...pilot } = JSON.parse(readFileSync('../src/data/invitations/events/prueba-rsvp.json', 'utf8'));
const draft = { ...pilot, slug: 'fiesta-privada', schemaVersion: 1, timeZone: 'America/Montevideo' };
const memory = () => new StoredInvitations(new MemoryInvitationStorage(), true);
const principal = adminPrincipal('partytime-test', ['authenticated', 'invitation_admin']);
async function call(repo: InvitationRepository, op: keyof typeof adminRoutes, body?: unknown, id = '',
  etag?: string, query = '', extra: Record<string, string> = {}) {
  const response = await invitationAdmin(op, new HttpRequest({ method: adminRoutes[op][0], url: `http://localhost/api/test${query}`,
    params: { id }, headers: { 'x-ms-client-principal': principal, 'content-type': 'application/json',
      ...(etag && { 'if-match': etag }), ...extra },
    ...(body !== undefined && { body: { string: typeof body === 'string' ? body : JSON.stringify(body) } }),
  }), () => repo, true);
  expect(response.headers['Cache-Control']).toBe('no-store');
  return response;
}

describe('contrato HTTP privado', () => {
  it('mantiene el ETag, la vista previa privada y la copia publicada independientes', async () => {
    const repo = memory();
    const created = await call(repo, 'create', draft);
    expect(created.status).toBe(201);
    const { eventId, etag } = created.jsonBody as { eventId: string; etag: string };
    expect(await call(repo, 'create', draft)).toMatchObject({ status: 409 });
    expect(await call(repo, 'publish', undefined, eventId)).toMatchObject({ status: 428 });
    expect(await call(repo, 'publish', {}, eventId, etag)).toMatchObject({ status: 400 });
    const published = await call(repo, 'publish', undefined, eventId, etag);
    expect(published.status).toBe(200);
    expect(await call(repo, 'list')).toMatchObject({ jsonBody: { items: [{ pendingChanges: false }] } });
    const edited = { ...draft, slug: 'fiesta-editada' };
    expect(await call(repo, 'save', edited, eventId, etag)).toMatchObject({ status: 412 });
    const save = await call(repo, 'save', edited, eventId, (published.jsonBody as {etag:string}).etag);
    expect(save.status).toBe(200);
    const preview = await call(repo, 'preview', undefined, eventId);
    expect(preview.jsonBody).toEqual({ invitation: { ...edited, eventId, status: 'draft' } });
    expect(await call(repo, 'detail', undefined, eventId)).toMatchObject({ jsonBody: { record: {
      state: 'published', publicationVersion: 1, published: { slug: draft.slug }, updatedBy: 'partytime-test', publishedBy: 'partytime-test',
    } } });
    const summary = await call(repo, 'list', undefined, '', undefined, '?state=published');
    expect(summary.jsonBody).toEqual({ items: [expect.objectContaining({ eventId, pendingChanges: true, slug: edited.slug })] });
    expect(JSON.stringify(summary.jsonBody)).not.toContain('gallery');
    const archived = await call(repo, 'archive', undefined, eventId, (save.jsonBody as {etag:string}).etag);
    expect(archived.status).toBe(200);
    expect(await call(repo, 'publish', undefined, eventId, (archived.jsonBody as {etag:string}).etag)).toMatchObject({ status: 409 });
  });

  it('no propaga detalles de Azure ni del operador a errores o logs', async () => {
    const logHandler = vi.fn();
    const context = new InvocationContext({ logHandler });
    const error = Object.assign(new Error('AccountKey=clave-ficticia; request-id: interno'), {
      name: 'error de admin@example.test', response: { url: 'https://storage.invalid/?sig=ficticia' },
    });
    const response = await invitationAdmin('list', new HttpRequest({ method: 'GET',
      url: `http://localhost/api/test?slug=${draft.slug}`, headers: { 'x-ms-client-principal': principal },
    }), () => { throw error; }, true, context);
    expect(response.status).toBe(503);
    expect(response.headers['Cache-Control']).toBe('no-store');
    expect(response.jsonBody).toEqual({ error: { code: 'storage_unavailable', message: 'El almacenamiento no está disponible.' } });
    expect(logHandler.mock.calls).toEqual([['error', JSON.stringify({
      event: 'invitation_admin_api_error', operation: 'list', key: 'unavailable',
    })]]);
  });

  it.skipIf(process.env.TEST_INVITATIONS_AZURITE !== '1')('conserva el ETag de Tables entre HTTP y dos ediciones concurrentes', async () => {
    const connection = `DefaultEndpointsProtocol=http;AccountName=localinvites;AccountKey=${Buffer.alloc(32, 1).toString('base64')};TableEndpoint=http://127.0.0.1:18772/localinvites;`;
    const repo = new StoredInvitations(TableInvitationStorage.fromConnectionString(connection), true);
    const content = { ...draft, slug: `etag-${crypto.randomUUID()}` };
    const created = await call(repo, 'create', content);
    const { eventId, etag } = created.jsonBody as { eventId: string; etag: string };
    expect(etag).toMatch(/^W\/"datetime'.+'"$/);
    expect(created.headers).toMatchObject({ ETag: etag });
    const detail = await call(repo, 'detail', undefined, eventId);
    expect(detail).toMatchObject({ status: 200, headers: { ETag: etag }, jsonBody: { etag } });
    const writes = await Promise.all(['primera', 'segunda'].map(title =>
      call(repo, 'save', { ...content, event: { ...content.event, title } }, eventId, etag)));
    expect(writes.map(r => r.status).sort()).toEqual([200, 412]);
    expect(writes.find(r => r.status === 412)?.jsonBody).toMatchObject({ error: { code: 'etag_mismatch' } });
    const winner = writes.find(r => r.status === 200)!.jsonBody as { etag: string };
    expect(winner.etag).not.toBe(etag);
    expect(await call(repo, 'detail', undefined, eventId)).toMatchObject({
      headers: { ETag: winner.etag }, jsonBody: { etag: winner.etag },
    });
  });

  it('entrega limit=1 y el predeterminado al repositorio como en produccion', async () => {
    const repo = memory();
    const list = vi.spyOn(repo, 'list');
    expect((await call(repo, 'list', undefined, '', undefined, '?limit=1')).status).toBe(200);
    expect(list).toHaveBeenLastCalledWith(expect.anything(), { limit: 1 });
    expect((await call(repo, 'list')).status).toBe(200);
    expect(list).toHaveBeenLastCalledWith(expect.anything(), { limit: 20 });
  });

  it('registra el motivo del rechazo sin exponer datos de la solicitud', async () => {
    const repo = memory();
    const logHandler = vi.fn();
    const context = new InvocationContext({ logHandler });
    const get = (query = '', headers: Record<string, string> = {}, rpcQuery?: Record<string, string>) =>
      invitationAdmin('list', new HttpRequest({ method: 'GET', url: `http://localhost/api/test${query}`,
        headers: { 'x-ms-client-principal': principal, ...headers },
        ...(rpcQuery && { query: rpcQuery }) }), () => repo, true, context);

    expect((await get('?limit=1')).status).toBe(200);
    expect((await get('', { 'content-length': '0' })).status).toBe(200);
    expect((await get('?depurar=1')).status).toBe(400);
    // The managed runtime can deliver a query map that differs from the visible URL.
    expect((await get('', {}, { limit: '1', 'x-synthetic-internal': '1' })).status).toBe(400);
    expect((await get('?limit=1&limit=2')).status).toBe(400);
    expect((await get('?limit=0')).status).toBe(400);
    expect((await get('?state=otro')).status).toBe(400);
    expect((await get('', { 'content-length': 'abc' })).status).toBe(400);
    vi.spyOn(repo, 'list').mockRejectedValue(new InvitationError('invalid'));
    expect((await get('?limit=1')).status).toBe(400);

    const events = logHandler.mock.calls.map(([level, message]) => ({ level, ...JSON.parse(message as string) }));
    expect(events).toHaveLength(7);
    const allowedFields = new Set(['level', 'event', 'operation', 'lookup', 'key', 'reason', 'keyInUrl']);
    for (const e of events) {
      expect(e).toMatchObject({ level: 'warning', event: 'invitation_admin_request_rejected',
        operation: 'list', lookup: false });
      for (const field of Object.keys(e)) expect(allowedFields.has(field)).toBe(true);
    }
    expect(events.map(e => e.reason)).toEqual(['query_unknown', 'query_unknown', 'query_duplicate',
      'limit_invalid', 'state_invalid', 'content_length_malformed', 'repository_invalid']);
    expect(events[0]).toMatchObject({ key: 'invalid', keyInUrl: true });
    expect(events[1]).toMatchObject({ key: 'invalid', keyInUrl: false });
  });

  it('distingue un cuerpo entregado en un GET y una lectura fallida del stream', async () => {
    const repo = memory();
    const logHandler = vi.fn();
    const context = new InvocationContext({ logHandler });
    const getWithBody = (body: ReadableStream<Uint8Array>) => invitationAdmin('list', {
      method: 'GET', url: 'http://localhost/api/test', query: new URLSearchParams(), params: {},
      headers: new Headers({ 'x-ms-client-principal': principal }), body,
    } as unknown as HttpRequest, () => repo, true, context);

    const unexpected = await getWithBody(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('x')); controller.close(); },
    }));
    expect(unexpected.status).toBe(400);
    const failing = await getWithBody(new ReadableStream({
      start(controller) { controller.error(new Error('stream roto')); },
    }));
    expect(failing.status).toBe(400);
    expect(logHandler.mock.calls.map(([, m]) => JSON.parse(m as string).reason))
      .toEqual(['body_unexpected', 'body_read_failed']);
  });

  it('pagina sin duplicar y rechaza cursores cruzados o filtros invalidos', async () => {
    const repo = memory();
    for (const slug of ['uno', 'dos', 'tres']) await call(repo, 'create', { ...draft, slug });
    const page = async (query: string) => (await call(repo, 'list', undefined, '', undefined, query));
    const first = (await page('?limit=2&state=draft')).jsonBody as {items: {eventId:string}[]; continuationToken:string};
    expect(first.items).toHaveLength(2);
    expect(first.continuationToken).toBeTruthy();
    const second = await page(`?limit=2&state=draft&continuationToken=${first.continuationToken}`);
    expect(second.jsonBody).toEqual({ items: [expect.objectContaining({ state: 'draft' })] });
    expect(first.items.map(x => x.eventId)).not.toContain((second.jsonBody as typeof first).items[0]!.eventId);
    for (const query of [`?continuationToken=${first.continuationToken}`, '?state=otro', '?limit=51',
      '?limit=0', '?continuationToken=invalid', '?slug=uno&state=draft']) expect((await page(query)).status).toBe(400);
  });

  it('rechaza cuerpos ilegales, campos de servidor y exceso de bytes antes de escribir', async () => {
    const repo = memory();
    const create = vi.spyOn(repo, 'create');
    for (const field of ['eventId', 'state', 'updatedBy', 'published', 'createdAt']) {
      expect((await call(repo, 'create', { ...draft, [field]: 'client' })).status).toBe(400);
    }
    for (const value of ['{', null, [], undefined]) expect((await call(repo, 'create', value)).status).toBe(400);
    expect((await call(repo, 'create', draft, '', undefined, '', { 'content-type': 'text/plain' })).status).toBe(400);
    expect((await call(repo, 'create', 'ñ'.repeat(50_000))).status).toBe(413);
    expect((await call(repo, 'create', draft, '', undefined, '', { 'content-length': '9999999' })).status).toBe(413);
    expect(create).not.toHaveBeenCalled();
    expect((await call(repo, 'detail', undefined, 'bad')).status).toBe(400);
    expect((await call(repo, 'detail', undefined, crypto.randomUUID())).status).toBe(404);
    for (const etag of ['*', '"*"', 'W/"*"', '"a,b"']) {
      expect((await call(repo, 'archive', undefined, crypto.randomUUID(), etag)).status).toBe(400);
    }
  });

  it('reconcilia una creacion aplicada sin respuesta sin volver a escribir', async () => {
    const store = new MemoryInvitationStorage();
    const repo = new StoredInvitations(store, true);
    const commit = store.commit.bind(store);
    const write = vi.spyOn(store, 'commit').mockImplementationOnce(async (...args) => {
      await commit(...args);
      throw new InvitationError('unacknowledged');
    });
    expect(await call(repo, 'create', draft)).toMatchObject({ status: 503, jsonBody: { error: { code: 'write_unacknowledged' } } });
    expect(await call(repo, 'list', undefined, '', undefined, `?slug=${draft.slug}`)).toMatchObject({
      status: 200, headers: { ETag: expect.any(String) }, jsonBody: { record: { draft }, etag: expect.any(String) },
    });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.skipIf(process.env.TEST_INVITATIONS_AZURITE !== '1')('pagina en Tables y falla cerrado si falta la tabla', async () => {
    const connection = `DefaultEndpointsProtocol=http;AccountName=localinvites;AccountKey=${Buffer.alloc(32, 1).toString('base64')};TableEndpoint=http://127.0.0.1:18772/localinvites;`;
    const table = (name: string) => new StoredInvitations(
      TableInvitationStorage.fromConnectionString(connection, name), true);
    const repo = table('Invitations');
    const slug = `local-${crypto.randomUUID()}`;
    for (const suffix of ['a', 'b']) expect((await call(repo, 'create', { ...draft, slug: `${slug}-${suffix}` })).status).toBe(201);
    const hits: string[] = [];
    let token = '';
    do {
      const page = await call(repo, 'list', undefined, '', undefined, `?limit=1&state=draft${token}`);
      expect(page.status).toBe(200);
      const data = page.jsonBody as { items: {slug:string}[]; continuationToken?:string };
      hits.push(...data.items.map(item => item.slug));
      token = data.continuationToken ? `&continuationToken=${data.continuationToken}` : '';
    } while (token);
    expect(hits.filter(x => x.startsWith(slug)).sort()).toEqual([`${slug}-a`, `${slug}-b`]);
    const malformedCursor = Buffer.from(JSON.stringify([1, null, 'not-a-service-token'])).toString('base64url');
    expect((await call(repo, 'list', undefined, '', undefined, `?continuationToken=${malformedCursor}`)).status).toBe(400);
    for (const op of ['list', 'create', 'detail'] as const) {
      expect(await call(table('AbsentInvitations'), op, op === 'create' ? draft : undefined, crypto.randomUUID()))
        .toMatchObject({ status: 503, jsonBody: { error: { code: 'storage_unavailable' } } });
    }
  });
});
