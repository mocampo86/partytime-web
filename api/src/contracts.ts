export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const RSVP_LIMITS = {
  maxRequestBytes: 8_192,
  guestNameMaxLength: 120,
  messageMaxLength: 1_000,
  companionsMax: 10,
  rateLimitWindowSeconds: 60,
  rateLimitMaxRequests: 5,
} as const;

export type RsvpAttendance = 'yes' | 'no';
export type RsvpStatus = 'submitted';
export type EventStatus = 'draft' | 'published';

export type RsvpRequestBody = {
  guestName: string;
  attendance: RsvpAttendance;
  companions: number;
  message: string;
};

export type RsvpRecord = RsvpRequestBody & {
  id: string;
  eventId: string;
  createdAt: string;
  status: RsvpStatus;
  expiresAt: string;
};

export type AuthorizedEvent = {
  id: string;
  slug: string;
  title: string;
  status: EventStatus;
  rsvpEnabled: boolean;
  demo: boolean;
  maxCompanions?: number;
};

export type AdminEvent = Pick<AuthorizedEvent, 'id' | 'slug' | 'title'>;

export type AdminRsvpListItem = Pick<
  RsvpRecord,
  'id' | 'guestName' | 'attendance' | 'companions' | 'message' | 'createdAt'
>;

export type AdminRsvpSummary = {
  total: number;
  attending: number;
  absent: number;
  companions: number;
  totalGuests: number;
};

export type AdminRsvpListResponse = {
  items: readonly AdminRsvpListItem[];
  total: number;
  limit: number;
  offset: number;
  nextOffset?: number;
  summary: AdminRsvpSummary;
};

export type ApiErrorCode =
  | 'invalid_request'
  | 'invalid_json'
  | 'invalid_content_type'
  | 'missing_idempotency_key'
  | 'invalid_idempotency_key'
  | 'event_not_found'
  | 'rsvp_disabled'
  | 'payload_too_large'
  | 'rate_limited'
  | 'duplicate_submission'
  | 'idempotency_conflict'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'storage_unavailable'
  | 'configuration_unavailable'
  | 'internal_error';

export type ApiFailure = {
  status: number;
  code: ApiErrorCode;
  message: string;
  headers?: Record<string, string>;
};

export type Logger = {
  warn(message: string): void;
  error(message: string): void;
};
