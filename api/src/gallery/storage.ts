import { createHash } from 'node:crypto';
import {
  BlobServiceClient,
  BlobSASPermissions,
  ContainerClient,
} from '@azure/storage-blob';
import { TableClient } from '@azure/data-tables';
import { isMissingEntity } from '../tableStore.js';
import { required } from './config.js';

export const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
export const pageSize = 48;
export type Entry = {
  number: number;
  path: string;
  blob: string;
  width: number;
  height: number;
};
export type Index = {
  total: number;
  pages: { key: string; first: number; last: number }[];
};
export const status = (e: unknown) =>
  (e as { statusCode?: number })?.statusCode;
function tableClient(name: string) {
  if (!/^[A-Za-z][A-Za-z0-9]{2,62}$/.test(name))
    throw new Error('Invalid table name');
  const connection = required('AZURE_TABLES_CONNECTION_STRING');
  return TableClient.fromConnectionString(connection, name, {
    allowInsecureConnection:
      /TableEndpoint=http:\/\/(?:127\.0\.0\.1|localhost):/i.test(connection) ||
      connection === 'UseDevelopmentStorage=true',
  });
}
export function table() {
  return tableClient(process.env.GALLERY_TABLE_NAME || 'GalleryData');
}
export function namedTable(name: string) {
  return tableClient(name);
}
export function rateTable() {
  return tableClient(process.env.GALLERY_RATE_TABLE_NAME || 'RsvpRateLimits');
}
export function previews() {
  return BlobServiceClient.fromConnectionString(
    required('GALLERY_BLOB_CONNECTION_STRING'),
  ).getContainerClient(required('GALLERY_PREVIEW_CONTAINER'));
}
export async function read<T>(
  container: ContainerClient,
  key: string,
): Promise<T> {
  return JSON.parse(
    (await container.getBlockBlobClient(key).downloadToBuffer()).toString(),
  );
}
export async function lookup<T extends Record<string, unknown>>(
  db: TableClient,
  partition: string,
  key: string,
) {
  try {
    return await db.getEntity<T>(partition, key);
  } catch (e) {
    if (isMissingEntity(e)) return undefined;
    throw e;
  }
}
export async function assign(
  db: TableClient,
  id: string,
  path: string,
): Promise<number> {
  const rowKey = `path:${digest(path)}`;
  for (let i = 0; i < 16; i++) {
    const existing = await lookup<{ number: number; path: string }>(
      db,
      id,
      rowKey,
    );
    if (existing) {
      if (existing.path !== path) throw new Error('Photo path conflict');
      return existing.number;
    }
    const previous = await lookup<{ number: number }>(db, id, 'counter');
    const number = (previous?.number ?? 0) + 1;
    const counter = { partitionKey: id, rowKey: 'counter', number };
    try {
      await db.submitTransaction([
        previous
          ? ['update', counter, 'Replace', { etag: previous.etag }]
          : ['create', counter],
        ['create', { partitionKey: id, rowKey, number, path }],
        [
          'create',
          { partitionKey: id, rowKey: `number:${number}`, number, path },
        ],
      ]);
      return number;
    } catch (e) {
      if (![409, 412].includes(status(e) ?? 0)) throw e;
      await new Promise((resolve) =>
        setTimeout(resolve, 10 + Math.random() * 40),
      );
    }
  }
  throw new Error('Photo allocator busy');
}

export async function publication(id: string) {
  return lookup<{ key: string; fingerprint: string }>(table(), id, 'published');
}
export async function publicPhoto(
  container: ContainerClient,
  entry: Entry,
  expiry: number,
) {
  const blob = container.getBlockBlobClient(entry.blob);
  return {
    number: entry.number,
    width: entry.width,
    height: entry.height,
    url: await blob.generateSasUrl({
      permissions: BlobSASPermissions.parse('r'),
      expiresOn: new Date(Math.min(expiry, Date.now() + 15 * 60_000)),
    }),
  };
}
export async function resolvePhotos(
  container: ContainerClient,
  index: Index,
  numbers: number[],
) {
  const wanted = new Set(numbers);
  const result: Entry[] = [];
  let pos = 0;
  for (const page of index.pages) {
    while (pos < numbers.length && numbers[pos]! < page.first) pos++;
    if (pos < numbers.length && numbers[pos]! <= page.last)
      result.push(
        ...(await read<Entry[]>(container, page.key)).filter((p) =>
          wanted.has(p.number),
        ),
      );
  }
  return result;
}
