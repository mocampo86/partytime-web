import { randomUUID } from 'node:crypto';
import type { TableClient } from '@azure/data-tables';
import { type GalleryEvent } from './config.js';
import {
  classifyEmailError,
  deliver,
  message,
} from './email.js';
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
import {
  GalleryError,
  type DeliveryFormat,
  type SelectionContact,
} from './validation.js';

export type Header = {
  reference: string;
  hash: string;
  created: string;
  count: number;
  index: string;
  ready: boolean;
  mail: string;
  operationId?: string;
  providerId?: string;
  errorCode?: string;
  mailAttempts?: number;
  first: string;
  last: string;
  email: string;
  phone: string;
  deliveryFormat?: DeliveryFormat;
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
  client: SelectionContact,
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
        mailAttempts: 0,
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
    let claimEtag: string | undefined;
    try {
      claimEtag = (
        await db.updateEntity(
          {
            ...entity,
            mail: 'sending',
            mailAttempts: (header.mailAttempts ?? 0) + 1,
          },
          'Merge',
          { etag: header.etag },
        )
      ).etag;
    } catch (e) {
      // The receipt is already durable. Leave an unconfirmed claim for reconciliation.
      if (status(e) !== 412) console.warn('gallery_mail_claim_unconfirmed');
      return receipt;
    }
    if (!claimEtag) return receipt;
    let state: {
      state: string;
      providerId?: string;
      errorCode?: string;
    };
    try {
      state = await deliver(
        message(event, client, photos, header.reference, header.created),
        operationId,
      );
    } catch (e) {
      state = classifyEmailError(e);
    }
    const outcome = Object.fromEntries(
      Object.entries(state).filter(
        ([key, value]) => key !== 'state' && value !== undefined,
      ),
    );
    try {
      await db.updateEntity(
        { ...entity, ...outcome, mail: state.state },
        'Merge',
        { etag: claimEtag },
      );
    } catch {
      console.warn('gallery_mail_result_unconfirmed');
    }
  }
  return receipt;
}
