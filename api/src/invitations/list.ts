import { isDeepStrictEqual } from 'node:util';
import { UUID_PATTERN } from '../contracts.js';
import { InvitationError, type InvitationRecord } from './model.js';

export type State = InvitationRecord['state'];
export type ListOptions = { limit: number; state?: State; continuationToken?: string };

export function summarize(record: InvitationRecord) {
  const { eventId, draft, state, createdAt, updatedAt, publishedAt, publicationVersion } = record;
  const { title, hostName, eventType, date } = draft.event;
  return { eventId, title, hostName, eventType, templateId: draft.templateId, slug: draft.slug, date,
    state, createdAt, updatedAt, ...(publishedAt && { publishedAt }), publicationVersion,
    pendingChanges: state !== 'archived' && !isDeepStrictEqual(draft, record.published) };
}

export type Summary = ReturnType<typeof summarize>;
export type Page = { items: Summary[]; continuationToken?: string };

function timestamp(value: unknown) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export function validSummary(row: Summary) {
  return UUID_PATTERN.test(row.eventId) && row.eventId === row.eventId.toLowerCase() &&
    [row.title, row.hostName, row.eventType, row.templateId, row.slug].every(value => typeof value === 'string' && value.trim()) &&
    /^\d{4}-\d{2}-\d{2}$/.test(row.date) && timestamp(row.createdAt) && timestamp(row.updatedAt) &&
    (row.publishedAt === undefined || timestamp(row.publishedAt)) &&
    Number.isSafeInteger(row.publicationVersion) && row.publicationVersion >= 0 &&
    typeof row.pendingChanges === 'boolean';
}

export function isState(value: string): value is State {
  return value === 'draft' || value === 'published' || value === 'archived';
}

// Bind an opaque storage cursor to the filter; neither part is an authorization claim.
export function encodeCursor(cursor: string, state?: State) {
  return Buffer.from(JSON.stringify([1, state ?? null, cursor])).toString('base64url');
}

export function readCursor(options: ListOptions) {
  const { limit, state, continuationToken: token } = options;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50 || (state !== undefined && !isState(state))) {
    throw new InvitationError('invalid');
  }
  if (token === undefined) return undefined;
  try {
    if (!token || token.length > 4096 || !/^[\w-]+$/.test(token)) throw new Error();
    const data: unknown = JSON.parse(Buffer.from(token, 'base64url').toString());
    if (!Array.isArray(data) || data.length !== 3 || data[0] !== 1 || data[1] !== (state ?? null) ||
        typeof data[2] !== 'string' || !data[2]) throw new Error();
    return data[2];
  } catch { throw new InvitationError('invalid'); }
}
