import { EmailClient } from '@azure/communication-email';
import { HttpRequest } from '@azure/functions';
import { afterEach, expect, it, vi } from 'vitest';
import { catalog, MissingSetting } from '../src/gallery/config.js';
import {
  classifyEmailError,
  deliver,
  EmailSendError,
  message,
} from '../src/gallery/email.js';
import { handle, parseForwardedClientIp } from '../src/gallery/routes.js';
import { contact, numbers, selectionContact } from '../src/gallery/validation.js';
import { chunks } from '../src/gallery/selections.js';
import { parseBackupLine, serializeEntity } from '../src/gallery/backup.js';

const event = {
  id: 'fiesta',
  name: 'Fiesta',
  active: true,
  prefix: '',
  containerUrl: 'https://example.blob.core.windows.net/photos',
  watermarkOpacity: 0.45,
  codeEnv: 'GALLERY_CODE_TEST',
};
const customer = {
  first: 'Sofía',
  last: 'Díaz',
  email: 'test@example.test',
  phone: '+59899123456',
};
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
it('rejects inactive, forged, missing and cross-origin access without touching storage', async () => {
  vi.stubEnv(
    'GALLERY_EVENTS_JSON',
    JSON.stringify([event, { ...event, id: 'off', active: false }]),
  );
  vi.stubEnv('GALLERY_ORIGIN', 'https://example.test');
  const req = (id: string, method = 'GET', origin = 'https://example.test') =>
    new HttpRequest({
      method,
      url: 'https://example.test/api/galleries/' + id,
      params: { eventId: id },
      headers: { origin, cookie: 'pt_gallery=1.invalid' },
    });
  expect((await handle('photos', req('off'))).status).toBe(404);
  expect((await handle('info', req('no'))).status).toBe(404);
  expect((await handle('photos', req('fiesta'))).status).toBe(401);
  expect(
    (await handle('selections', req('fiesta', 'POST', 'https://other.test')))
      .status,
  ).toBe(403);
  for (const invalid of [
    { ...event, containerUrl: event.containerUrl + '?sig=secret' },
    { ...event, date: '2026-02-29' },
    { ...event, watermarkOpacity: 0.1 },
    { ...event, watermarkOpacity: 0.86 },
  ]) {
    vi.stubEnv('GALLERY_EVENTS_JSON', JSON.stringify([invalid]));
    expect(() => catalog()).toThrow();
  }
  vi.stubEnv(
    'GALLERY_EVENTS_JSON',
    JSON.stringify([{ ...event, watermarkOpacity: 0 }]),
  );
  expect(catalog().map((e) => e.watermarkOpacity)).toEqual([0]);
  vi.stubEnv('GALLERY_EVENTS_JSON', '{}');
  expect(() => catalog()).toThrow();
});
it('validates contacts, delivery formats and Table string limits for long Unicode paths', () => {
  expect(contact({ ...customer, phone: '099 123 456' })).toEqual(customer);
  expect(contact({ ...customer, phone: '00 34 600 123 456' }).phone).toBe(
    '+34600123456',
  );
  expect(() => contact({ ...customer, email: 'x\r\nbad' })).toThrow();
  expect(() => contact({ ...customer, phone: '12' })).toThrow();
  for (const deliveryFormat of ['printed', 'digital', 'both'] as const)
    expect(selectionContact({ ...customer, deliveryFormat })).toEqual({
      ...customer,
      deliveryFormat,
    });
  expect(() => selectionContact(customer)).toThrow(
    'Elegí cómo querés recibir tus fotos.',
  );
  expect(() =>
    selectionContact({ ...customer, deliveryFormat: 'print' }),
  ).toThrow('Elegí cómo querés recibir tus fotos.');
  expect(numbers([15, 2, 2])).toEqual([2, 15]);
  const photos = Array.from({ length: 1250 }, (_, i) => ({
    number: i + 1,
    path: `${'á'.repeat(900)}${i}.jpg`,
    width: 0,
    height: 0,
    blob: '',
  }));
  const data = chunks(photos);
  expect(data.length).toBeGreaterThan(1);
  expect(data.every((s) => Buffer.byteLength(s, 'utf16le') < 65536)).toBe(true);
  expect(data.flatMap((s) => JSON.parse(s)).at(-1)).toEqual([
    1250,
    photos.at(-1)!.path,
  ]);
});
it('round-trips backup rows without system properties or prototype pollution keys', () => {
  const line = serializeEntity({
    partitionKey: 'evento',
    rowKey: 'number:1',
    etag: 'system-etag',
    timestamp: 'system-time',
    number: 1,
    path: 'album/foto.jpg',
  });
  expect(parseBackupLine(line)).toEqual({
    partitionKey: 'evento',
    rowKey: 'number:1',
    number: 1,
    path: 'album/foto.jpg',
  });
  expect(parseBackupLine(line)).not.toHaveProperty('etag');
  const parsed = parseBackupLine(
    JSON.stringify({
      partitionKey: 'p',
      rowKey: 'r',
      properties: {
        __proto__: { polluted: true },
        constructor: { polluted: true },
        safe: true,
      },
    }),
  );
  expect(parsed.safe).toBe(true);
  expect(Object.hasOwn(parsed, '__proto__')).toBe(false);
  expect(Object.hasOwn(parsed, 'constructor')).toBe(false);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});
