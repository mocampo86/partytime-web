import type { TableClient } from '@azure/data-tables';

const systemProperties = new Set([
  'partitionKey',
  'rowKey',
  'etag',
  'timestamp',
  'odata.metadata',
]);
const unsafeProperties = new Set(['__proto__', 'constructor', 'prototype']);
const usableProperty = (key: string) =>
  !systemProperties.has(key) &&
  !unsafeProperties.has(key) &&
  !key.startsWith('odata.');

export function serializeEntity(entity: Record<string, unknown>) {
  const partitionKey = entity.partitionKey,
    rowKey = entity.rowKey;
  if (
    typeof partitionKey !== 'string' ||
    !partitionKey ||
    typeof rowKey !== 'string' ||
    !rowKey
  )
    throw new Error('Invalid table entity');
  const properties: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entity)) {
    if (usableProperty(key) && value !== undefined) properties[key] = value;
  }
  return JSON.stringify({ partitionKey, rowKey, properties });
}

export function parseBackupLine(
  line: string,
): Record<string, unknown> & { partitionKey: string; rowKey: string } {
  const parsed: unknown = JSON.parse(line);
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed)
  )
    throw new Error('Invalid backup row');
  const row = parsed as Record<string, unknown>;
  if (
    typeof row.partitionKey !== 'string' ||
    !row.partitionKey ||
    typeof row.rowKey !== 'string' ||
    !row.rowKey ||
    !row.properties ||
    typeof row.properties !== 'object' ||
    Array.isArray(row.properties)
  )
    throw new Error('Invalid backup row');
  const properties = Object.fromEntries(
    Object.entries(row.properties as Record<string, unknown>).filter(
      ([key]) => usableProperty(key),
    ),
  );
  return {
    partitionKey: row.partitionKey,
    rowKey: row.rowKey,
    ...properties,
  };
}

export async function exportRows(
  db: TableClient,
  writeLine: (line: string) => Promise<void> | void,
) {
  let count = 0;
  for await (const entity of db.listEntities()) {
    await writeLine(serializeEntity(entity));
    count += 1;
  }
  return count;
}

export async function restoreRows(
  db: TableClient,
  lines: Iterable<string> | AsyncIterable<string>,
) {
  let count = 0;
  for await (const line of lines) {
    if (!line.trim()) continue;
    await db.upsertEntity(parseBackupLine(line), 'Replace');
    count += 1;
  }
  return count;
}
