import { EmailClient } from '@azure/communication-email';
import { type GalleryEvent, required } from './config.js';
import type { contact } from './validation.js';
import type { Entry } from './storage.js';

export type Client = ReturnType<typeof contact>;
export function message(
  event: GalleryEvent,
  client: Client,
  photos: Entry[],
  ref: string,
  created: string,
) {
  const label = (n: number) => `#${String(n).padStart(4, '0')}`;
  return {
    recipients: { to: [{ address: 'manuocampo1986@gmail.com' }] },
    replyTo: [{ address: client.email }],
    content: {
      subject: `Nueva selección de fotografías | ${event.name}`,
      plainText: [
        `Evento\nNombre: ${event.name}\nIdentificador: ${event.id}\nReferencia: ${ref}`,
        `Datos del cliente\nNombre: ${client.first}\nApellido: ${client.last}\nCorreo: ${client.email}\nCelular: ${client.phone}`,
        `Fotografías seleccionadas\n${photos.map((p) => `- ${label(p.number)}`).join('\n')}`,
        `Total de fotografías: ${photos.length}`,
        `Fecha y hora de envío: ${new Intl.DateTimeFormat('es-UY', { timeZone: 'America/Montevideo', dateStyle: 'short', timeStyle: 'medium' }).format(new Date(created))} (Uruguay)`,
        `Archivos originales\n${photos.map((p) => `- ${label(p.number)}: ${JSON.stringify(p.path)}`).join('\n')}`,
      ].join('\n\n'),
    },
  };
}
export async function deliver(
  mail: ReturnType<typeof message>,
  operationId: string,
) {
  const client = new EmailClient(required('GALLERY_EMAIL_CONNECTION_STRING'), {
    retryOptions: { maxRetries: 0 },
  });
  const signal = AbortSignal.timeout(8000);
  const poller = await client.beginSend(
    { ...mail, senderAddress: required('GALLERY_EMAIL_SENDER') },
    { operationId, abortSignal: signal, updateIntervalInMs: 1000 },
  );
  const result = await poller.pollUntilDone({ abortSignal: signal });
  return {
    state: result.status === 'Succeeded' ? 'accepted' : 'failed',
    providerId: result.id,
  };
}
