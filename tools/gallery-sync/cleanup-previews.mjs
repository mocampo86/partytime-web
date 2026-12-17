import { pathToFileURL } from 'node:url';
import {
  previews,
  publication,
  read,
  status,
} from '../../api/dist/gallery/storage.js';
import { retentionDays } from '../../api/dist/gallery/retention.js';

const eventPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

export async function cleanupPreviews(
  eventId,
  { cutoff, confirmDelete = false } = {},
) {
  if (!eventPattern.test(eventId ?? '')) throw Error('Invalid event');
  if (!(cutoff instanceof Date) || !Number.isFinite(cutoff.getTime()))
    throw Error('Invalid cutoff');
  const target = previews();
  const pointer = await publication(eventId);
  if (!pointer) throw Error('No published gallery');
  const index = await read(target, pointer.key);
  const live = new Set();
  for (const page of index.pages)
    for (const entry of await read(target, page.key)) live.add(entry.blob);
  const prefix = `${eventId}/preview/`;
  const result = {
    scanned: 0,
    live: 0,
    candidates: 0,
    candidateBytes: 0,
    deleted: 0,
    errors: 0,
  };
  const candidates = [];
  for await (const blob of target.listBlobsFlat({ prefix })) {
    if (!blob.name.startsWith(prefix)) continue;
    result.scanned += 1;
    if (live.has(blob.name)) {
      result.live += 1;
      continue;
    }
    const modified = blob.properties.lastModified;
    if (!(modified instanceof Date) || modified.getTime() > cutoff.getTime())
      continue;
    result.candidates += 1;
    result.candidateBytes += blob.properties.contentLength ?? 0;
    candidates.push(blob.name);
  }
  const current = await publication(eventId);
  if (!current || current.key !== pointer.key || current.etag !== pointer.etag)
    throw Error('Publication changed during cleanup');
  if (!confirmDelete) return result;
  for (const name of candidates) {
    try {
      await target.getBlockBlobClient(name).delete();
      result.deleted += 1;
    } catch (error) {
      if (status(error) === 404) continue;
      result.errors += 1;
    }
  }
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const confirmDelete = args.includes('--confirm-delete');
  const dayArgument = args.find((arg) => arg.startsWith('--days='));
  const positional = args.filter(
    (arg) => arg !== '--confirm-delete' && !arg.startsWith('--days='),
  );
  if (
    positional.length !== 1 ||
    args.some(
      (arg) =>
        arg.startsWith('--') &&
        arg !== '--confirm-delete' &&
        !arg.startsWith('--days='),
    )
  ) {
    console.error(
      'Uso: node tools/gallery-sync/cleanup-previews.mjs <eventId> [--days=30] [--confirm-delete]',
    );
    process.exitCode = 2;
  } else {
    try {
      const days = retentionDays(
        dayArgument?.slice('--days='.length) ??
          process.env.GALLERY_PREVIEW_RETENTION_DAYS,
        30,
      );
      const result = await cleanupPreviews(positional[0], {
        cutoff: new Date(Date.now() - days * 24 * 3600 * 1000),
        confirmDelete,
      });
      console.log(
        JSON.stringify({
          modo: confirmDelete ? 'eliminacion-confirmada' : 'simulacion-sin-cambios',
          retencionDias: days,
          previewsRevisadas: result.scanned,
          previewsEnUso: result.live,
          candidatas: result.candidates,
          bytesCandidatos: result.candidateBytes,
          eliminadas: result.deleted,
          errores: result.errors,
        }),
      );
      if (result.errors) process.exitCode = 1;
    } catch {
      console.error('No se pudo ejecutar la limpieza de previews.');
      process.exitCode = 1;
    }
  }
}
