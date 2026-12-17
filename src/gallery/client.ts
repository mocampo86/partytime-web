export type Photo = {
  number: number;
  url: string;
  width: number;
  height: number;
};
export type Page = { total: number; items: Photo[]; preparing?: boolean };
export type Info = { name: string; date?: string; authenticated: boolean };
export type Receipt = { reference: string; count: number; stored: true };
export const label = (n: number) => `#${String(n).padStart(4, '0')}`;
export const pageSize = 48;
export class Failure extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly removed: number[] = [],
  ) {
    super(message);
  }
}
export async function request<T>(
  id: string,
  suffix: string,
  data?: unknown,
  key?: string,
): Promise<T> {
  const res = await fetch(`/api/galleries/${encodeURIComponent(id)}${suffix}`, {
    cache: 'no-store',
    credentials: 'same-origin',
    method: data === undefined ? 'GET' : 'POST',
    ...(data !== undefined && {
      headers: {
        'Content-Type': 'application/json',
        ...(key && { 'Idempotency-Key': key }),
      },
      body: JSON.stringify(data),
    }),
  });
  const value = await res.json().catch(() => null);
  if (!res.ok || !value)
    throw new Failure(
      res.status,
      value?.message || 'No pudimos conectar con la galería.',
      value?.removed,
    );
  return value;
}
export const storageKey = (id: string) => `partytime.gallery.${id}`;
export function saved(id: string): number[] {
  try {
    const list: unknown = JSON.parse(
      localStorage.getItem(storageKey(id)) || '[]',
    );
    return Array.isArray(list)
      ? [
          ...new Set<number>(
            list.filter((n) => Number.isSafeInteger(n) && n > 0),
          ),
        ].sort((a, b) => a - b)
      : [];
  } catch {
    return [];
  }
}
export async function attempt(id: string, payload: unknown) {
  const hash = Array.from(
    new Uint8Array(
      await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(JSON.stringify(payload)),
      ),
    ),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('');
  const slot = storageKey(id) + '.attempt';
  const previous = sessionStorage.getItem(slot)?.split(':');
  if (previous?.[0] === hash && previous[1]) return previous[1];
  const key = crypto.randomUUID();
  sessionStorage.setItem(slot, `${hash}:${key}`);
  return key;
}
