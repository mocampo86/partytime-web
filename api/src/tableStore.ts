import { TableClient, type TableEntity } from '@azure/data-tables';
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

type RsvpEntity = TableEntity<
  RsvpRecord & {
    kind: 'rsvp';
  }
>;

type IdempotencyEntity = TableEntity<{
  kind: 'idempotency';
  responseId: string;
  requestHash: string;
  createdAt: string;
  expiresAt: string;
}>;

type RateLimitEntity = TableEntity<{
  count: number;
  windowStartedAt: string;
}>;

type StorageError = Error & { statusCode?: number; code?: string };

function isStatus(error: unknown, status: number) {
  const storageError = error as StorageError;
  return storageError?.statusCode === status || storageError?.code === String(status);
}

export function isMissingEntity(error: unknown) {
  const storageError = error as StorageError & {
    response?: { parsedBody?: { odataError?: { code?: string } } };
  };
  const code = storageError?.response?.parsedBody?.odataError?.code ?? storageError?.code;
  return isStatus(error, 404) && (code === 'ResourceNotFound' || code === 'EntityNotFound');
}

function escapeODataString(value: string) {
  return value.replace(/'/g, "''");
}

export class AzureTableRsvpStore implements RsvpStore {
  private readonly rsvpTable: TableClient;
  private readonly rateLimitTable: TableClient;

  constructor(
    connectionString: string,
    tableName = 'Rsvps',
    rateLimitTableName = 'RsvpRateLimits',
  ) {
    const validName = /^[A-Za-z][A-Za-z0-9]{2,62}$/;
    if (!validName.test(tableName) || !validName.test(rateLimitTableName)) {
      throw new Error('Los nombres de tablas RSVP no son válidos para Azure Table Storage.');
    }
    this.rsvpTable = TableClient.fromConnectionString(connectionString, tableName);
    this.rateLimitTable = TableClient.fromConnectionString(connectionString, rateLimitTableName, {
      allowInsecureConnection: connectionString === 'UseDevelopmentStorage=true' ||
        /TableEndpoint=http:\/\/(?:127\.0\.0\.1|localhost):/i.test(connectionString),
    });
  }

  async createRsvp(
    record: RsvpRecord,
    idempotencyKey: string,
    requestHash: string,
  ): Promise<CreateRsvpResult> {
    const responseEntity: RsvpEntity = {
      partitionKey: record.eventId,
      rowKey: responseRowKey(record.id),
      kind: 'rsvp',
      ...record,
    };
    const idempotencyEntity: IdempotencyEntity = {
      partitionKey: record.eventId,
      rowKey: idempotencyRowKey(idempotencyKey),
      kind: 'idempotency',
      responseId: record.id,
      requestHash,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    };

    try {
      await this.rsvpTable.submitTransaction([
        ['create', idempotencyEntity],
        ['create', responseEntity],
      ]);
      return { outcome: 'created', record };
    } catch (error) {
      if (!isStatus(error, 409)) throw error;
    }

    const marker = await this.getIdempotencyMarker(record.eventId, idempotencyKey);
    if (!marker) throw new DuplicateSubmissionError('Conflicto al crear la confirmación.');
    if (marker.requestHash !== requestHash) {
      throw new IdempotencyConflictError('La clave de idempotencia fue usada con otro contenido.');
    }
    const existing = await this.getRsvp(record.eventId, marker.responseId);
    if (!existing) throw new DuplicateSubmissionError('La confirmación ya fue procesada.');
    return { outcome: 'replayed', record: existing };
  }

  async listRsvps(eventId: string): Promise<readonly RsvpRecord[]> {
    const escapedEventId = escapeODataString(eventId);
    const records: RsvpRecord[] = [];
    const entities = this.rsvpTable.listEntities<RsvpEntity>({
      queryOptions: {
        filter: `PartitionKey eq '${escapedEventId}' and kind eq 'rsvp'`,
      },
    });
    for await (const entity of entities) {
      const { partitionKey: _partitionKey, rowKey: _rowKey, etag: _etag, timestamp: _timestamp, kind: _kind, ...record } =
        entity;
      records.push(record as RsvpRecord);
    }
    return records;
  }

  async deleteRsvp(eventId: string, responseId: string): Promise<boolean> {
    try {
      await this.rsvpTable.deleteEntity(eventId, responseRowKey(responseId));
      return true;
    } catch (error) {
      if (isMissingEntity(error)) return false;
      throw error;
    }
  }

  async purgeExpired(eventIds: readonly string[], now: Date): Promise<number> {
    let removed = 0;
    for (const eventId of eventIds) {
      const escapedEventId = escapeODataString(eventId);
      for (const table of [this.rsvpTable, this.rateLimitTable]) {
        const entities = table.listEntities<TableEntity<{ kind?: string }>>({
          queryOptions: {
            filter: `PartitionKey eq '${escapedEventId}' and expiresAt le '${now.toISOString()}'`,
            select: ['PartitionKey', 'RowKey', 'kind'],
          },
        });
        for await (const entity of entities) {
          try {
            await table.deleteEntity(entity.partitionKey, entity.rowKey, { etag: entity.etag });
            if (entity.kind === 'rsvp') removed += 1;
          } catch (error) {
            if (!isMissingEntity(error) && !isStatus(error, 412)) throw error;
          }
        }
      }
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
    const windowStartedAt = new Date(
      Math.floor(now.getTime() / (windowSeconds * 1_000)) * windowSeconds * 1_000,
    ).toISOString();
    const rowKey = `${bucketKey}_${windowStartedAt}`;
    const expiresAt = new Date(Date.parse(windowStartedAt) + windowSeconds * 1_000).toISOString();

    for (let attempt = 0; attempt < 16; attempt += 1) {
      try {
        const current = await this.rateLimitTable.getEntity<RateLimitEntity>(eventId, rowKey);
        const count = Number(current.count ?? 0);
        if (count >= maxRequests) {
          return { allowed: false, retryAfterSeconds: this.retryAfter(now, windowSeconds) };
        }
        await this.rateLimitTable.updateEntity(
          {
            partitionKey: eventId,
            rowKey,
            count: count + 1,
            windowStartedAt,
          },
          'Merge',
          { etag: current.etag },
        );
        return { allowed: true };
      } catch (error) {
        if (isMissingEntity(error)) {
          try {
            await this.rateLimitTable.createEntity({
              partitionKey: eventId,
              rowKey,
              count: 1,
              windowStartedAt,
              expiresAt,
            });
            return { allowed: true };
          } catch (createError) {
            if (!isStatus(createError, 409) && !isStatus(createError, 412)) throw createError;
          }
        } else if (!isStatus(error, 409) && !isStatus(error, 412)) {
          throw error;
        }
        if (attempt + 1 < 16)
          await new Promise((resolve) =>
            setTimeout(resolve, 5 + Math.random() * (20 + attempt * 10)),
          );
      }
    }

    return { allowed: false, retryAfterSeconds: this.retryAfter(now, windowSeconds) };
  }

  private retryAfter(now: Date, windowSeconds: number) {
    const elapsed = Math.floor(now.getTime() / 1_000) % windowSeconds;
    return Math.max(1, windowSeconds - elapsed);
  }

  private async getIdempotencyMarker(eventId: string, idempotencyKey: string) {
    try {
      return await this.rsvpTable.getEntity<IdempotencyEntity>(
        eventId,
        idempotencyRowKey(idempotencyKey),
      );
    } catch (error) {
      if (isMissingEntity(error)) return undefined;
      throw error;
    }
  }

  private async getRsvp(eventId: string, responseId: string) {
    try {
      const entity = await this.rsvpTable.getEntity<RsvpEntity>(
        eventId,
        responseRowKey(responseId),
      );
      const { partitionKey: _partitionKey, rowKey: _rowKey, etag: _etag, timestamp: _timestamp, kind: _kind, ...record } =
        entity;
      return record as RsvpRecord;
    } catch (error) {
      if (isMissingEntity(error)) return undefined;
      throw error;
    }
  }
}
