import { TableClient, type TransactionAction } from '@azure/data-tables';
import { assertDynamicId, InvitationError, validateContent, type InvitationRecord } from './model.js';
import type { InvitationStorage } from './repository.js';
import { encodeCursor, isState, readCursor, summarize, validSummary, type ListOptions, type Page, type Summary } from './list.js';

const partitionKey = 'invitations-v1';
const eventKey = (id: string) => `event:${id}`;
const slugKey = (slug: string) => `slug:${slug}`;

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}

export function encodeRecord(record: InvitationRecord) {
  const { draft, published, ...metadata } = record;
  return { partitionKey, rowKey: eventKey(record.eventId), ...metadata, ...summarize(record), schemaVersion: 1,
    draftJson: JSON.stringify(draft), ...(published && { publishedJson: JSON.stringify(published) }) };
}

export function decodeRecord(id: string, row: Record<string, unknown>): InvitationRecord {
  assertDynamicId(id);
  const { schemaVersion, state, publicationVersion, createdAt, updatedAt, updatedBy, publishedAt, publishedBy } = row;
  if (schemaVersion !== 1 || row.eventId !== id || row.rowKey !== eventKey(id) || row.partitionKey !== partitionKey ||
      (state !== 'draft' && state !== 'published' && state !== 'archived') ||
      typeof publicationVersion !== 'number' || !Number.isSafeInteger(publicationVersion) || publicationVersion < 0 ||
      !timestamp(createdAt) || !timestamp(updatedAt) || typeof updatedBy !== 'string' || !updatedBy.trim() ||
      typeof row.draftJson !== 'string' || (state === 'published' && !publicationVersion) ||
      (state === 'draft' && publicationVersion !== 0) ||
      (publicationVersion ? !timestamp(publishedAt) || typeof row.publishedJson !== 'string' ||
        (publishedBy !== undefined && (typeof publishedBy !== 'string' || !publishedBy.trim()))
        : publishedAt !== undefined || publishedBy !== undefined || row.publishedJson !== undefined)) throw new InvitationError('invalid');
  try {
    return { eventId: id, state, publicationVersion, createdAt, updatedAt, updatedBy,
      draft: validateContent(JSON.parse(row.draftJson), id, 'draft'),
      ...(typeof row.publishedJson === 'string' && timestamp(publishedAt) && {
        publishedAt, ...(typeof publishedBy === 'string' && { publishedBy }),
        published: validateContent(JSON.parse(row.publishedJson), id, 'published'),
      }) };
  } catch { throw new InvitationError('invalid'); }
}

export class TableInvitationStorage implements InvitationStorage {
  private readonly client: TableClient;

  constructor(client: TableClient) {
    this.client = client;
  }

