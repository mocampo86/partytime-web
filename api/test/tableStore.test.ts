import { TableClient } from '@azure/data-tables';
import { afterEach, expect, it, vi } from 'vitest';
import { AzureTableRsvpStore } from '../src/tableStore.js';

afterEach(() => { vi.restoreAllMocks(); });

it('distingue una entidad inexistente de una tabla ausente sin crear infraestructura', async () => {
  const store = new AzureTableRsvpStore('UseDevelopmentStorage=true');
  const create = vi.spyOn(TableClient.prototype, 'createTable').mockResolvedValue(undefined);
  const remove = vi.spyOn(TableClient.prototype, 'deleteEntity');
  const missing = (code: string) => ({
    statusCode: 404, response: { parsedBody: { odataError: { code } } },
  });
  remove.mockRejectedValueOnce(missing('ResourceNotFound'));
  expect(await store.deleteRsvp('evento', 'respuesta')).toBe(false);
  const tableMissing = missing('TableNotFound');
  remove.mockRejectedValueOnce(tableMissing);
  await expect(store.deleteRsvp('evento', 'respuesta')).rejects.toBe(tableMissing);
  expect(create).not.toHaveBeenCalled();
});
