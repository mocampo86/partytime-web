import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { parseForwardedClientIp } from '../clientIp.js';
import { jsonResponse } from '../http.js';
import { AzureTableRsvpStore } from '../tableStore.js';
import { catalog, required, type GalleryEvent } from './config.js';
import {
  pageSize,
  previews,
  publicPhoto,
  publication,
  read,
  resolvePhotos,
  type Index,
  type Entry,
} from './storage.js';
import { submit } from './selections.js';
import { numbers, GalleryError, selectionContact } from './validation.js';

export { parseForwardedClientIp };

const endpoints = {
  info: ['GET', ''],
  session: ['POST', '/session'],
  photos: ['GET', '/photos'],
  resolve: ['POST', '/photos/resolve'],
  selections: ['POST', '/selections'],
} as const;
type Action = keyof typeof endpoints;
const galleryJson = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  jsonResponse(status, body, {
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    ...headers,
  });
const ttl = 4 * 3600;
function sign(value: string) {
  const secret = required('GALLERY_SESSION_SECRET');
  if (secret.length < 32) throw new Error('Invalid signing secret');
  return createHmac('sha256', secret).update(value).digest('base64url');
}
const equal = (a: string, b: string) =>
  timingSafeEqual(Buffer.from(sign(a)), Buffer.from(sign(b)));
const signature = (e: GalleryEvent, exp: number, nonce: string) =>
  sign(JSON.stringify(['session', e.id, exp, nonce, required(e.codeEnv)]));
