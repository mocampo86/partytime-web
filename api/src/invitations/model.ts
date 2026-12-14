import { UUID_PATTERN } from '../contracts.js';
import { authorizedEvents } from '../eventCatalog.js';
import type { Invitation } from './content.js';
import { isReservedInvitationSlug } from './names.js';
import { parseInvitation } from './parse.js';

// Kept in sync with both static JSON collections by a fixture-discovery test.
export const staticSlugs = ['demo-rose-gold', '20261128-xvguada', 'prueba-rsvp'];
const excludedSlugs = new Set([...staticSlugs, ...authorizedEvents.map(e => e.slug),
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
  updatedBy: string;
};

export class InvitationError extends Error {
  constructor(readonly reason: 'invalid' | 'conflict' | 'not-found' | 'archived' | 'denied') {
    super(`Invitation: ${reason}`);
  }
}

export function assertDynamicId(id: string) {
  if (!UUID_PATTERN.test(id) || id !== id.toLowerCase() || authorizedEvents.some(event => event.id === id)) {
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
  try {
    const format = new Intl.DateTimeFormat('en-GB', { timeZone: input.timeZone, timeZoneName: 'longOffset' });
    if (time && utcOffset) {
      const offset = format.formatToParts(new Date(`${date}T${time}:00${utcOffset}`))
        .find(part => part.type === 'timeZoneName')?.value;
      if (offset !== `GMT${utcOffset}` && !(offset === 'GMT' && utcOffset === '+00:00')) throw new Error();
    }
  } catch {
    throw new InvitationError('invalid');
  }
  const result = { ...content, schemaVersion: 1 as const, timeZone: input.timeZone,
    ...('additionalLocations' in input && { additionalLocations: additionalLocations(input.additionalLocations) }) };
  if (Buffer.byteLength(JSON.stringify(result), 'utf16le') > 60 * 1024) throw new InvitationError('invalid');
  return result;
}
