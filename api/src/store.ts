import type { RsvpRecord } from './contracts.js';

export type CreateRsvpResult =
  | { outcome: 'created'; record: RsvpRecord }
  | { outcome: 'replayed'; record: RsvpRecord };

export type RateLimitResult = {
  allowed: boolean;
  retryAfterSeconds?: number;
};

export interface RsvpStore {
  createRsvp(
    record: RsvpRecord,
    idempotencyKey: string,
    requestHash: string,
  ): Promise<CreateRsvpResult>;
  listRsvps(eventId: string): Promise<readonly RsvpRecord[]>;
  deleteRsvp(eventId: string, responseId: string): Promise<boolean>;
  purgeExpired(eventIds: readonly string[], now: Date): Promise<number>;
  hitRateLimit(
    eventId: string,
    bucketKey: string,
    windowSeconds: number,
    maxRequests: number,
    now: Date,
  ): Promise<RateLimitResult>;
}

export class DuplicateSubmissionError extends Error {}

export class IdempotencyConflictError extends Error {}

export function responseRowKey(responseId: string) {
  return `rsvp_${responseId}`;
}

export function idempotencyRowKey(idempotencyKey: string) {
  return `idem_${idempotencyKey}`;
}
