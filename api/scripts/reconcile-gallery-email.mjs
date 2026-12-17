import {
  createCommunicationAuthPolicy,
  parseClientArguments,
} from '@azure/communication-common';
import {
  createDefaultHttpClient,
  createEmptyPipeline,
  createPipelineRequest,
} from '@azure/core-rest-pipeline';
import { table } from '../dist/gallery/storage.js';
import { required } from '../dist/gallery/config.js';

// Operator-only recovery. Never call the provider's send endpoint from this tool.
async function reconcile(eventId, key) {
  if (
    !/^[a-z0-9][a-z0-9-]{0,63}$/.test(eventId ?? '') ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(key ?? '')
  )
    throw Error('Invalid arguments');
  const db = table(),
    rowKey = `selection:${key}`;
  const row = await db.getEntity(eventId, rowKey);
  if (
    !row.ready ||
    !['uncertain', 'sending'].includes(row.mail) ||
    row.operationId !== row.reference
  )
    throw Error('Not an ambiguous operation');
  const { url, credential } = parseClientArguments(
    required('GALLERY_EMAIL_CONNECTION_STRING'),
  );
  const pipeline = createEmptyPipeline();
  pipeline.addPolicy(createCommunicationAuthPolicy(credential));
  const response = await pipeline.sendRequest(
    createDefaultHttpClient(),
    createPipelineRequest({
      url: new URL(
        `/emails/operations/${encodeURIComponent(row.operationId)}?api-version=2025-09-01`,
        url,
      ).href,
      method: 'GET',
      timeout: 10000,
    }),
  );
  if (response.status !== 200) throw Error('Unconfirmed operation');
  const result = JSON.parse(response.bodyAsText);
  if (result.id?.toLowerCase() !== row.operationId.toLowerCase())
    throw Error('Wrong operation');
  if (['Running', 'NotStarted'].includes(result.status)) {
    console.log('Operación pendiente.');
    return;
  }
  if (!['Succeeded', 'Failed', 'Canceled'].includes(result.status))
    throw Error('Unknown response');
  await db.updateEntity(
    {
      partitionKey: eventId,
      rowKey,
      mail: result.status === 'Succeeded' ? 'accepted' : 'failed',
      providerId: result.id,
      errorCode: result.status === 'Succeeded' ? '' : result.status,
    },
    'Merge',
    { etag: row.etag },
  );
  console.log('Estado reconciliado:', result.status);
}
try {
  await reconcile(...process.argv.slice(2));
} catch {
  console.error('No se pudo reconciliar; no se reenvió ningún correo.');
  process.exitCode = 1;
}
