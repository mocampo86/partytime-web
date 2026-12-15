import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { TableClient } from '@azure/data-tables';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authorizeAdmin } from '../src/auth.js';
import { summarize } from '../src/invitations/list.js';
import { assertDynamicId, validSlug, validateContent, type EditableInvitation } from '../src/invitations/model.js';
import { parseInvitation } from '../src/invitations/parse.js';
import { MemoryInvitationStorage, StoredInvitations } from '../src/invitations/repository.js';
import { decodeRecord, encodeRecord, TableInvitationStorage } from '../src/invitations/table.js';

const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const staticRoot = '../src/data/invitations';
const pilot = JSON.parse(readFileSync(`${staticRoot}/events/prueba-rsvp.json`, 'utf8'));
const { eventId: pilotId, status: _status, ...content } = pilot;
const draft: EditableInvitation = { ...content, slug: 'nuevo-evento', schemaVersion: 1, timeZone: 'America/Montevideo' };
const caller = (roles: string[], provider = 'aad', userId = 'test-operator') => ({ headers: new Headers({
  'x-ms-client-principal': Buffer.from(JSON.stringify({
    userId, userRoles: roles, identityProvider: provider,
  })).toString('base64'),
}) });
const operator = caller(['authenticated', 'invitation_admin']);
const repository = () => new StoredInvitations(new MemoryInvitationStorage(), true);
afterEach(() => vi.restoreAllMocks());

