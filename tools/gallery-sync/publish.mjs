import sharp from 'sharp';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { catalog, required } from '../../api/dist/gallery/config.js';
import {
  assign,
  digest,
  pageSize,
  previews,
  publication,
  status,
  table,
} from '../../api/dist/gallery/storage.js';

const requireApi = createRequire(
  new URL('../../api/package.json', import.meta.url),
);
const { ContainerClient, BlobServiceClient } = requireApi(
  '@azure/storage-blob',
);

export async function renderPreview(buffer, opacity) {
  const input = sharp(buffer, { limitInputPixels: 80_000_000 });
  const meta = await input.metadata();
  if (!['jpeg', 'png', 'webp'].includes(meta.format))
    throw new Error('Unsupported image');
  const {
    data,
    info: { width, height },
  } = await input
    .rotate()
    .resize({
      width: 1000,
      height: 1000,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .png()
    .toBuffer({ resolveWithObject: true });
  let rendered = sharp(data);
  if (opacity > 0) {
    const size = Math.max(1, Math.min(width / 6, height / 3));
    const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg"><g opacity="${opacity}"><text x="50%" y="50%" dy=".35em" text-anchor="middle" font-family="sans-serif" font-weight="bold" font-size="${size}" stroke="#151515" stroke-width="${size / 45}" fill="white">PartyTime</text></g></svg>`;
    rendered = rendered.composite([{ input: Buffer.from(svg) }]);
  }
  return {
    width,
    height,
    data: await rendered.webp({ quality: 78 }).toBuffer(),
  };
}

async function immutable(client, data, type, metadata = {}) {
  try {
    await client.uploadData(data, {
      conditions: { ifNoneMatch: '*' },
      metadata,
      blobHTTPHeaders: { blobContentType: type },
    });
  } catch (err) {
    if (
      ![
        'BlobAlreadyExists',
        'BlobImmutableDueToPolicy',
        'BlobImmutableDueToLegalHold',
        'ConditionNotMet',
        'TargetConditionNotMet',
        'OperationNotAllowedInCurrentState',
      ].includes(err.details?.errorCode ?? err.code) &&
      ![409, 412].includes(status(err))
    )
      throw err;
  }
}

function superseded() {
  const error = new Error('A newer gallery publication already committed');
  error.name = 'PublicationSuperseded';
  return error;
}

export async function publish(event, hooks = {}) {
  const target = previews(),
    db = table();
  const connection = process.env.GALLERY_SOURCE_CONNECTION_STRING;
  const source = connection
    ? BlobServiceClient.fromConnectionString(connection).getContainerClient(
        new URL(event.containerUrl).pathname.split('/').filter(Boolean).at(-1),
      )
    : new ContainerClient(event.containerUrl);
  const clean = (url) =>
    new URL(url).origin + new URL(url).pathname.replace(/\/$/, '');
  if (
    clean(source.url) !== clean(event.containerUrl) ||
    clean(source.url) === clean(target.url)
  )
    throw new Error('Invalid storage separation');
  if ((await target.getAccessPolicy()).blobPublicAccess)
    throw new Error('Preview container must be private');
  const previous = await publication(event.id);
  const entries = [],
    originals = [];
  for await (const page of source
    .listBlobsFlat({ prefix: event.prefix })
    .byPage({ maxPageSize: 500 })) {
    originals.push(
      ...page.segment.blobItems.filter((item) =>
        /\.(jpe?g|png|webp)$/i.test(item.name),
      ),
    );
  }
  originals.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const fingerprint = digest(
    JSON.stringify([
      clean(source.url),
      event.watermarkOpacity,
      'webp-v1',
      originals.map((i) => [i.name, i.properties.etag]),
    ]),
  );
  if (previous?.fingerprint === fingerprint) return;
  for (const item of originals) {
    const blob = `${event.id}/preview/${digest(JSON.stringify([source.url.split('?')[0], item.name, item.properties.etag, event.watermarkOpacity, 'webp-v1']))}.webp`;
    const client = target.getBlockBlobClient(blob);
    let width, height;
    try {
      const { metadata } = await client.getProperties();
      width = Number(metadata.width);
      height = Number(metadata.height);
    } catch (err) {
      if (status(err) !== 404) throw err;
      if (item.properties.contentLength > 64 * 1024 * 1024) {
        console.warn('Skipped oversized image:', item.name);
        continue;
      }
      const bytes = await source
        .getBlockBlobClient(item.name)
        .downloadToBuffer(0, undefined, {
          conditions: { ifMatch: item.properties.etag },
        });
      let image;
      try {
        image = await renderPreview(bytes, event.watermarkOpacity);
      } catch {
        console.warn('Skipped undecodable image:', item.name);
        continue;
      }
      ({ width, height } = image);
      await immutable(client, image.data, 'image/webp', {
        width: String(width),
        height: String(height),
      });
    }
    if (
      !Number.isFinite(width) ||
      width <= 0 ||
      !Number.isFinite(height) ||
      height <= 0
    )
      throw new Error('Invalid stored preview metadata');
    entries.push({
      number: await assign(db, event.id, item.name),
      path: item.name,
      blob,
      width,
      height,
    });
  }
  entries.sort((a, b) => a.number - b.number);
  const version = digest(JSON.stringify(entries));
  const key = `${event.id}/index/${version}.json`;
  const pages = [];
  for (let i = 0; i < entries.length; i += pageSize) {
    const part = entries.slice(i, i + pageSize);
    const content = JSON.stringify(part);
    const pageKey = `${event.id}/pages/${digest(content)}.json`;
    await immutable(
      target.getBlockBlobClient(pageKey),
      Buffer.from(content),
      'application/json',
    );
    pages.push({
      first: part[0].number,
      last: part.at(-1).number,
      key: pageKey,
    });
  }
  await immutable(
    target.getBlockBlobClient(key),
    Buffer.from(JSON.stringify({ total: entries.length, pages })),
    'application/json',
  );
  await hooks.beforeCommit?.({ event, key, fingerprint, entries, previous });
  const pointer = {
    partitionKey: event.id,
    rowKey: 'published',
    key,
    fingerprint,
    total: entries.length,
    publishedAt: new Date().toISOString(),
  };
  try {
    if (previous)
      await db.updateEntity(pointer, 'Replace', { etag: previous.etag });
    else await db.createEntity(pointer);
  } catch (error) {
    if ([409, 412].includes(status(error) ?? 0)) {
      const current = await publication(event.id).catch(() => undefined);
      if (current?.fingerprint === fingerprint && current.key === key) return;
      throw superseded();
    }
    throw error;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  required('GALLERY_EVENTS_JSON');
  for (const event of catalog().filter((e) => e.active)) {
    try {
      await publish(event);
      console.log('Published:', event.id);
    } catch (error) {
      const failure = error;
      const reason =
        failure?.details?.errorCode ??
        failure?.code ??
        failure?.statusCode ??
        (failure instanceof Error ? failure.name : 'unknown');
      console.error('Publication failed:', event.id, reason);
      process.exitCode = 1;
    }
  }
}
