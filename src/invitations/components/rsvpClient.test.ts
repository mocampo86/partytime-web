import { describe, expect, it, vi } from 'vitest';
import { submitInvitationRsvp } from './rsvpClient';

const payload = {
  guestName: 'Invitado Uno',
  attendance: 'yes' as const,
  companions: 1,
  message: 'Mensaje',
};

describe('submitInvitationRsvp', () => {
  it('envía eventId, clave de idempotencia y payload canónico a la API', async () => {
    const fetcher = vi.fn(async () => ({
      ok: true,
      status: 201,
      json: async () => ({}),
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

  it('devuelve código de error sin lanzar cuando la API responde error', async () => {
    const result = await submitInvitationRsvp({
      eventId: '11111111-1111-4111-8111-111111111111',
      idempotencyKey: '77777777-7777-4777-8777-777777777777',
      payload,
      fetcher: async () => ({
        ok: false,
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