describe('catálogo privado v1', () => {
  it('reserva todas las identidades estáticas (incluidas demos y borradores)', () => {
    for (const group of ['events', 'demos']) {
      for (const name of readdirSync(`${staticRoot}/${group}`).filter(n => n.endsWith('.json'))) {
        const raw = JSON.parse(readFileSync(`${staticRoot}/${group}/${name}`, 'utf8'));
        expect(parseInvitation(raw).errors).toEqual([]);
        expect(validSlug(raw.slug.toLowerCase())).toBe(false);
        if (raw.eventId) expect(() => assertDynamicId(raw.eventId)).toThrow();
      }
    }
  });

  it.each(['api', 'login', 'logout', 'imagenes/nueva', 'assets', 'images', 'admin', 'invitaciones',
    'servicios', 'contacto', 'consultar-disponibilidad', 'admin-fiesta', 'prueba-rsvp', '.auth', 'AbC', 'dos--tres'])(
    'rechaza el slug %s', slug => expect(() => validateContent({ ...draft, slug }, id, 'draft')).toThrow(),
  );

  it.each([{ schemaVersion: 2 }, { eventId: id }, { status: 'published' }, { templateId: 'sin-template' },
    { timeZone: 'Atlantis' }, { timeZone: 'Asia/Tokyo' }, { additionalLocations: [{ label: 'Iglesia', mapsUrl: 'file:///a' }] },
    { music: { src: 'https://blob.example/private?token=secret' } },
    { gallery: { title: 'Fotos', images: [{ src: `/media/${pilotId}/${id}`, alt: 'Foto' }] } },
    { event: { ...draft.event, notes: 'a'.repeat(31_000) } }])(
    'rechaza contenido inválido o fuera de presupuesto', change =>
      expect(() => validateContent({ ...draft, ...change }, id, 'draft')).toThrow(),
  );

  it('permite referencias multimedia del mismo evento y lugares adicionales', () => {
    const changes = { music: { src: `/media/${id}/${id}` }, additionalLocations: [{ label: 'Ceremonia', mapsUrl: 'https://example.org/map' }] };
    expect(validateContent({ ...draft, ...changes }, id, 'published')).toMatchObject(changes);
  });

  it.each([
    ['America/Montevideo', '2027-12-18', '20:00', '-03:00'],
    ['Asia/Tokyo', '2027-12-18', '20:00', '+09:00'],
    ['America/New_York', '2027-11-07', '01:30', '-04:00'],
    ['America/New_York', '2027-11-07', '01:30', '-05:00'],
  ] as const)('valida el instante exacto en %s incluso si el horario es ambiguo', (timeZone, date, time, utcOffset) => {
    const input = { ...draft, timeZone, event: { ...draft.event, date, time, utcOffset } };
    expect(validateContent(input, id, 'published').event).toMatchObject({ date, time, utcOffset });
  });

  it.each([
    ['America/Montevideo', '2027-12-18', '20:00', '-02:00'],
    ['Asia/Tokyo', '2027-12-18', '20:00', '+08:00'],
    ['America/New_York', '2027-03-14', '02:30', '-05:00'],
    ['America/New_York', '2027-03-14', '02:30', '-04:00'],
    ['America/New_York', '2027-11-07', '01:30', '-03:00'],
    ['America/New_York', '2027-11-07', '01:30', '-06:00'],
  ] as const)('rechaza offset incorrecto u horario inexistente en %s', (timeZone, date, time, utcOffset) => {
    const input = { ...draft, timeZone, event: { ...draft.event, date, time, utcOffset } };
    expect(() => validateContent(input, id, 'published')).toThrow();
  });

  it('exige time y utcOffset como par y valida la zona aunque el borrador no tenga horario', () => {
    for (const event of [
      { ...draft.event, utcOffset: undefined },
      { ...draft.event, time: undefined },
    ]) {
      expect(() => validateContent({ ...draft, event }, id, 'draft')).toThrow();
    }
    const { time: _time, utcOffset: _offset, ...untimedEvent } = draft.event;
    expect(validateContent({ ...draft, event: untimedEvent }, id, 'draft').timeZone).toBe('America/Montevideo');
    for (const timeZone of ['Invalid/Zone', 'america/montevideo', 'US/Eastern']) {
      expect(() => validateContent({ ...draft, timeZone, event: untimedEvent }, id, 'draft')).toThrow();
    }
  });

  it('editar no publica; republicar cambia de slug sin cambiar UUID; archivar retira la copia', async () => {
    const repo = repository();
    const first = await repo.create(operator, draft);
    const uuid = first.record.eventId;
    expect(await repo.inspectSlug(operator, draft.slug)).toEqual({ eventId: uuid, entry: first });
    expect(await repo.inspectSlug(operator, 'sin-reserva')).toBeUndefined();
    expect(await repo.published(draft.slug)).toBeUndefined();
    const active = await repo.edit(operator, uuid, first.etag, { kind: 'publish' });
    const saved = await repo.edit(operator, uuid, active.etag, { kind: 'save', content: {
      ...draft, slug: 'otra-fiesta', event: { ...draft.event, title: 'Título privado' },
    } });
    const publicCopy = await repo.published(draft.slug);
    expect(publicCopy?.event.title).toBe(draft.event.title);
    expect(publicCopy).not.toHaveProperty('updatedBy');
    expect(publicCopy).not.toHaveProperty('draft');
    expect(await repo.published('otra-fiesta')).toBeUndefined();
    expect(saved.record).toMatchObject({ publicationVersion: 1, updatedBy: 'test-operator', eventId: uuid });
    const next = await repo.edit(operator, uuid, saved.etag, { kind: 'publish' });
    expect(next.record.publicationVersion).toBe(2);
    expect(await repo.published('otra-fiesta')).toMatchObject({ eventId: uuid, event: { title: 'Título privado' } });
    expect(await repo.published(draft.slug)).toBeUndefined();
    const archived = await repo.edit(operator, uuid, next.etag, { kind: 'archive' });
    expect(await repo.published('otra-fiesta')).toBeUndefined();
    await expect(repo.edit(operator, uuid, archived.etag, { kind: 'publish' })).rejects.toMatchObject({ reason: 'archived' });
    await expect(repo.create(operator, draft)).rejects.toMatchObject({ reason: 'conflict' });
  });

  it('conserva el publicador de la versión vigente después de una edición posterior', async () => {
    const repo = repository();
    const publisher = caller(['authenticated', 'invitation_admin'], 'aad', 'publisher');
    const editor = caller(['authenticated', 'invitation_admin'], 'aad', 'editor');
    const created = await repo.create(publisher, draft);
    const published = await repo.edit(publisher, created.record.eventId, created.etag, { kind: 'publish' });
    const saved = await repo.edit(editor, created.record.eventId, published.etag, {
      kind: 'save', content: { ...draft, event: { ...draft.event, title: 'Edición posterior' } },
    });
    expect(saved.record).toMatchObject({ publishedBy: 'publisher', updatedBy: 'editor', publicationVersion: 1 });
    expect((await repo.inspect(editor, created.record.eventId))?.record).toMatchObject({ publishedBy: 'publisher', updatedBy: 'editor' });
  });

  it('no publica un borrador incompleto ni modifica su ETag al rechazarlo', async () => {
    const repo = repository();
    const { time: _time, utcOffset: _offset, ...event } = draft.event;
    const first = await repo.create(operator, { ...draft, event });
    await expect(repo.edit(operator, first.record.eventId, first.etag, { kind: 'publish' })).rejects.toThrow();
    expect(await repo.inspect(operator, first.record.eventId)).toEqual(first);
  });

  it('resuelve carreras de creación, cambio de slug y edición sin escrituras parciales', async () => {
    const repo = repository();
    const creates = await Promise.allSettled([repo.create(operator, draft), repo.create(operator, draft)]);
    expect(creates.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const a = await repo.create(operator, { ...draft, slug: 'a' });
    const b = await repo.create(operator, { ...draft, slug: 'b' });
    const rename = { kind: 'save', content: { ...draft, slug: 'mismo' } } as const;
    const renames = await Promise.allSettled([a, b].map(e => repo.edit(operator, e.record.eventId, e.etag, rename)));
    expect(renames.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const loser = renames[0]!.status === 'rejected' ? a : b;
    expect(await repo.inspect(operator, loser.record.eventId)).toEqual(loser);
    const edits = await Promise.allSettled(['publish', 'archive'].map(kind =>
      repo.edit(operator, loser.record.eventId, loser.etag, { kind: kind as 'publish' | 'archive' })));
    expect(edits.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(edits.find(r => r.status === 'rejected')).toMatchObject({ reason: { reason: 'stale' } });
  });

  it('aplica el filtro de estado antes de paginar', async () => {
    const ids = [
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000003',
    ];
    const repo = new StoredInvitations(new MemoryInvitationStorage(), true, () => ids.shift()!);
    const first = await repo.create(operator, { ...draft, slug: 'pagina-a' });
    const second = await repo.create(operator, { ...draft, slug: 'pagina-b' });
    const third = await repo.create(operator, { ...draft, slug: 'pagina-c' });
    await repo.edit(operator, second.record.eventId, second.etag, { kind: 'publish' });

    expect(await repo.list(operator, { limit: 2, state: 'draft' })).toEqual({
      items: [expect.objectContaining({ eventId: first.record.eventId }), expect.objectContaining({ eventId: third.record.eventId })],
    });
    expect(await repo.list(operator, { limit: 2, state: 'published' })).toEqual({
      items: [expect.objectContaining({ eventId: second.record.eventId })],
    });
  });

  it('separa ambos permisos y falla antes de leer o escribir el repositorio', async () => {
    expect(authorizeAdmin(operator, { managedSwaIngress: true, adminAccessMap: {} }).ok).toBe(false);
    for (const [user, managed] of [[caller(['rsvp_admin', 'authenticated']), true], [operator, false],
      [caller(['invitation_admin']), true], [caller(['invitation_admin', 'authenticated'], 'github'), true],
      [{ headers: new Headers() }, true]] as const) {
      const storage = new MemoryInvitationStorage();
      const read = vi.spyOn(storage, 'load');
      const write = vi.spyOn(storage, 'commit');
      const repo = new StoredInvitations(storage, managed);
      for (const op of [repo.inspect(user, id), repo.inspectSlug(user, draft.slug), repo.create(user, draft),
        ...(['archive', 'publish', 'save'] as const).map(kind => repo.edit(user, id, '*', { kind, content: draft }))]) {
        await expect(op).rejects.toMatchObject({ reason: 'denied' });
      }
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    }
  });
});

describe('adaptador Invitations de Table Storage', () => {
  it('continúa tras una página vacía sin adelantar lecturas ni releer filas proyectadas', async () => {
    const repo = repository();
    const legacy = (await repo.create(operator, draft)).record;
    const current = (await repo.create(operator, { ...draft, slug: 'otro-resumen' })).record;
    const cursor = Buffer.from(JSON.stringify({ nextPartitionKey: 'invitations-v1', nextRowKey: 'event:' + legacy.eventId })).toString('base64');
    const next = vi.fn()
      .mockResolvedValueOnce({ value: Object.assign([], { continuationToken: cursor }) })
      .mockResolvedValueOnce({ value: [{ eventId: legacy.eventId, state: 'draft' }, summarize(current)] });
    const byPage = vi.fn(() => ({ next }));
    const listEntities = vi.fn((_query: { queryOptions: { filter: string; select: string[] } }) => ({ byPage }));
    const getEntity = vi.fn().mockResolvedValue({ ...encodeRecord(legacy), etag: '"legacy"' });
    const table = new TableInvitationStorage({ listEntities, getEntity } as unknown as TableClient);
    const options = { state: 'draft', limit: 50 } as const;
    await expect(table.list({ ...options, limit: 51 })).rejects.toMatchObject({ reason: 'invalid' });
    expect(listEntities).not.toHaveBeenCalled();
    const first = await table.list(options);
    expect(first).toEqual({ items: [], continuationToken: expect.any(String) });
    expect(next).toHaveBeenCalledTimes(1);
    expect(getEntity).not.toHaveBeenCalled();
    const continuationToken = first.continuationToken!;
    await expect(table.list({ ...options, state: 'published', continuationToken })).rejects.toMatchObject({ reason: 'invalid' });
    expect(await table.list({ ...options, continuationToken })).toEqual({ items: [summarize(legacy), summarize(current)] });
    expect(byPage.mock.calls).toEqual([[{ maxPageSize: 50 }], [{ maxPageSize: 50, continuationToken: cursor }]]);
    expect(next).toHaveBeenCalledTimes(2);
    expect(getEntity.mock.calls).toEqual([['invitations-v1', `event:${legacy.eventId}`]]);
    for (const [query] of listEntities.mock.calls) {
      expect(query.queryOptions.filter).toBe("PartitionKey eq 'invitations-v1' and RowKey ge 'event:' and RowKey lt 'event;' and state eq 'draft'");
      expect(query.queryOptions.select).not.toContain('draftJson');
      expect(query.queryOptions.select).not.toContain('publishedJson');
    }
  });

  it('envía el ETag débil exacto en If-Match del lote y no reintenta un 503 de transporte', async () => {
    const etag = `W/"datetime'2026-12-15T00%3A10%3A00.1234567Z'"`;
    const validators: string[] = [];
    const server = createServer(async (req, res) => {
      let batch = '';
      for await (const chunk of req) batch += chunk;
      validators.push(/^if-match:[ \t]*([^\r\n]*)/im.exec(batch)?.[1] ?? '');
      res.writeHead(503, { 'Retry-After': '0' }).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      const table = TableInvitationStorage.fromConnectionString(
        `DefaultEndpointsProtocol=http;AccountName=localinvites;AccountKey=${Buffer.alloc(32, 1).toString('base64')};TableEndpoint=http://127.0.0.1:${port}/localinvites;`);
      const { record } = await repository().create(operator, draft);
      await expect(table.commit(record, etag)).rejects.toMatchObject({ reason: 'unacknowledged' });
      expect(validators).toEqual([etag]);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
  it.skipIf(process.env.TEST_INVITATIONS_AZURITE !== '1')('verifica transacciones reales en loopback', async () => {
    const connection = `DefaultEndpointsProtocol=http;AccountName=localinvites;AccountKey=${Buffer.alloc(32, 1).toString('base64')};TableEndpoint=http://127.0.0.1:18772/localinvites;`;
    const client = TableClient.fromConnectionString(connection, 'Invitations', { allowInsecureConnection: true });
    const repo = new StoredInvitations(new TableInvitationStorage(client), true);
    const input = { ...draft, slug: `local-${crypto.randomUUID()}` };
    const attempts = await Promise.allSettled([repo.create(operator, input), repo.create(operator, input)]);
    const success = attempts.find(x => x.status === 'fulfilled');
    expect(attempts.find(x => x.status === 'rejected')).toMatchObject({ reason: { reason: 'conflict' } });
    const first = success!.value;
    const uuid = first.record.eventId;
    expect(await repo.inspect(operator, uuid)).toEqual(first);
    const active = await repo.edit(operator, uuid, first.etag, { kind: 'publish' });
    const saves = await Promise.allSettled(['a', 'b'].map(suffix => repo.edit(operator, uuid, active.etag,
      { kind: 'save', content: { ...input, slug: `${input.slug}-${suffix}` } })));
    expect(saves.filter(s => s.status === 'fulfilled')).toHaveLength(1);
    expect(saves.find(s => s.status === 'rejected')).toMatchObject({ reason: { reason: 'stale' } });
    const saved = saves.find(s => s.status === 'fulfilled')!.value;
    expect(await repo.published(input.slug)).toMatchObject({ eventId: uuid });
    const next = await repo.edit(operator, uuid, saved.etag, { kind: 'publish' });
    expect(await repo.published(input.slug)).toBeUndefined();
    expect(await repo.published(saved.record.draft.slug)).toMatchObject({ eventId: uuid });
    await repo.edit(operator, uuid, next.etag, { kind: 'archive' });
    expect(await repo.published(saved.record.draft.slug)).toBeUndefined();
  });

  it('lee y valida los dos snapshots; no acepta entidades inconsistentes o de otra versión', async () => {
    const repo = repository();
    const a = await repo.create(operator, draft);
    const uuid = a.record.eventId;
    const active = await repo.edit(operator, uuid, a.etag, { kind: 'publish' });
    expect(active.record).toMatchObject({ publishedBy: 'test-operator' });
    const row = encodeRecord(active.record);
    expect(decodeRecord(uuid, row)).toEqual(active.record);
    for (const change of [{ schemaVersion: 2 }, { eventId: id }, { publishedJson: '{' }, { publicationVersion: 0 }, { publishedBy: '' }]) {
      expect(() => decodeRecord(uuid, { ...row, ...change })).toThrow();
    }
    const table = TableInvitationStorage.fromConnectionString('UseDevelopmentStorage=true');
    const get = vi.spyOn(TableClient.prototype, 'getEntity').mockResolvedValue({ ...row, etag: 'etag-1' });
    expect(await table.load(uuid)).toEqual({ record: active.record, etag: 'etag-1' });
    get.mockRejectedValueOnce({ statusCode: 404, code: 'TableNotFound' });
    await expect(table.load(uuid)).rejects.toMatchObject({ code: 'TableNotFound' });
  });

  it('usa un único lote con inserción exclusiva de slug y Replace condicional', async () => {
    const table = TableInvitationStorage.fromConnectionString('UseDevelopmentStorage=true');
    const transaction = vi.spyOn(TableClient.prototype, 'submitTransaction').mockResolvedValue({
      status: 202,
      subResponses: [{ status: 204, etag: 'new-etag' }, { status: 204 }],
      getResponseForEntity: () => undefined,
    });
    const { record } = await repository().create(operator, draft);
    expect(await table.commit(record, 'old-etag', draft.slug)).toBe('new-etag');
    expect(transaction.mock.calls[0]![0]).toEqual([
      ['update', encodeRecord(record), 'Replace', { etag: 'old-etag' }],
      ['create', { partitionKey: 'invitations-v1', rowKey: `slug:${draft.slug}`, eventId: record.eventId }],
    ]);
    for (const statusCode of [409, 412]) {
      transaction.mockRejectedValueOnce({ statusCode });
      await expect(table.commit(record, undefined, draft.slug)).rejects.toMatchObject({ reason: statusCode === 412 ? 'stale' : 'conflict' });
    }
    for (const subResponses of [
      [{ status: 204 }, { status: 204 }],
      [{ status: 204, etag: 'new-etag' }],
      [{ status: 204, etag: 'new-etag' }, { status: 409 }],
    ]) {
      transaction.mockResolvedValueOnce({ status: 202, subResponses, getResponseForEntity: () => undefined });
      await expect(table.commit(record, 'old-etag', draft.slug)).rejects.toMatchObject({ reason: 'unacknowledged' });
    }
  });

  it('marca como incierta una escritura sin respuesta y exige reconciliar leyendo antes de repetir', async () => {
    const table = TableInvitationStorage.fromConnectionString('UseDevelopmentStorage=true');
    const committed = new Map<string, Record<string, unknown>>();
    const transaction = vi.spyOn(TableClient.prototype, 'submitTransaction')
      .mockImplementationOnce(async actions => {
        for (const action of actions) {
          const entity = action[1] as Record<string, unknown>;
          committed.set(String(entity.rowKey), entity);
        }
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      });
    const { record } = await repository().create(operator, draft);

    await expect(table.commit(record, 'old-etag', draft.slug)).rejects.toMatchObject({ reason: 'unacknowledged' });
    expect(transaction).toHaveBeenCalledTimes(1);

    vi.spyOn(TableClient.prototype, 'getEntity').mockImplementation(async (_partition, rowKey) => ({
      ...committed.get(rowKey), etag: 'server-etag',
    }));
    expect(await table.load(record.eventId)).toEqual({ record, etag: 'server-etag' });
    expect(await new StoredInvitations(table, true).inspectSlug(operator, draft.slug))
      .toEqual({ eventId: record.eventId, entry: { record, etag: 'server-etag' } });
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});
