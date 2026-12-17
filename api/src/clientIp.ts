import { isIP } from 'node:net';

function parseForwardedEntry(value: string) {
  const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(value);
  const ipv4 = /^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/.exec(value);
  const port = bracketed?.[2] ?? ipv4?.[2];
  if (port !== undefined && Number(port) > 65_535) return undefined;
  const candidate = bracketed?.[1] ?? ipv4?.[1] ?? value;
  return !candidate.includes('%') && isIP(candidate) ? candidate : undefined;
}

export function parseForwardedClientIp(value: string | null | undefined) {
  const parts = value?.split(',').map((part) => part.trim());
  if (!parts?.length || parts.length > 2 || parts.some((part) => !part))
    return undefined;
  const first = parseForwardedEntry(parts[0]!);
  if (!first || (parts.length === 2 && !parseForwardedEntry(parts[1]!)))
    return undefined;
  return first;
}