  static fromConnectionString(connectionString: string, name = 'Invitations') {
    if (!/^[A-Za-z][A-Za-z0-9]{2,62}$/.test(name)) throw new Error('Invalid invitations table name');
    const endpoint = /(?:^|;)TableEndpoint=([^;]+)/i.exec(connectionString)?.[1];
    const url = endpoint && URL.canParse(endpoint) ? new URL(endpoint) : undefined;
    const loopback = url?.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname);
    return new TableInvitationStorage(TableClient.fromConnectionString(connectionString, name, {
      allowInsecureConnection: loopback, retryOptions: { maxRetries: 0 },
    }));
  }

  private async read(key: string) {
    try {
      return await this.client.getEntity<Record<string, unknown>>(partitionKey, key);
    } catch (error) {
      const e = error as { statusCode?: number; code?: string; response?: { parsedBody?: { odataError?: { code?: string } } } };
      const code = e.response?.parsedBody?.odataError?.code ?? e.code;
      if (e.statusCode === 404 && (code === 'ResourceNotFound' || code === 'EntityNotFound')) return undefined;
      throw error;
    }
  }

  async load(id: string) {
    const row = await this.read(eventKey(id));
    if (!row) return undefined;
    try { return { record: decodeRecord(id, row), etag: row.etag }; }
    catch { throw new Error('Invalid stored invitation'); }
  }

  async list(options: ListOptions): Promise<Page> {
    const cursor = readCursor(options);
    if (cursor) {
      try {
        const parsed = JSON.parse(Buffer.from(cursor, 'base64').toString());
        if (!parsed || typeof parsed.nextPartitionKey !== 'string' || !parsed.nextPartitionKey ||
            (parsed.nextRowKey !== undefined && typeof parsed.nextRowKey !== 'string')) throw new Error();
      } catch { throw new InvitationError('invalid'); }
    }
    const select = ['eventId', 'title', 'hostName', 'eventType', 'templateId', 'slug', 'date',
      'state', 'createdAt', 'updatedAt', 'publishedAt', 'publicationVersion', 'pendingChanges'] satisfies (keyof Summary)[];
    const stateFilter = options.state ? ` and state eq '${options.state}'` : '';
    const rows = this.client.listEntities<Summary>({ queryOptions: { select,
      filter: `PartitionKey eq '${partitionKey}' and RowKey ge 'event:' and RowKey lt 'event;'${stateFilter}`,
    } }).byPage({ maxPageSize: options.limit, ...(cursor && { continuationToken: cursor }) });
    const { value: page } = await rows.next();
    if (!page) return { items: [] };
    const items: Summary[] = [];
    for (const row of page) {
      if (!isState(row.state)) throw new Error('Invalid stored state');
      if (options.state && row.state !== options.state) continue;
      if (row.pendingChanges === undefined) {
        // Foundation rows predate the projection. Point-read only these, never backfill on GET.
        const entry = await this.load(row.eventId);
        if (!entry) throw new Error('Missing invitation');
        if (!options.state || options.state === entry.record.state) items.push(summarize(entry.record));
      } else {
        const { eventId, title, hostName, eventType, templateId, slug, date, state, createdAt,
          updatedAt, publishedAt, publicationVersion, pendingChanges } = row;
        const item = { eventId, title, hostName, eventType, templateId, slug, date, state, createdAt,
          updatedAt, ...(publishedAt && { publishedAt }), publicationVersion, pendingChanges };
        if (!validSummary(item)) throw new Error('Invalid stored summary');
        items.push(item);
      }
    }
    return { items, ...(page.continuationToken && {
      continuationToken: encodeCursor(page.continuationToken, options.state),
    }) };
  }

  async owner(slug: string) {
    const row = await this.read(slugKey(slug));
    if (!row) return undefined;
    if (typeof row.eventId !== 'string') throw new InvitationError('inconsistent');
    try { assertDynamicId(row.eventId); } catch { throw new InvitationError('inconsistent'); }
    return row.eventId;
  }

  async commit(record: InvitationRecord, previous: string | undefined, claim?: string) {
    if (previous !== undefined && (!previous || previous === '*')) throw new InvitationError('conflict');
    const entity = encodeRecord(record);
    const actions: TransactionAction[] = [previous === undefined ? ['create', entity] :
      ['update', entity, 'Replace', { etag: previous }]];
    if (claim) actions.push(['create', { partitionKey, rowKey: slugKey(claim), eventId: record.eventId }]);
    try {
      const result = await this.client.submitTransaction(actions);
      if (result.status !== 202 || result.subResponses.length !== actions.length ||
          result.subResponses.some(response => response.status < 200 || response.status >= 300)) {
        throw new InvitationError('unacknowledged');
      }
      const etag = result.subResponses[0]?.etag;
      if (!etag) throw new InvitationError('unacknowledged');
      return etag;
    } catch (error) {
      if (error instanceof InvitationError) throw error;
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 412) throw new InvitationError('stale');
      if (status === 409) throw new InvitationError('conflict');
      if (status === 400 || status === 401 || status === 403 || status === 404 || status === 413) throw error;
      throw new InvitationError('unacknowledged');
    }
  }
}
