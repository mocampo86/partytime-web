import { EmailClient } from '@azure/communication-email';
import { MissingSetting, type GalleryEvent, required } from './config.js';
import {
  deliveryFormatLabel,
  type contact,
  type DeliveryFormat,
} from './validation.js';
import { status, type Entry } from './storage.js';

export type Client = ReturnType<typeof contact> & {
  deliveryFormat?: DeliveryFormat;
};
export type MailPhoto = Pick<Entry, 'number' | 'path'>;
export class EmailSendError extends Error {
  constructor(
    readonly phase: 'configuration' | 'submit' | 'poll',
    readonly cause: unknown,
  ) {
    super(`Email ${phase} failed`);
  }
}
export function classifyEmailError(error: unknown) {
  const phase = error instanceof EmailSendError ? error.phase : undefined;
  const cause = error instanceof EmailSendError ? error.cause : error;
  const code = status(cause);
  const configuration =
    cause instanceof MissingSetting || phase === 'configuration';
  const definiteRejection =
    phase === 'submit' &&
    code !== undefined &&
    [400, 401, 403, 413, 429].includes(code);
  const failed = configuration || definiteRejection;
  return {
    state: failed ? ('failed' as const) : ('uncertain' as const),
    errorCode: configuration
      ? 'email_configuration'
      : definiteRejection
        ? `provider_${code}`
        : phase
          ? `${phase}_unconfirmed`
          : 'unconfirmed',
  };
}
export function message(
  event: GalleryEvent,
  client: Client,
  photos: MailPhoto[],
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
        `Datos del cliente\nNombre: ${client.first}\nApellido: ${client.last}\nCorreo: ${client.email}\nCelular: ${client.phone}\nFormato de entrega: ${deliveryFormatLabel(client.deliveryFormat)}`,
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
  let client: EmailClient;
  try {
    client = new EmailClient(required('GALLERY_EMAIL_CONNECTION_STRING'), {
      retryOptions: { maxRetries: 0 },
    });
  } catch (error) {
    throw new EmailSendError('configuration', error);
  }
  const signal = AbortSignal.timeout(8000);
  let poller: Awaited<ReturnType<EmailClient['beginSend']>>;
  try {
    poller = await client.beginSend(
      { ...mail, senderAddress: required('GALLERY_EMAIL_SENDER') },
      { operationId, abortSignal: signal, updateIntervalInMs: 1000 },
    );
  } catch (error) {
    throw new EmailSendError('submit', error);
  }
  let result: Awaited<ReturnType<typeof poller.pollUntilDone>>;
  try {
    result = await poller.pollUntilDone({ abortSignal: signal });
  } catch (error) {
    throw new EmailSendError('poll', error);
  }
  return {
    state: result.status === 'Succeeded' ? 'accepted' : 'failed',
    providerId: result.id,
    errorCode: result.status === 'Succeeded' ? '' : result.status,
  };
}
