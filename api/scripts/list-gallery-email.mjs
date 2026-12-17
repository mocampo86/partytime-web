import { listMailAttention } from '../dist/gallery/mailRecovery.js';

const [eventId] = process.argv.slice(2);
if (!eventId || process.argv.length !== 3) {
  console.error('Uso: node api/scripts/list-gallery-email.mjs <eventId>');
  process.exitCode = 2;
} else {
  try {
    for (const row of await listMailAttention(eventId)) console.log(JSON.stringify(row));
  } catch {
    console.error('No se pudo consultar el estado de correos de galería.');
    process.exitCode = 1;
  }
}
