import { UUID_PATTERN } from '../contracts.js';
import { authorizedEvents } from '../eventCatalog.js';
import type { Invitation } from './content.js';
import { isReservedInvitationSlug } from './names.js';
import { parseInvitation } from './parse.js';
import { staticInvitationIds, staticInvitationSlugs } from './staticSlugs.generated.js';

const staticIds = new Set(staticInvitationIds.map(id => id.toLowerCase()));
const excludedSlugs = new Set([...staticInvitationSlugs, ...authorizedEvents.map(e => e.slug),
  'api', 'login', 'logout', 'images', 'media', 'demo', 'invitation-admin', 'rsvp-admin']);

export type EditableInvitation = Omit<Invitation, 'eventId' | 'status'> & {
  schemaVersion: 1;
  timeZone: string;
  additionalLocations?: readonly { label: string; mapsUrl: string }[];
};

export type InvitationRecord = {
  eventId: string;
  state: 'draft' | 'published' | 'archived';
  draft: EditableInvitation;
  published?: EditableInvitation;
  publicationVersion: number;
  createdAt: string;
  updatedAt: string;
  publishedAt?: string;
  publishedBy?: string;
  updatedBy: string;
};

export class InvitationError extends Error {
  constructor(readonly reason: 'invalid' | 'conflict' | 'stale' | 'not-found' | 'archived' | 'denied' | 'unacknowledged' | 'inconsistent') {
    super(`Invitation: ${reason}`);
  }
}

export function assertDynamicId(id: string) {
  if (!UUID_PATTERN.test(id) || id !== id.toLowerCase() || staticIds.has(id) ||
      authorizedEvents.some(event => event.id === id)) {
    throw new InvitationError('invalid');
  }
}

export function validSlug(slug: string) {
  return slug.length <= 80 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) &&
    !slug.startsWith('admin') && !isReservedInvitationSlug(slug) && !excludedSlugs.has(slug);
}

// Media references are immutable identifiers, never signed URLs or writable blob paths.
// Only packaged assets and the future same-origin delivery route belong in a snapshot.
function validMedia(ref: string, id: string) {
  if (/^\/assets\/invitations\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.[a-z0-9]+$/i.test(ref)) return true;
  const parts = ref.split('/');
  return parts.length === 4 && parts[0] === '' && parts[1] === 'media' &&
    parts[2] === id && UUID_PATTERN.test(parts[3]!);
}

function additionalLocations(input: unknown) {
  if (!Array.isArray(input) || input.length > 8) throw new InvitationError('invalid');
  return input.map((item: unknown) => {
    if (!item || typeof item !== 'object' || !('label' in item) || typeof item.label !== 'string' ||
        !item.label.trim() || !('mapsUrl' in item) || typeof item.mapsUrl !== 'string' ||
        !URL.canParse(item.mapsUrl) || new URL(item.mapsUrl).protocol !== 'https:') throw new InvitationError('invalid');
    return { label: item.label.trim(), mapsUrl: item.mapsUrl };
  });
}

const zonedFormatters = new Map<string, Intl.DateTimeFormat>();

function zonedFormatter(timeZone: string) {
  const cached = zonedFormatters.get(timeZone);
  if (cached) return cached;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    throw new InvitationError('invalid');
  }
  if (formatter.resolvedOptions().timeZone !== timeZone) throw new InvitationError('invalid');
  zonedFormatters.set(timeZone, formatter);
  return formatter;
}

function numericZonedParts(instant: Date, formatter: Intl.DateTimeFormat) {
  const values = new Map(
    formatter.formatToParts(instant)
      .filter(part => part.type !== 'literal')
      .map(part => [part.type, Number(part.value)]),
  );
  const parts = {
    year: values.get('year'),
    month: values.get('month'),
    day: values.get('day'),
    hour: values.get('hour'),
    minute: values.get('minute'),
    second: values.get('second'),
  };
  if (Object.values(parts).some(value => !Number.isInteger(value))) throw new InvitationError('invalid');
  return parts as Record<keyof typeof parts, number>;
}

function declaredOffsetMinutes(utcOffset: string) {
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(utcOffset);
  if (!match) throw new InvitationError('invalid');
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  if (minutes > 14 * 60) throw new InvitationError('invalid');
  return match[1] === '-' ? -minutes : minutes;
}

function utcDateTimeMs(year: number, month: number, day: number, hour: number, minute: number, second: number) {
  const value = new Date(Date.UTC(0, month - 1, day, hour, minute, second, 0));
  value.setUTCFullYear(year);
  return value.getTime();
}

function eventWallClockMs(date: string, time: string) {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  return utcDateTimeMs(year!, month!, day!, hour!, minute!, 0);
}

function validateExactEventInstant(date: string, time: string, utcOffset: string, timeZone: string) {
  const formatter = zonedFormatter(timeZone);
  const declaredMinutes = declaredOffsetMinutes(utcOffset);
  const instantMs = eventWallClockMs(date, time) - declaredMinutes * 60_000;
  const instant = new Date(instantMs);
  if (!Number.isFinite(instantMs) || Number.isNaN(instant.getTime())) throw new InvitationError('invalid');

  const zoned = numericZonedParts(instant, formatter);
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  if (zoned.year !== year || zoned.month !== month || zoned.day !== day ||
      zoned.hour !== hour || zoned.minute !== minute || zoned.second !== 0) {
    throw new InvitationError('invalid');
  }

  const zonedWallClockMs = utcDateTimeMs(zoned.year, zoned.month, zoned.day, zoned.hour, zoned.minute, zoned.second);
  const actualOffsetMinutes = (zonedWallClockMs - instantMs) / 60_000;
  if (actualOffsetMinutes !== declaredMinutes) throw new InvitationError('invalid');
}

export function validateContent(input: unknown, id: string, status: Invitation['status']): EditableInvitation {
  assertDynamicId(id);
  if (!input || typeof input !== 'object' || !('schemaVersion' in input) || input.schemaVersion !== 1 ||
      !('timeZone' in input) || typeof input.timeZone !== 'string' || !/^[A-Za-z]/.test(input.timeZone) ||
      'eventId' in input || 'status' in input) {
    throw new InvitationError('invalid');
  }
  const { invitation } = parseInvitation({ ...input, status, eventId: id });
  if (!invitation || !validSlug(invitation.slug)) throw new InvitationError('invalid');
  const { status: _status, eventId: _id, ...content } = invitation;
  if (content.gallery?.images.some(img => img.srcSet || !validMedia(img.src, id)) ||
      (content.music?.src && !validMedia(content.music.src, id)) ||
      (content.seo?.openGraphImage && !validMedia(content.seo.openGraphImage, id))) {
    throw new InvitationError('invalid');
  }
  const { date, time, utcOffset } = content.event;
  if ((time === undefined) !== (utcOffset === undefined)) throw new InvitationError('invalid');
  zonedFormatter(input.timeZone);
  if (time && utcOffset) validateExactEventInstant(date, time, utcOffset, input.timeZone);
  const result = { ...content, schemaVersion: 1 as const, timeZone: input.timeZone,
    ...('additionalLocations' in input && { additionalLocations: additionalLocations(input.additionalLocations) }) };
  if (Buffer.byteLength(JSON.stringify(result), 'utf16le') > 60 * 1024) throw new InvitationError('invalid');
  return result;
}
