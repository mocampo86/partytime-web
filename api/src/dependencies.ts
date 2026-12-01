import type { AuthorizedEvent, Logger } from './contracts.js';
import { authorizedEvents } from './eventCatalog.js';
import { AzureTableRsvpStore } from './tableStore.js';
import { loadRuntimeConfig, type RuntimeConfig } from './config.js';
import type { RsvpStore } from './store.js';

export type ApiDependencies = {
  config: RuntimeConfig;
  events: readonly AuthorizedEvent[];
  store: RsvpStore;
  now(): Date;
  createId(): string;
  logger?: Logger;
};

export function createRuntimeDependencies(env: NodeJS.ProcessEnv = process.env): ApiDependencies {
  const config = loadRuntimeConfig(env);
  return {
    config,
    events: authorizedEvents,
    store: new AzureTableRsvpStore(
      config.storageConnectionString,
      config.tableName,
      config.rateLimitTableName,
    ),
    now: () => new Date(),
    createId: () => crypto.randomUUID(),
  };
}
