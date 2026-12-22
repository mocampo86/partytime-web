import { randomUUID } from 'node:crypto';
import type { TableClient } from '@azure/data-tables';
import type { GalleryEvent } from './config.js';
import {
  classifyEmailError,
  deliver,
  message,
  type MailPhoto,
} from './email.js';
import type { Header } from './selections.js';
import { lookup, status, table } from './storage.js';
import {
  contact,
  existingDeliveryFormat,
  GalleryError,
} from './validation.js';

const eventPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const keyPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

export function selectionRowKey(key: string) {
  if (!keyPattern.test(key)) throw new GalleryError(400, 'Referencia inválida.');
  return `selection:${key}`;
}

function validEventId(eventId: string) {
  if (!eventPattern.test(eventId))
    throw new GalleryError(400, 'Evento inválido.');
}

export async function listMailAttention(eventId: string, db: TableClient = table()) {
  validEventId(eventId);
  const rows = [];
  for await (const row of db.listEntities<Header>({
    queryOptions: {
      filter: `PartitionKey eq '${eventId}' and RowKey ge 'selection:' and RowKey lt 'selection;'`,
    },
  })) {
    if (row.mail === 'accepted') continue;
    rows.push({
      eventId,
      key: (row.rowKey ?? '').slice('selection:'.length),
      reference: row.reference,
      created: row.created,
      count: row.count,
      ready: row.ready === true,
      mail: row.mail,
      operationId: row.operationId ?? '',
      errorCode: row.errorCode ?? '',
      mailAttempts: row.mailAttempts ?? 0,
    });
  }
  return rows.sort((a, b) => a.created.localeCompare(b.created));
}

function detailPhotos(value: unknown): MailPhoto[] {
  if (!Array.isArray(value)) throw new Error('Invalid selection detail');
  return value.map((item) => {
    if (
      !Array.isArray(item) ||
      item.length !== 2 ||
      !Number.isSafeInteger(item[0]) ||
      item[0] < 1 ||
      typeof item[1] !== 'string' ||
      !item[1]
    )
      throw new Error('Invalid selection detail');
    return { number: item[0], path: item[1] };
  });
}

export async function selectionDetails(db: TableClient, reference: string) {
  if (!keyPattern.test(reference)) throw new Error('Invalid selection reference');
  const rows: { rowKey: string; items: string }[] = [];
  for await (const row of db.listEntities<{ rowKey: string; items: string }>({
    queryOptions: { filter: `PartitionKey eq '${reference}'` },
  })) {
    if (!row.rowKey.startsWith('detail:') || typeof row.items !== 'string')
      throw new Error('Invalid selection detail');
    rows.push({ rowKey: row.rowKey, items: row.items });
  }
  rows.sort((a, b) => a.rowKey.localeCompare(b.rowKey));
  return rows.flatMap((row) => detailPhotos(JSON.parse(row.items)));
}

export async function resendFailedSelection(
  event: GalleryEvent,
  key: string,
  options: {
    db?: TableClient;
    send?: typeof deliver;
  } = {},
) {
  validEventId(event.id);
  const db = options.db ?? table(),
    send = options.send ?? deliver,
    rowKey = selectionRowKey(key);
  const row = await lookup<Header>(db, event.id, rowKey);
  if (!row) throw new GalleryError(404, 'La solicitud no existe.');
  if (!row.ready || row.mail !== 'failed')
    throw new GalleryError(409, 'La solicitud no es un fallo confirmado.');
  const photos = await selectionDetails(db, row.reference);
  if (photos.length !== row.count)
    throw new GalleryError(409, 'La solicitud almacenada está incompleta.');
  const operationId = randomUUID(),
    entity = { partitionKey: event.id, rowKey, operationId };
  let claimEtag: string | undefined;
  try {
    claimEtag = (
      await db.updateEntity(
        {
          ...entity,
          mail: 'sending',
          mailAttempts: (row.mailAttempts ?? 1) + 1,
          resendRequestedAt: new Date().toISOString(),
          providerId: '',
          errorCode: '',
        },
        'Merge',
        { etag: row.etag },
      )
    ).etag;
  } catch (error) {
    if ([409, 412].includes(status(error) ?? 0))
      throw new GalleryError(409, 'Otro proceso ya está recuperando la solicitud.');
    throw error;
  }
  if (!claimEtag) throw new GalleryError(409, 'No se pudo reclamar la solicitud.');
  let state: { state: string; providerId?: string; errorCode?: string };
  const contactDetails = contact(row),
    format = existingDeliveryFormat(row.deliveryFormat),
    client = format
      ? { ...contactDetails, deliveryFormat: format }
      : contactDetails;
  try {
    state = await send(
      message(event, client, photos, row.reference, row.created),
      operationId,
    );
  } catch (error) {
    state = classifyEmailError(error);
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
  } catch (error) {
    if ([409, 412].includes(status(error) ?? 0))
      return {
        reference: row.reference,
        operationId,
        state: state.state,
        recorded: false,
      };
    throw error;
  }
  return {
    reference: row.reference,
    operationId,
    state: state.state,
    recorded: true,
  };
}
