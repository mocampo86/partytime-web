import { randomUUID } from 'node:crypto';
import { authorizeInvitationAdmin } from '../auth.js';
import { encodeCursor, readCursor, summarize, type ListOptions, type Page } from './list.js';
import { assertDynamicId, InvitationError, validateContent, validSlug, type EditableInvitation, type InvitationRecord } from './model.js';

type Caller = { headers: Headers };
type Entry = { record: InvitationRecord; etag: string };
type Mutation = { kind: 'save'; content: EditableInvitation } | { kind: 'publish' | 'archive' };

export interface InvitationRepository {
  list(caller: Caller, options: ListOptions): Promise<Page>;
  create(caller: Caller, content: EditableInvitation): Promise<Entry>;
  edit(caller: Caller, eventId: string, etag: string, change: Mutation): Promise<Entry>;
  inspect(caller: Caller, eventId: string): Promise<Entry | undefined>;
  inspectSlug(caller: Caller, slug: string): Promise<{ eventId: string; entry: Entry } | undefined>;
  published(slug: string): Promise<(EditableInvitation & { eventId: string; status: 'published' }) | undefined>;
}

// Both implementations commit the aggregate and an optional insert-only slug claim atomically.
export interface InvitationStorage {
  list(options: ListOptions): Promise<Page>;
  load(id: string): Promise<Entry | undefined>;
  owner(slug: string): Promise<string | undefined>;
  commit(record: InvitationRecord, previous: string | undefined, claim?: string): Promise<string>;
}

export class StoredInvitations implements InvitationRepository {
  constructor(private readonly storage: InvitationStorage, private readonly managedSwaIngress: boolean,
    private readonly newId: () => string = randomUUID) {}

  private operator(caller: Caller) {
    const auth = authorizeInvitationAdmin(caller, { managedSwaIngress: this.managedSwaIngress });
    if (!auth.ok) throw new InvitationError('denied');
    return auth.principal.userId;
  }

  async inspect(caller: Caller, id: string) {
    this.operator(caller);
    assertDynamicId(id);
    return this.storage.load(id);
  }

  async list(caller: Caller, options: ListOptions) {
    this.operator(caller);
    return this.storage.list(options);
  }

  async inspectSlug(caller: Caller, slug: string) {
    this.operator(caller);
    if (!validSlug(slug)) throw new InvitationError('invalid');
    const eventId = await this.storage.owner(slug);
    if (!eventId) return undefined;
    const entry = await this.storage.load(eventId);
    if (!entry) throw new InvitationError('inconsistent');
    return { eventId, entry };
  }

  async published(slug: string) {
    if (!validSlug(slug)) return undefined;
    const id = await this.storage.owner(slug);
    if (!id) return undefined;
    const entry = await this.storage.load(id);
    const record = entry?.record;
    if (record?.state !== 'published' || record.published?.slug !== slug) return undefined;
    return { ...record.published, eventId: id, status: 'published' as const };
  }

  async create(caller: Caller, content: EditableInvitation) {
    const updatedBy = this.operator(caller);
    const eventId = this.newId();
    const draft = validateContent(content, eventId, 'draft');
    const now = new Date().toISOString();
    const record: InvitationRecord = { eventId, state: 'draft', publicationVersion: 0, draft,
      createdAt: now, updatedAt: now, updatedBy };
    return { record, etag: await this.storage.commit(record, undefined, draft.slug) };
  }

  async edit(caller: Caller, id: string, etag: string, change: Mutation) {
    const updatedBy = this.operator(caller);
    assertDynamicId(id);
    const current = await this.storage.load(id);
    if (!current) throw new InvitationError('not-found');
    if (!etag || etag === '*' || etag !== current.etag) throw new InvitationError('stale');
    if (current.record.state === 'archived') throw new InvitationError('archived');
    const record = { ...current.record, updatedBy, updatedAt: new Date().toISOString() };
    let claim: string | undefined;
    switch (change.kind) {
      case 'save': {
        const draft = validateContent(change.content, id, 'draft');
        if (draft.slug !== record.draft.slug) {
          const owner = await this.storage.owner(draft.slug);
          if (owner && owner !== id) throw new InvitationError('conflict');
          if (!owner) claim = draft.slug;
        }
        record.draft = draft;
        break;
      }
      case 'publish':
        record.published = validateContent(record.draft, id, 'published');
        record.state = 'published';
        record.publishedAt = record.updatedAt;
        record.publishedBy = updatedBy;
        record.publicationVersion++;
        break;
      case 'archive':
        record.state = 'archived';
        break;
      default:
        throw new InvitationError('invalid');
    }
    return { record, etag: await this.storage.commit(record, etag, claim) };
  }
}

export class MemoryInvitationStorage implements InvitationStorage {
  private readonly records = new Map<string, Entry>();
  private readonly claims = new Map<string, string>();

  async load(id: string) { return structuredClone(this.records.get(id)); }
  async owner(slug: string) { return this.claims.get(slug); }

  async list(options: ListOptions): Promise<Page> {
    const cursor = readCursor(options);
    if (cursor) assertDynamicId(cursor);
    const ids = [...this.records.keys()].sort()
      .filter(id => (!options.state || this.records.get(id)!.record.state === options.state) && (!cursor || id > cursor));
    const page = ids.slice(0, options.limit);
    const items = page.map(id => summarize(this.records.get(id)!.record));
    return { items, ...(ids.length > page.length && {
      continuationToken: encodeCursor(page[page.length - 1]!, options.state),
    }) };
  }

  async commit(record: InvitationRecord, previous: string | undefined, claim?: string) {
    if (this.records.get(record.eventId)?.etag !== previous) throw new InvitationError(previous ? 'stale' : 'conflict');
    if (claim && this.claims.has(claim)) throw new InvitationError('conflict');
    const etag = `"${randomUUID()}"`;
    const entry = structuredClone({ record, etag });
    if (claim) this.claims.set(claim, record.eventId);
    this.records.set(record.eventId, entry);
    return etag;
  }
}
