import { catalog } from '../dist/gallery/config.js';
import { rateTable, table } from '../dist/gallery/storage.js';
import {
  purgeExpiredRateLimits,
  purgeExpiredSelections,
  retentionDays,
} from '../dist/gallery/retention.js';

const args = process.argv.slice(2);
const confirmDelete = args.includes('--confirm-delete');
const dayArgument = args.find((arg) => arg.startsWith('--days='));
const positional = args.filter(
  (arg) => arg !== '--confirm-delete' && !arg.startsWith('--days='),
);
if (positional.length > 1 || args.some((arg) => arg.startsWith('--') && arg !== '--confirm-delete' && !arg.startsWith('--days='))) {
  console.error(
    'Uso: node api/scripts/gallery-retention.mjs [eventId] [--days=395] [--confirm-delete]',
  );
  process.exitCode = 2;
} else {
  try {
    const days = retentionDays(
      dayArgument?.slice('--days='.length) ??
        process.env.GALLERY_SELECTION_RETENTION_DAYS,
    );
    const eventIds = positional.length
      ? positional
      : catalog().map((event) => event.id);
    if (!eventIds.length) throw Error('No events');
    const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000);
    const selections = await purgeExpiredSelections(
      table(),
      eventIds,
      cutoff,
      confirmDelete,
    );
    const rateLimits = await purgeExpiredRateLimits(
      rateTable(),
      eventIds,
      new Date(),
      confirmDelete,
    );
    console.log(
      JSON.stringify({
        modo: confirmDelete ? 'eliminacion-confirmada' : 'simulacion-sin-cambios',
        retencionDias: days,
        seleccionesCandidatas: selections.selectionCandidates,
        seleccionesEliminadas: selections.selectionsDeleted,
        detallesCandidatos: selections.detailCandidates,
        detallesEliminados: selections.detailsDeleted,
        limitesCandidatos: rateLimits.candidates,
        limitesEliminados: rateLimits.deleted,
        errores: selections.errors + rateLimits.errors,
      }),
    );
    if (selections.errors + rateLimits.errors) process.exitCode = 1;
  } catch {
    console.error('No se pudo ejecutar la revisión de retención.');
    process.exitCode = 1;
  }
}
