import { UUID_PATTERN, type AuthorizedEvent } from './contracts.js';

export const authorizedEvents: readonly AuthorizedEvent[] = [{
  id: '1946e149-1451-41aa-9995-dac3c0f5fcc9',
  slug: 'prueba-rsvp',
  title: 'Evento de prueba RSVP',
  status: 'published',
  demo: false,
  rsvpEnabled: true,
  maxCompanions: 3,
}];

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
