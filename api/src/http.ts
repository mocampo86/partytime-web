import type { ApiFailure } from './contracts.js';

const securityHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
} as const;

export function jsonResponse(status: number, jsonBody: unknown, headers: Record<string, string> = {}) {
  return {
    status,
    jsonBody,
    headers: {
      ...securityHeaders,
      ...headers,
    },
  };
}

export function textResponse(
  status: number,
  body: string,
  contentType: string,
  headers: Record<string, string> = {},
) {
  return {
    status,
    body,
    headers: {
      ...securityHeaders,
      'Content-Type': contentType,
      ...headers,
    },
  };
}

export function errorResponse(failure: ApiFailure) {
  return jsonResponse(
    failure.status,
    {
      error: {
        code: failure.code,
        message: failure.message,
      },
    },
    failure.headers ?? {},
  );
}

export function isApiFailure(value: unknown): value is ApiFailure {
  return (
    typeof value === 'object' &&
    value !== null &&
    'status' in value &&
    'code' in value &&
    'message' in value
  );
}
