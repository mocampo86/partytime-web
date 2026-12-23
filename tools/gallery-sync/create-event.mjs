import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { catalog, required } from '../../api/dist/gallery/config.js';
import { lookup, previews, publication, table } from '../../api/dist/gallery/storage.js';
import { publish } from './publish.mjs';

const requireApi = createRequire(new URL('../../api/package.json', import.meta.url));
const { BlobServiceClient } = requireApi('@azure/storage-blob');

function command(bin, args, input) {
  const result = spawnSync(bin, args, { input, encoding: 'utf8' });
  // The CLI may include app settings or credentials in diagnostics.
  if (result.status !== 0) throw new Error(`Falló ${bin}; revisá la configuración y los permisos.`);
  return result.stdout.trim();
}

export function newEvent(inputs, containerUrl) {
  const { event_id: id, name, prefix = '', date, opacity } = inputs;
  if (!/^(0|0\.\d+)$/.test(opacity) || (prefix && !prefix.endsWith('/')))
    throw new Error('Revisá la opacidad y el prefijo de las fotos.');
  const event = {
    id, name, containerUrl, prefix, ...(date && { date }),
    codeEnv: `GALLERY_CODE_${id.toUpperCase().replaceAll('-', '_')}`,
    active: true, watermarkOpacity: Number(opacity),
  };
  catalog(JSON.stringify([event]));
  return event;
}

function checkAvailable(events, event, allowResume) {
  const existing = events.find(e => e.id === event.id);
  if (existing && !(allowResume && isDeepStrictEqual(existing, event)))
    throw new Error('El ID ya existe; el alta no modifica eventos existentes.');
  if (events.some(e => e.id !== event.id && e.codeEnv === event.codeEnv))
    throw new Error('Otro evento usa la misma variable de acceso.');
  return Boolean(existing);
}

export async function register(event, ops) {
  const preflight = () => {
    const { events, hasCode } = ops.readSite();
    checkAvailable(events, event, false);
    if (!hasCode) throw new Error(`Falta configurar ${event.codeEnv} en SWA.`);
    return events;
  };
  preflight();
  const actions = ops.readActions();
  if (!checkAvailable(actions, event, true)) {
    if (await ops.hasHistory()) throw new Error('El ID tiene historial; usá un ID nuevo.');
    ops.writeActions([...actions, event]);
  }
  await ops.publish();
  // Re-read after the potentially long publication; never copy the Actions catalog to SWA.
  ops.writeSite([...preflight(), event]);
}

async function main() {
  const inputs = JSON.parse(required('EVENT_INPUTS'));
  if (!/^[a-z0-9](?:[a-z0-9-]{1,61})[a-z0-9]$/.test(inputs.container) || inputs.container.includes('--'))
    throw new Error('Nombre de contenedor inválido.');
  const source = BlobServiceClient.fromConnectionString(required('GALLERY_SOURCE_CONNECTION_STRING'))
    .getContainerClient(inputs.container);
  const event = newEvent(inputs, source.url);
  if (source.url === previews().url)
    throw new Error('Los originales y las previews requieren contenedores distintos.');
  if ((await source.getAccessPolicy()).blobPublicAccess)
    throw new Error('El contenedor de originales debe ser privado.');
  const site = ['--name', required('SWA_NAME'), '--resource-group', required('SWA_GROUP')];
  const variable = `repos/${required('GITHUB_REPOSITORY')}/actions/variables/GALLERY_EVENTS_JSON`;
  await register(event, {
    readSite() {
      const { raw, hasCode } = JSON.parse(command('az', ['staticwebapp', 'appsettings', 'list', ...site,
        '--query', `{raw:properties.GALLERY_EVENTS_JSON,hasCode: type(properties.${event.codeEnv}) == 'string' && properties.${event.codeEnv} != ''}`, '-o', 'json']));
      return { events: catalog(raw ?? 'null'), hasCode };
    },
    writeSite(events) {
      command('az', ['staticwebapp', 'appsettings', 'set', ...site, '--setting-names',
        `GALLERY_EVENTS_JSON=${JSON.stringify(events)}`, '-o', 'none']);
    },
    readActions: () => catalog(command('gh', ['api', variable, '--jq', '.value'])),
    writeActions: events => command('gh', ['api', '--method', 'PATCH', variable, '--input', '-'],
      JSON.stringify({ name: 'GALLERY_EVENTS_JSON', value: JSON.stringify(events) })),
    hasHistory: async () => Boolean(await lookup(table(), event.id, 'counter') || await publication(event.id)),
    async publish() {
      await publish(event);
      const pointer = await publication(event.id);
      if (!(pointer?.total > 0)) throw new Error('No hay fotos publicadas; revisá los originales.');
    },
  });
  console.log(`Evento disponible en /eventos/${event.id}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(error => {
    // Avoid printing raw SDK responses, signed URLs or user-supplied JSON.
    console.error(error.constructor === Error && !error.code ? error.message : 'Falló el alta. Revisá los datos, recursos y permisos.');
    process.exitCode = 1;
  });
