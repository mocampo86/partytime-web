import { catalog } from '../dist/gallery/config.js';
import { resendFailedSelection } from '../dist/gallery/mailRecovery.js';

const [eventId, key, confirmation] = process.argv.slice(2);
if (!eventId || !key || process.argv.length > 5) {
  console.error(
    'Uso: node api/scripts/resend-gallery-email.mjs <eventId> <clave-de-idempotencia> --confirm-resend',
  );
  process.exitCode = 2;
} else if (confirmation !== '--confirm-resend') {
  console.error('Reenvío manual no confirmado; no se envió ningún correo.');
  process.exitCode = 2;
} else {
  try {
    const event = catalog().find((item) => item.id === eventId);
    if (!event) throw Error('Unknown event');
    const result = await resendFailedSelection(event, key);
    console.log(
      `Estado del reenvío: ${result.state}; registro actualizado: ${result.recorded ? 'sí' : 'no'}.`,
    );
    if (!result.recorded) process.exitCode = 1;
  } catch {
    console.error('No se pudo reenviar; revise el estado antes de reintentar.');
    process.exitCode = 1;
  }
}