function verifiedSession(req: HttpRequest, e: GalleryEvent) {
  const token = req.headers
    .get('cookie')
    ?.split(/;\s*/)
    .find((s) => s.startsWith('pt_gallery='))
    ?.slice(11);
  const [raw, nonce, mac, ...extra] = token?.split('.') ?? [];
  const exp = Number(raw);
  if (
    extra.length ||
    !token ||
    !nonce ||
    !mac ||
    !Number.isSafeInteger(exp) ||
    exp <= Date.now() ||
    !equal(signature(e, exp, nonce), mac)
  )
    return undefined;
  return { exp, token };
}
export function expiry(req: HttpRequest, e: GalleryEvent) {
  return verifiedSession(req, e)?.exp ?? 0;
}
async function body(req: HttpRequest, keys: string[], limit: number) {
  if (req.headers.get('content-type')?.split(';')[0] !== 'application/json')
    throw new GalleryError(415, 'Se requiere JSON.');
  if (Number(req.headers.get('content-length')) > limit)
    throw new GalleryError(413, 'Solicitud demasiado grande.');
  const reader = req.body?.getReader();
  if (!reader) throw new GalleryError(400, 'Faltan datos.');
  const buffers: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    bytes += part.value.length;
    if (bytes > limit) {
      await reader.cancel();
      throw new GalleryError(413, 'Solicitud demasiado grande.');
    }
    buffers.push(part.value);
  }
  try {
    const obj = JSON.parse(Buffer.concat(buffers).toString());
    if (
      !obj ||
      Array.isArray(obj) ||
      typeof obj !== 'object' ||
      Object.keys(obj).some((k) => !keys.includes(k))
    )
      throw new Error();
    return obj as Record<string, unknown>;
  } catch {
    throw new GalleryError(400, 'Solicitud inválida.');
  }
}
function trustedClientIp(req: HttpRequest) {
  return process.env.GALLERY_TRUST_SWA_IP === 'true' &&
    process.env.RSVP_INGRESS === 'managed-swa'
    ? parseForwardedClientIp(req.headers.get('x-forwarded-for'))
    : undefined;
}
async function rate(
  req: HttpRequest,
  event: GalleryEvent,
  action: Action,
  sessionToken?: string,
) {
  const store = new AzureTableRsvpStore(
    required('AZURE_TABLES_CONNECTION_STRING'),
    'Unused',
    process.env.GALLERY_RATE_TABLE_NAME || 'RsvpRateLimits',
  );
  const partition = `gallery:${event.id}`,
    now = new Date(),
    hit = (bucket: string, limit: number) =>
      store.hitRateLimit(partition, sign(`${action}:${bucket}`), 60, limit, now);
  if (action === 'info') return hit('event', 600);
  if (action === 'session') {
    const eventQuota = await hit('event', 120);
    if (!eventQuota.allowed) return eventQuota;
    const ip = trustedClientIp(req);
    return ip ? hit(`ip:${ip}`, 10) : { allowed: true };
  }
  if (!sessionToken) return { allowed: true };
  return hit(
    `session:${sessionToken}`,
    action === 'selections' ? 20 : 240,
  );
}
export async function handle(
  action: Action,
  req: HttpRequest,
): Promise<HttpResponseInit> {
  try {
    const event = catalog().find(
      (e) => e.id === req.params.eventId && e.active,
    );
    if (!event) throw new GalleryError(404, 'La galería no está disponible.');
    if (
      req.method === 'POST' &&
      req.headers.get('origin') !== required('GALLERY_ORIGIN')
    )
      throw new GalleryError(403, 'Origen no permitido.');
    const session = verifiedSession(req, event),
      exp = session?.exp ?? 0;
    if (action !== 'info' && action !== 'session' && !exp)
      throw new GalleryError(401, 'Ingresá el código para continuar.');
    const quota = await rate(req, event, action, session?.token);
    if (!quota.allowed)
      return galleryJson(
        429,
        { message: 'Demasiados intentos. Esperá un minuto.' },
        { 'Retry-After': String(quota.retryAfterSeconds ?? 60) },
      );
    if (action === 'info')
      return galleryJson(200, {
        name: event.name,
        date: event.date,
        authenticated: !!exp,
      });
    if (action === 'session') {
      const { code } = await body(req, ['code'], 1024);
      if (typeof code !== 'string' || !equal(code, required(event.codeEnv)))
        throw new GalleryError(401, 'El código no es correcto.');
      const until = Date.now() + ttl * 1000,
        nonce = randomUUID();
      return {
        ...galleryJson(200, { authenticated: true }),
        cookies: [
          {
            name: 'pt_gallery',
            value: `${until}.${nonce}.${signature(event, until, nonce)}`,
            path: `/api/galleries/${event.id}`,
            httpOnly: true,
            secure: true,
            sameSite: 'Strict',
            maxAge: ttl,
          },
        ],
      };
    }
    if (action === 'selections') {
      const key = req.headers.get('idempotency-key') ?? '';
      if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(key))
        throw new GalleryError(400, 'Referencia inválida.');
      const data = await body(
        req,
        ['numbers', 'first', 'last', 'email', 'phone', 'deliveryFormat'],
        2 * 1024 * 1024,
      );
      return galleryJson(
        200,
        await submit(event, key, selectionContact(data), numbers(data.numbers)),
      );
    }
    const pointer = await publication(event.id);
    if (!pointer)
      return galleryJson(200, { items: [], total: 0, preparing: true });
    const container = previews(),
      index = await read<Index>(container, pointer.key);
    let entries: Entry[];
    if (action === 'resolve') {
      const ids = numbers((await body(req, ['numbers'], 8192)).numbers);
      if (ids.length > pageSize)
        throw new GalleryError(400, 'Página demasiado grande.');
      entries = await resolvePhotos(container, index, ids);
    } else {
      const page = Number(req.query.get('page') ?? 0);
      if (!Number.isSafeInteger(page) || page < 0)
        throw new GalleryError(400, 'Página inválida.');
      entries = index.pages[page]
        ? await read<Entry[]>(container, index.pages[page]!.key)
        : [];
    }
    return galleryJson(200, {
      total: index.total,
      items: await Promise.all(
        entries.map((p) => publicPhoto(container, p, exp)),
      ),
    });
  } catch (e) {
    return e instanceof GalleryError
      ? galleryJson(e.status, { message: e.message, removed: e.removed })
      : galleryJson(503, {
          message: 'El servicio no está disponible temporalmente.',
        });
  }
}
export function registerGallery() {
  for (const action of Object.keys(endpoints) as Action[]) {
    const [method, path] = endpoints[action];
    app.http(`gallery_${action}`, {
      authLevel: 'anonymous',
      methods: [method],
      route: `galleries/{eventId}${path}`,
      handler: (req) => handle(action, req),
    });
  }
}