it('parses only an unambiguous SWA client address, including Azure port suffixes', () => {
  expect(parseForwardedClientIp('203.0.113.10:63381, 20.205.82.199:46830')).toBe(
    '203.0.113.10',
  );
  expect(parseForwardedClientIp('203.0.113.10')).toBe('203.0.113.10');
  expect(parseForwardedClientIp('[2001:db8::10]:443, 20.205.82.199:46830')).toBe(
    '2001:db8::10',
  );
  expect(parseForwardedClientIp('198.51.100.1, 203.0.113.10, 20.205.82.199')).toBeUndefined();
  expect(parseForwardedClientIp('203.0.113.10,, 20.205.82.199')).toBeUndefined();
  expect(parseForwardedClientIp('203.0.113.10:99999')).toBeUndefined();
  expect(parseForwardedClientIp('not-an-ip, 20.205.82.199')).toBeUndefined();
  expect(parseForwardedClientIp('203.0.113.10, not-an-ip')).toBeUndefined();
});
it('sends a plain-text ACS message with operation ID, Reply-To, ordered filenames and Uruguay time', async () => {
  vi.stubEnv('GALLERY_EMAIL_SENDER', 'sender@example.test');
  vi.stubEnv(
    'GALLERY_EMAIL_CONNECTION_STRING',
    'endpoint=https://example.communication.azure.com/;accesskey=dGVzdA==',
  );
  const stub = vi.spyOn(EmailClient.prototype, 'beginSend').mockResolvedValue({
    pollUntilDone: async () => ({ status: 'Succeeded', id: 'provider-id' }),
  } as unknown as Awaited<ReturnType<EmailClient['beginSend']>>);
  const msg = message(
    event,
    { ...customer, deliveryFormat: 'both' },
    [2, 7].map((number) => ({
      number,
      path: `folder/${number}.jpg`,
      width: 0,
      height: 0,
      blob: '',
    })),
    'ref',
    '2026-08-14T04:00:00Z',
  );
  expect(msg.content.subject).toBe('Nueva selección de fotografías | Fiesta');
  expect(msg.content.plainText).toMatch(/- #0002\n- #0007/);
  expect(msg.content.plainText).toContain('1:00:00');
  expect(msg.content.plainText).toContain('- #0007: "folder/7.jpg"');
  expect(msg.content.plainText).toContain(
    'Formato de entrega: Impresas y digitales',
  );
  expect(
    message(event, customer, [], 'ref', '2026-08-14T04:00:00Z').content
      .plainText,
  ).toContain('Formato de entrega: No especificado');
  expect(await deliver(msg, 'operation')).toEqual({
    state: 'accepted',
    providerId: 'provider-id',
    errorCode: '',
  });
  expect(stub).toHaveBeenCalledWith(
    expect.objectContaining({
      replyTo: [{ address: customer.email }],
      recipients: { to: [{ address: 'manuocampo1986@gmail.com' }] },
    }),
    expect.objectContaining({ operationId: 'operation' }),
  );
});
it('distinguishes confirmed ACS submission failures from uncertain polling failures', async () => {
  vi.stubEnv('GALLERY_EMAIL_SENDER', 'sender@example.test');
  vi.stubEnv(
    'GALLERY_EMAIL_CONNECTION_STRING',
    'endpoint=https://example.communication.azure.com/;accesskey=dGVzdA==',
  );
  expect(classifyEmailError(new EmailSendError('submit', { statusCode: 429 }))).toEqual({
    state: 'failed',
    errorCode: 'provider_429',
  });
  expect(classifyEmailError(new EmailSendError('poll', { statusCode: 429 }))).toEqual({
    state: 'uncertain',
    errorCode: 'poll_unconfirmed',
  });
  expect(
    classifyEmailError(new EmailSendError('configuration', new MissingSetting('missing'))),
  ).toEqual({ state: 'failed', errorCode: 'email_configuration' });
  vi.spyOn(EmailClient.prototype, 'beginSend').mockResolvedValue({
    pollUntilDone: async () => {
      throw { statusCode: 503 };
    },
  } as unknown as Awaited<ReturnType<EmailClient['beginSend']>>);
  const error = await deliver(
    message(event, customer, [], 'ref', '2026-08-14T04:00:00Z'),
    'operation',
  ).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(EmailSendError);
  expect(classifyEmailError(error)).toEqual({
    state: 'uncertain',
    errorCode: 'poll_unconfirmed',
  });
});
