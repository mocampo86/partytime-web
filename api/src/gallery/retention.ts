import type { TableClient } from '@azure/data-tables';
import { status } from './storage.js';

const eventPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const referencePattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

export function retentionDays(value: unknown, fallback = 395) {
  if (value === undefined || value === '') return fallback;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > 3650)
    throw new Error('Invalid retention days');
  return days;
}

function validEventIds(eventIds: readonly string[]) {
  if (!eventIds.length || eventIds.some((id) => !eventPattern.test(id)))
    throw new Error('Invalid event list');
}

async function remove(
  db: TableClient,
  partitionKey: string,
  rowKey: string,
  etag?: string,
) {
  try {
    await db.deleteEntity(partitionKey, rowKey, { etag: etag ?? '*' });
    return true;
  } catch (error) {
    if (status(error) === 404) return false;
    throw error;
  }
}

export async function purgeExpiredSelections(
  db: TableClient,
  eventIds: readonly string[],
  cutoff: Date,
  confirmDelete = false,
) {
  validEventIds(eventIds);
  const result = {
    selectionCandidates: 0,
    selectionsDeleted: 0,
    detailCandidates: 0,
    detailsDeleted: 0,
    errors: 0,
  };
  for (const eventId of eventIds) {
    const headers: {
      partitionKey: string;
      rowKey: string;
      reference?: string | undefined;
      created?: string | undefined;
      etag?: string | undefined;
    }[] = [];
    for await (const row of db.listEntities<{
      reference?: string;
      created?: string;
    }>({
      queryOptions: {
        filter: `PartitionKey eq '${eventId}' and RowKey ge 'selection:' and RowKey lt 'selection;'`,
      },
    })) {
      headers.push({
        partitionKey: row.partitionKey ?? eventId,
        rowKey: row.rowKey ?? '',
        reference: row.reference,
        created: row.created,
        etag: row.etag,
      });
    }
    for (const header of headers) {
      const created = Date.parse(header.created ?? '');
      if (!Number.isFinite(created) || created > cutoff.getTime()) continue;
      result.selectionCandidates += 1;
      try {
        if (!header.reference || !referencePattern.test(header.reference))
          throw new Error('Invalid selection reference');
        const details: { rowKey: string; etag?: string }[] = [];
        for await (const row of db.listEntities({
          queryOptions: {
            filter: `PartitionKey eq '${header.reference}'`,
          },
        })) {
          if (!row.rowKey?.startsWith('detail:'))
            throw new Error('Unexpected selection detail row');
          details.push({ rowKey: row.rowKey, etag: row.etag });
        }
        result.detailCandidates += details.length;
        if (!confirmDelete) continue;
        for (const detail of details) {
          if (await remove(db, header.reference, detail.rowKey, detail.etag))
            result.detailsDeleted += 1;
        }
        if (await remove(db, header.partitionKey, header.rowKey, header.etag))
          result.selectionsDeleted += 1;
      } catch {
        result.errors += 1;
      }
    }
  }
  return result;
}

export async function purgeExpiredRateLimits(
  db: TableClient,
  eventIds: readonly string[],
  now: Date,
  confirmDelete = false,
) {
  validEventIds(eventIds);
  const result = { candidates: 0, deleted: 0, errors: 0 };
  for (const eventId of eventIds) {
    const partition = `gallery:${eventId}`;
    const rows: { rowKey: string; etag?: string }[] = [];
    for await (const row of db.listEntities({
      queryOptions: {
        filter: `PartitionKey eq '${partition}' and expiresAt le '${now.toISOString()}'`,
      },
    })) {
      if (row.rowKey) rows.push({ rowKey: row.rowKey, etag: row.etag });
    }
    result.candidates += rows.length;
    if (!confirmDelete) continue;
    for (const row of rows) {
      try {
        if (await remove(db, partition, row.rowKey, row.etag))
          result.deleted += 1;
      } catch {
        result.errors += 1;
      }
    }
  }
  return result;
}
