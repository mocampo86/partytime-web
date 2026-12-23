export interface GalleryEvent {
  id: string;
  name: string;
  date?: string;
  active: boolean;
  codeEnv: string;
  containerUrl: string;
  prefix: string;
  watermarkOpacity: number;
}

export class MissingSetting extends Error {}

function validDate(value: string) {
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

export function required(name: string) {
  const value = process.env[name];
  if (!value) throw new MissingSetting(`Missing ${name}`);
  return value;
}

export function catalog(raw = process.env.GALLERY_EVENTS_JSON || '[]'): GalleryEvent[] {
  const configured: unknown = JSON.parse(raw);
  if (!Array.isArray(configured))
    throw new Error('Invalid gallery configuration');
  const events = configured as GalleryEvent[];
  const ids = new Set<string>();
  for (const e of events) {
    const url = new URL(e.containerUrl);
    const local = ['localhost', '127.0.0.1'].includes(url.hostname);
    if (
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(e.id) ||
      ids.has(e.id) ||
      !e.name?.trim() ||
      e.name.length > 200 ||
      /[\x00-\x1f]/.test(e.name) ||
      typeof e.active !== 'boolean' ||
      !/^GALLERY_CODE_[A-Z0-9_]+$/.test(e.codeEnv) ||
      !(url.protocol === 'https:' || (local && url.protocol === 'http:')) ||
      url.search ||
      url.hash ||
      url.username ||
      url.password ||
      !new RegExp(local ? '^/[^/]+/[^/]+/?$' : '^/[^/]+/?$').test(
        url.pathname,
      ) ||
      typeof e.prefix !== 'string' ||
      e.prefix.startsWith('/') ||
      e.prefix.includes('..') ||
      (e.date !== undefined &&
        (!/^\d{4}-\d\d-\d\d$/.test(e.date) || !validDate(e.date))) ||
      !Number.isFinite(e.watermarkOpacity) ||
      (e.watermarkOpacity !== 0 &&
        (e.watermarkOpacity < 0.15 || e.watermarkOpacity > 0.85))
    )
      throw new Error('Invalid gallery configuration');
    ids.add(e.id);
  }
  return events;
}
