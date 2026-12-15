import type { HttpRequest, InvocationContext } from '@azure/functions';
import { authorizeInvitationAdmin } from '../auth.js';
import { errorResponse, jsonResponse } from '../http.js';
import { isState } from './list.js';
import { assertDynamicId, InvitationError, type EditableInvitation } from './model.js';
import { StoredInvitations, type InvitationRepository } from './repository.js';
import { TableInvitationStorage } from './table.js';

export const adminRoutes = {
  list: ['GET', ''], create: ['POST', ''], detail: ['GET', '/{id}'], save: ['PUT', '/{id}'],
  publish: ['POST', '/{id}/publish'], archive: ['POST', '/{id}/archive'], preview: ['GET', '/{id}/preview'],
} as const;
type Operation = keyof typeof adminRoutes;
let cached: InvitationRepository | undefined;
function repository() {
  const connection = process.env.AZURE_TABLES_CONNECTION_STRING;
  if (!connection) throw new Error('Storage unavailable');
  return cached ??= new StoredInvitations(TableInvitationStorage.fromConnectionString(connection,
    process.env.INVITATIONS_TABLE_NAME?.trim() || 'Invitations'), process.env.RSVP_INGRESS === 'managed-swa');
}

const failures = {
  invalid: [400, 'invalid_request', 'Solicitud de invitación no válida.'],
  denied: [403, 'forbidden', 'Permiso insuficiente.'],
  'not-found': [404, 'not_found', 'Invitación no encontrada.'],
  conflict: [409, 'slug_conflict', 'El slug o UUID ya está reservado.'],
  archived: [409, 'archived', 'La invitación está archivada.'],
  stale: [412, 'etag_mismatch', 'La versión cambió. Vuelva a consultar la invitación.'],
  size: [413, 'payload_too_large', 'La solicitud supera el límite.'],
  required: [428, 'if_match_required', 'Se requiere If-Match.'],
  unacknowledged: [503, 'write_unacknowledged', 'Resultado incierto. Consulte el estado antes de repetir.'],
  inconsistent: [503, 'storage_unavailable', 'El almacenamiento no está disponible.'],
  unavailable: [503, 'storage_unavailable', 'El almacenamiento no está disponible.'],
} as const;
class RequestFailure extends Error {
  constructor(readonly key: 'invalid' | 'size' | 'required') { super(key); }
}

const maxBytes = 96 * 1024;
const editableKeys = new Set<keyof EditableInvitation>(['schemaVersion', 'timeZone', 'slug', 'templateId',
  'event', 'features', 'additionalLocations', 'theme', 'gallery', 'music', 'rsvp', 'seo', 'content']);

async function requestContent(request: HttpRequest, expected: boolean) {
  const length = request.headers.get('content-length');
  if (length !== null && !/^\d+$/.test(length)) throw new RequestFailure('invalid');
  if (Number(length) > maxBytes) throw new RequestFailure('size');
  const chunks: Buffer[] = [];
  let bytes = 0;
  const reader = request.body?.getReader();
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes || (!expected && bytes)) {
          await reader.cancel();
          throw new RequestFailure(bytes > maxBytes ? 'size' : 'invalid');
        }
        chunks.push(Buffer.from(value));
      }
    } catch (e) { throw e instanceof RequestFailure ? e : new RequestFailure('invalid'); }
    finally { reader.releaseLock(); }
  }
  if (!expected) return;
  try {
    if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') throw new Error();
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        Object.keys(data).some(key => !editableKeys.has(key as keyof EditableInvitation))) throw new Error();
    return data as EditableInvitation;
  } catch { throw new RequestFailure('invalid'); }
}

export async function invitationAdmin(operation: Operation, request: HttpRequest,
  getRepository: () => InvitationRepository = repository, managed = process.env.RSVP_INGRESS === 'managed-swa',
  context?: InvocationContext) {
  const auth = authorizeInvitationAdmin(request, { managedSwaIngress: managed });
  if (!auth.ok) return errorResponse(auth.failure);
  try {
    const query = request.query;
    const lookup = operation === 'list' && query.has('slug');
    const allowed = operation !== 'list' ? [] : lookup ? ['slug'] : ['limit', 'state', 'continuationToken'];
    for (const key of query.keys()) {
      if (!allowed.includes(key) || query.getAll(key).length !== 1) throw new RequestFailure('invalid');
    }
    const content = await requestContent(request, operation === 'create' || operation === 'save');
    if (operation === 'list' && !lookup) {
      const rawLimit = query.get('limit') ?? '20';
      const state = query.get('state');
      if (!/^[1-9]\d?$/.test(rawLimit) || Number(rawLimit) > 50 || (state !== null && !isState(state))) {
        throw new RequestFailure('invalid');
      }
      return jsonResponse(200, await getRepository().list(request, { limit: Number(rawLimit),
        ...(state !== null && { state }), ...(query.has('continuationToken') && { continuationToken: query.get('continuationToken')! }) }));
    }
    const id = request.params.id ?? '';
    if (!lookup && operation !== 'create') assertDynamicId(id);
    let entry;
    switch (operation) {
      case 'list': entry = (await getRepository().inspectSlug(request, query.get('slug')!))?.entry; break;
      case 'detail':
      case 'preview': entry = await getRepository().inspect(request, id); break;
      case 'create': entry = await getRepository().create(request, content!); break;
      default: {
        const etag = request.headers.get('if-match');
        if (etag === null) throw new RequestFailure('required');
        const opaqueTag = etag.startsWith('W/') ? etag.slice(2) : etag;
        if (!/^"[!#-~]+"$/.test(opaqueTag) || opaqueTag === '"*"' || opaqueTag.includes(',')) {
          throw new RequestFailure('invalid');
        }
        entry = await getRepository().edit(request, id, etag, operation === 'save'
          ? { kind: 'save', content: content! } : { kind: operation });
      }
    }
    if (!entry) throw new InvitationError('not-found');
    const { record, etag } = entry;
    const body = operation === 'preview' ? { invitation: { ...record.draft, eventId: id, status: 'draft' } }
      : operation === 'list' || operation === 'detail' ? { record, etag } : { eventId: record.eventId, etag };
    return jsonResponse(operation === 'create' ? 201 : 200, body, { ETag: etag });
  } catch (e) {
    const key = e instanceof InvitationError ? e.reason : e instanceof RequestFailure ? e.key : 'unavailable';
    const [status, code, message] = failures[key];
    if (status >= 500) {
      context?.error(JSON.stringify({ event: 'invitation_admin_api_error', operation, key,
        errorType: e instanceof Error ? e.name : 'unknown' }));
    }
    return jsonResponse(status, { error: { code, message } });
  }
}
