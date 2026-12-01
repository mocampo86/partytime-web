import { createHmac } from 'node:crypto';
import { parseAdminAccessMap, type AdminAccessMap } from './auth.js';
import { RSVP_LIMITS } from './contracts.js';

export type RuntimeConfig = {
  managedSwaIngress: boolean;
  trustForwardedIp: boolean;
  tableName: string;
  rateLimitTableName: string;
  retentionDays: number;
  rateLimitSecret: string;
  rateLimitWindowSeconds: number;
  rateLimitMaxRequests: number;
  adminAccessMap: AdminAccessMap;
  storageConnectionString: string;
};

export class ConfigurationError extends Error {}

function getRequiredEnv(env: NodeJS.ProcessEnv, key: string) {
  const value = env[key]?.trim();
  if (!value) {
    throw new ConfigurationError(`Falta la variable de entorno ${key}.`);
  }
  return value;
}

function getPositiveInteger(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  max: number,
) {
  const value = env[key];
  if (value === undefined || !value.trim()) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new ConfigurationError(`${key} debe ser un entero entre 1 y ${max}.`);
  }
  return parsed;
}

export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  return {
    managedSwaIngress: env.RSVP_INGRESS === 'managed-swa',
    trustForwardedIp: env.RSVP_INGRESS === 'managed-swa' && env.RSVP_TRUST_PROXY_IP === 'true',
    tableName: env.RSVP_TABLE_NAME?.trim() || 'Rsvps',
    rateLimitTableName: env.RSVP_RATE_LIMIT_TABLE_NAME?.trim() || 'RsvpRateLimits',
    retentionDays: getPositiveInteger(env, 'RSVP_RETENTION_DAYS', 395, 3_650),
    rateLimitSecret: getRequiredEnv(env, 'RSVP_RATE_LIMIT_SECRET'),
    rateLimitWindowSeconds: getPositiveInteger(
      env,
      'RSVP_RATE_LIMIT_WINDOW_SECONDS',
      RSVP_LIMITS.rateLimitWindowSeconds,
      3_600,
    ),
    rateLimitMaxRequests: getPositiveInteger(
      env,
      'RSVP_RATE_LIMIT_MAX_REQUESTS',
      RSVP_LIMITS.rateLimitMaxRequests,
      1_000,
    ),
    adminAccessMap: parseAdminAccessMap(env.RSVP_ADMIN_EVENT_ACCESS_JSON),
    storageConnectionString: getRequiredEnv(env, 'AZURE_TABLES_CONNECTION_STRING'),
  };
}

export function hmacSha256Hex(secret: string, value: string) {
  return createHmac('sha256', secret).update(value, 'utf8').digest('hex');
}
