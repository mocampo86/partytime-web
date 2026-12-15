import { readFileSync } from 'node:fs';
import { HttpRequest } from '@azure/functions';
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
function call(repo: InvitationRepository, op: keyof typeof adminRoutes, body?: unknown, id = '',
  etag?: string, query = '', extra: Record<string, string> = {}) {
  return invitationAdmin(op, new HttpRequest({ method: adminRoutes[op][0], url: `http://localhost/api/test${query}`,
    params: { id }, headers: { 'x-ms-client-principal': principal, 'content-type': 'application/json',
      ...(etag && { 'if-match': etag }), ...extra },
    ...(body !== undefined && { body: { string: typeof body === 'string' ? body : JSON.stringify(body) } }),
  }), () => repo, true);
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
    expect(preview).toMatchObject({ headers: { 'Cache-Control': 'no-store' }, jsonBody: {
      invitation: { eventId, slug: edited.slug, status: 'draft' },
    } });
    expect(JSON.stringify(preview.jsonBody)).not.toContain('updatedBy');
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
