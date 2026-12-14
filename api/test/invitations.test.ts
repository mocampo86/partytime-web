import { readdirSync, readFileSync } from 'node:fs';
import { TableClient } from '@azure/data-tables';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authorizeAdmin } from '../src/auth.js';
import { assertDynamicId, validSlug, validateContent, type EditableInvitation } from '../src/invitations/model.js';
import { parseInvitation } from '../src/invitations/parse.js';
import { MemoryInvitationStorage, StoredInvitations } from '../src/invitations/repository.js';
import { decodeRecord, encodeRecord, TableInvitationStorage } from '../src/invitations/table.js';

const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const staticRoot = '../src/data/invitations';
const pilot = JSON.parse(readFileSync(`${staticRoot}/events/prueba-rsvp.json`, 'utf8'));
const { eventId: pilotId, status: _status, ...content } = pilot;
const draft: EditableInvitation = { ...content, slug: 'nuevo-evento', schemaVersion: 1, timeZone: 'America/Montevideo' };
const caller = (roles: string[], provider = 'aad') => ({ headers: new Headers({
  'x-ms-client-principal': Buffer.from(JSON.stringify({
    userId: 'test-operator', userRoles: roles, identityProvider: provider,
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

  it('editar no publica; republicar cambia de slug sin cambiar UUID; archivar retira la copia', async () => {
    const repo = repository();
    const first = await repo.create(operator, draft);
    const uuid = first.record.eventId;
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

  it('no publica un borrador incompleto ni modifica su ETag al rechazarlo', async () => {
    const repo = repository();
    const { time: _time, ...event } = draft.event;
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
    expect(edits.find(r => r.status === 'rejected')).toMatchObject({ reason: { reason: 'conflict' } });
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
      for (const op of [repo.inspect(user, id), repo.create(user, draft),
        ...(['archive', 'publish', 'save'] as const).map(kind => repo.edit(user, id, '*', { kind, content: draft }))]) {
        await expect(op).rejects.toMatchObject({ reason: 'denied' });
      }
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    }
  });
});

describe('adaptador Invitations de Table Storage', () => {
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
    expect(saves.find(s => s.status === 'rejected')).toMatchObject({ reason: { reason: 'conflict' } });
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
    const row = encodeRecord(active.record);
    expect(decodeRecord(uuid, row)).toEqual(active.record);
    for (const change of [{ schemaVersion: 2 }, { eventId: id }, { publishedJson: '{' }, { publicationVersion: 0 }]) {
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
      status: 202, subResponses: [{ status: 204, etag: 'new-etag' }], getResponseForEntity: () => undefined,
    });
    const { record } = await repository().create(operator, draft);
    expect(await table.commit(record, 'old-etag', draft.slug)).toBe('new-etag');
    expect(transaction.mock.calls[0]![0]).toEqual([
      ['update', encodeRecord(record), 'Replace', { etag: 'old-etag' }],
      ['create', { partitionKey: 'invitations-v1', rowKey: `slug:${draft.slug}`, eventId: record.eventId }],
    ]);
    for (const statusCode of [409, 412]) {
      transaction.mockRejectedValueOnce({ statusCode });
      await expect(table.commit(record, undefined, draft.slug)).rejects.toMatchObject({ reason: 'conflict' });
    }
  });
});
