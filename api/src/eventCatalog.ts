import { UUID_PATTERN, type AuthorizedEvent } from './contracts.js';

export const authorizedEvents: readonly AuthorizedEvent[] = [];

export function findAuthorizedEvent(
  eventId: string | undefined,
  events: readonly AuthorizedEvent[] = authorizedEvents,
) {
  const normalizedEventId = eventId?.trim().toLowerCase();
  if (!normalizedEventId || !UUID_PATTERN.test(normalizedEventId)) return undefined;

  return events.find((event) => event.id.toLowerCase() === normalizedEventId);
}

export function toAdminEvent(event: AuthorizedEvent) {
  return {
    id: event.id,
    slug: event.slug,
    title: event.title,
  };
}
