import { describe, expect, it, vi } from 'vitest';
import { prepareAttempt, submitInvitationRsvp } from './rsvpClient';

const payload = {
  guestName: 'Invitado Uno',
  attendance: 'yes' as const,
  companions: 1,
  message: 'Mensaje',
};

const receipt = { responseId: '11111111-1111-4111-8111-111111111111', status: 'submitted', createdAt: '2027-01-01T00:00:00.000Z' };
const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' });

describe('submitInvitationRsvp', () => {
  it.each([201, 200])('acepta el recibo de creación o reintento (%s)', async (status) => {
    const fetcher = vi.fn(async () => ({
      ok: true,
      status,
      headers,
      json: async () => receipt,
    }));

    const result = await submitInvitationRsvp({
      eventId: '11111111-1111-4111-8111-111111111111',
      idempotencyKey: '77777777-7777-4777-8777-777777777777',
      payload,
      fetcher,
    });

    expect(result).toEqual({ ok: true });
    expect(fetcher).toHaveBeenCalledWith(
      '/api/invitations/11111111-1111-4111-8111-111111111111/rsvp',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': '77777777-7777-4777-8777-777777777777',
        },
        body: JSON.stringify(payload),
      },
    );
  });

  it.each([
    new Response('<html/>', { headers: { 'content-type': 'text/html' } }),
    new Response(null, { status: 204 }), new Response('{', { headers }),
    Response.json({}), Response.json({ ...receipt, createdAt: 'ayer' }),
    Response.json({ ...receipt, responseId: 'sin-id' }), Response.json({ ...receipt, status: 'error' }),
  ])('no presenta un éxito sin recibo válido', async (response) => {
    expect(await submitInvitationRsvp({ eventId: 'evento', idempotencyKey: 'key', payload,
      fetcher: async () => response })).toMatchObject({ ok: false, code: 'invalid_receipt' });
  });

  it('reutiliza la clave solo para el mismo evento y datos efectivos', () => {
    const key = () => crypto.randomUUID();
    const first = prepareAttempt('a', payload, null, key);
    expect(prepareAttempt('a', { ...payload, guestName: ` ${payload.guestName} ` }, first, key).key).toBe(first.key);
    expect(prepareAttempt('a', { ...payload, companions: 2 }, first, key).key).not.toBe(first.key);
    expect(prepareAttempt('b', payload, first, key).key).not.toBe(first.key);
  });

  it('devuelve código de error sin lanzar cuando la API responde error', async () => {
    const result = await submitInvitationRsvp({
      eventId: '11111111-1111-4111-8111-111111111111',
      idempotencyKey: '77777777-7777-4777-8777-777777777777',
      payload,
      fetcher: async () => ({
        ok: false,
        headers,
        status: 409,
        json: async () => ({ error: { code: 'rsvp_disabled' } }),
      }),
    });

    expect(result).toEqual({ ok: false, status: 409, code: 'rsvp_disabled' });
  });

  it('mapea fallos de red a un resultado reintentable', async () => {
    const result = await submitInvitationRsvp({
      eventId: '11111111-1111-4111-8111-111111111111',
      idempotencyKey: '77777777-7777-4777-8777-777777777777',
      payload,
      fetcher: async () => {
        throw new TypeError('fetch failed');
      },
    });

    expect(result).toEqual({ ok: false, status: 0, code: 'network_error' });
  });
});
