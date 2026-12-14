import { TableClient, type TransactionAction } from '@azure/data-tables';
import { assertDynamicId, InvitationError, validateContent, type InvitationRecord } from './model.js';
import type { InvitationStorage } from './repository.js';

const partitionKey = 'invitations-v1';
const eventKey = (id: string) => `event:${id}`;
const slugKey = (slug: string) => `slug:${slug}`;

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}

export function encodeRecord(record: InvitationRecord) {
  const { draft, published, ...metadata } = record;
  return { partitionKey, rowKey: eventKey(record.eventId), ...metadata, schemaVersion: 1,
    draftJson: JSON.stringify(draft), ...(published && { publishedJson: JSON.stringify(published) }) };
}

export function decodeRecord(id: string, row: Record<string, unknown>): InvitationRecord {
  assertDynamicId(id);
  const { schemaVersion, state, publicationVersion, createdAt, updatedAt, updatedBy, publishedAt } = row;
  if (schemaVersion !== 1 || row.eventId !== id || row.rowKey !== eventKey(id) || row.partitionKey !== partitionKey ||
      (state !== 'draft' && state !== 'published' && state !== 'archived') ||
      typeof publicationVersion !== 'number' || !Number.isSafeInteger(publicationVersion) || publicationVersion < 0 ||
      !timestamp(createdAt) || !timestamp(updatedAt) || typeof updatedBy !== 'string' || !updatedBy.trim() ||
      typeof row.draftJson !== 'string' || (state === 'published' && !publicationVersion) ||
      (state === 'draft' && publicationVersion !== 0) ||
      (publicationVersion ? !timestamp(publishedAt) || typeof row.publishedJson !== 'string'
        : publishedAt !== undefined || row.publishedJson !== undefined)) throw new InvitationError('invalid');
  try {
    return { eventId: id, state, publicationVersion, createdAt, updatedAt, updatedBy,
      draft: validateContent(JSON.parse(row.draftJson), id, 'draft'),
      ...(typeof row.publishedJson === 'string' && timestamp(publishedAt) && {
        publishedAt, published: validateContent(JSON.parse(row.publishedJson), id, 'published'),
      }) };
  } catch { throw new InvitationError('invalid'); }
}

export class TableInvitationStorage implements InvitationStorage {
  private readonly client: TableClient;

  constructor(client: TableClient) {
    this.client = client;
  }

  static fromConnectionString(connectionString: string, name = 'Invitations') {
    return new TableInvitationStorage(TableClient.fromConnectionString(connectionString, name));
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
    return row && { record: decodeRecord(id, row), etag: row.etag };
  }

  async owner(slug: string) {
    const row = await this.read(slugKey(slug));
    if (!row) return undefined;
    if (typeof row.eventId !== 'string') throw new InvitationError('invalid');
    assertDynamicId(row.eventId);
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
      if (status === 409 || status === 412) throw new InvitationError('conflict');
      if (status === 400 || status === 401 || status === 403 || status === 404 || status === 413) throw error;
      throw new InvitationError('unacknowledged');
    }
  }
}
