import { randomUUID } from 'node:crypto';
import type { TableClient } from '@azure/data-tables';
import { MissingSetting, type GalleryEvent } from './config.js';
import { deliver, message, type Client } from './email.js';
import {
  digest,
  lookup,
  previews,
  publication,
  read,
  resolvePhotos,
  status,
  table,
  type Entry,
  type Index,
} from './storage.js';
import { GalleryError } from './validation.js';

type Header = {
  reference: string;
  hash: string;
  created: string;
  count: number;
  index: string;
  ready: boolean;
  mail: string;
};
export function chunks(photos: Entry[]) {
  const result: string[] = [];
  let parts: string[] = [],
    bytes = 4;
  for (const p of photos) {
    const part = JSON.stringify([p.number, p.path]);
    const cost = Buffer.byteLength(part, 'utf16le') + 2;
    if (bytes + cost > 60_000 && parts.length) {
      result.push(`[${parts.join(',')}]`);
      parts = [];
      bytes = 4;
    }
    parts.push(part);
    bytes += cost;
  }
  if (parts.length) result.push(`[${parts.join(',')}]`);
  return result;
}
async function details(db: TableClient, ref: string, photos: Entry[]) {
  const parts = chunks(photos);
  for (let i = 0; i < parts.length; i++) {
    try {
      await db.createEntity({
        partitionKey: ref,
        rowKey: `detail:${String(i).padStart(8, '0')}`,
        items: parts[i]!,
      });
    } catch (e) {
      if (status(e) !== 409) throw e;
    }
  }
}
export async function submit(
  event: GalleryEvent,
  key: string,
  client: Client,
  ids: number[],
) {
  const db = table(),
    container = previews(),
    rowKey = `selection:${key}`;
  const hash = digest(JSON.stringify([client, ids]));
  let header = await lookup<Header>(db, event.id, rowKey);
  if (header && header.hash !== hash)
    throw new GalleryError(409, 'El intento ya corresponde a otra selección.');
  const load = async (indexKey: string) => {
    const entries = await resolvePhotos(
      container,
      await read<Index>(container, indexKey),
      ids,
    );
    const available = new Set(entries.map((p) => p.number));
    if (available.size !== ids.length)
      throw new GalleryError(
        409,
        'Hay fotos retiradas. Revisá tu selección.',
        ids.filter((n) => !available.has(n)),
      );
    return entries;
  };
  let photos: Entry[] | undefined;
  if (!header) {
    const current = await publication(event.id);
    if (!current)
      throw new GalleryError(409, 'La galería todavía no está publicada.');
    photos = await load(current.key);
    try {
      await db.createEntity({
        partitionKey: event.id,
        rowKey,
        reference: randomUUID(),
        eventId: event.id,
        eventName: event.name,
        hash,
        created: new Date().toISOString(),
        count: ids.length,
        index: current.key,
        ready: false,
        mail: 'pending',
        ...client,
      });
    } catch (e) {
      if (status(e) !== 409) throw e;
    }
    header = await db.getEntity<Header>(event.id, rowKey);
    if (header.hash !== hash)
      throw new GalleryError(
        409,
        'El intento ya corresponde a otra selección.',
      );
    if (header.index !== current.key) photos = undefined;
  }
  const receipt = {
    reference: header.reference,
    count: header.count,
    stored: true,
  };
  if (header.ready && header.mail !== 'pending') return receipt;
  photos ??= await load(header.index);
  if (!header.ready) {
    await details(db, header.reference, photos);
    try {
      await db.updateEntity(
        { partitionKey: event.id, rowKey, ready: true },
        'Merge',
        { etag: header.etag },
      );
    } catch (e) {
      if (status(e) !== 412) throw e;
    }
    header = await db.getEntity<Header>(event.id, rowKey);
    if (!header.ready) throw new Error('Incomplete selection');
  }
  if (header.mail === 'pending') {
    const operationId = header.reference,
      entity = { partitionKey: event.id, rowKey, operationId };
    try {
      await db.updateEntity({ ...entity, mail: 'sending' }, 'Merge', {
        etag: header.etag,
      });
    } catch (e) {
      // The receipt is already durable. Leave an unconfirmed claim for reconciliation.
      if (status(e) !== 412) console.warn('gallery_mail_claim_unconfirmed');
      return receipt;
    }
    let state;
    try {
      state = await deliver(
        message(event, client, photos, header.reference, header.created),
        operationId,
      );
    } catch (e) {
      const code = status(e);
      state = {
        state:
          e instanceof MissingSetting ||
          (code && [400, 401, 403, 413, 429].includes(code))
            ? 'failed'
            : 'uncertain',
        errorCode:
          e instanceof MissingSetting
            ? 'email_configuration'
            : code
              ? `provider_${code}`
              : 'unconfirmed',
      };
    }
    try {
      await db.updateEntity(
        { ...entity, ...state, mail: state.state },
        'Merge',
      );
    } catch {
      console.warn('gallery_mail_result_unconfirmed');
    }
  }
  return receipt;
}
