import type { RsvpRecord } from './contracts.js';
import {
  DuplicateSubmissionError,
  IdempotencyConflictError,
  idempotencyRowKey,
  responseRowKey,
  type CreateRsvpResult,
  type RateLimitResult,
  type RsvpStore,
} from './store.js';

type StoredEntity = Record<string, unknown> & {
  partitionKey: string;
  rowKey: string;
};

export class InMemoryRsvpStore implements RsvpStore {
  private readonly entities = new Map<string, StoredEntity>();
  private readonly rateLimits = new Map<string, { eventId: string; count: number; expiresAt: number }>();
  failNextOperation = false;

  private key(partitionKey: string, rowKey: string) {
    return `${partitionKey}\n${rowKey}`;
  }

  private failIfRequested() {
    if (this.failNextOperation) {
      this.failNextOperation = false;
      throw new Error('Operación de almacenamiento simulada con error.');
    }
  }

  async createRsvp(
    record: RsvpRecord,
    idempotencyKey: string,
    requestHash: string,
  ): Promise<CreateRsvpResult> {
    this.failIfRequested();
    const idempotencyEntity = this.entities.get(
      this.key(record.eventId, idempotencyRowKey(idempotencyKey)),
    );
    if (idempotencyEntity) {
      if (idempotencyEntity.requestHash !== requestHash) {
        throw new IdempotencyConflictError(
          'La clave de idempotencia fue usada con otro contenido.',
        );
      }
      const responseId = String(idempotencyEntity.responseId ?? '');
      const existing = this.entities.get(this.key(record.eventId, responseRowKey(responseId)));
      if (!existing) throw new DuplicateSubmissionError('La confirmación ya fue procesada.');
      return { outcome: 'replayed', record: existing as unknown as RsvpRecord };
    }

    const responseEntity = {
      partitionKey: record.eventId,
      rowKey: responseRowKey(record.id),
      kind: 'rsvp',
      ...record,
    };
    const idempotencyNewEntity = {
      partitionKey: record.eventId,
      rowKey: idempotencyRowKey(idempotencyKey),
      kind: 'idempotency',
      responseId: record.id,
      requestHash,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    };
    this.entities.set(this.key(responseEntity.partitionKey, responseEntity.rowKey), responseEntity);
    this.entities.set(
      this.key(idempotencyNewEntity.partitionKey, idempotencyNewEntity.rowKey),
      idempotencyNewEntity,
    );
    return { outcome: 'created', record };
  }

  async listRsvps(eventId: string): Promise<readonly RsvpRecord[]> {
    this.failIfRequested();
    return [...this.entities.values()]
      .filter((entity) => entity.partitionKey === eventId && entity.kind === 'rsvp')
      .map((entity) => entity as unknown as RsvpRecord);
  }

  async deleteRsvp(eventId: string, responseId: string): Promise<boolean> {
    this.failIfRequested();
    return this.entities.delete(this.key(eventId, responseRowKey(responseId)));
  }

  async purgeExpired(eventIds: readonly string[], now: Date): Promise<number> {
    this.failIfRequested();
    let removed = 0;
    for (const [key, entity] of this.entities) {
      if (
        eventIds.includes(entity.partitionKey) &&
        typeof entity.expiresAt === 'string' &&
        new Date(entity.expiresAt) <= now
      ) {
        this.entities.delete(key);
        if (entity.kind === 'rsvp') removed += 1;
      }
    }
    for (const [key, bucket] of this.rateLimits) {
      if (eventIds.includes(bucket.eventId) && bucket.expiresAt <= now.getTime()) this.rateLimits.delete(key);
    }
    return removed;
  }

  async hitRateLimit(
    eventId: string,
    bucketKey: string,
    windowSeconds: number,
    maxRequests: number,
    now: Date,
  ): Promise<RateLimitResult> {
    this.failIfRequested();
    const windowId = Math.floor(now.getTime() / (windowSeconds * 1_000));
    const key = `${eventId}:${bucketKey}:${windowId}`;
    const count = (this.rateLimits.get(key)?.count ?? 0) + 1;
    this.rateLimits.set(key, { eventId, count, expiresAt: (windowId + 1) * windowSeconds * 1_000 });
    return count <= maxRequests
      ? { allowed: true }
      : { allowed: false, retryAfterSeconds: windowSeconds };
  }
}
