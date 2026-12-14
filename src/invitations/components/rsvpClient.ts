export type RsvpSubmissionPayload = {
  guestName: string;
  attendance: 'yes' | 'no';
  companions: number;
  message: string;
};

export type RsvpSubmissionResult =
  | { ok: true }
  | { ok: false; status: number; code?: string };

export function prepareAttempt(
  eventId: string,
  input: RsvpSubmissionPayload,
  previous: { signature: string; key: string } | null,
  createKey: () => string,
) {
  const payload = {
    ...input,
    guestName: input.guestName.trim().replace(/\s+/g, ' '),
    message: input.message.replace(/\r\n?/g, '\n').trim(),
  };
  const signature = JSON.stringify([eventId, payload]);
  return { payload, signature, key: previous?.signature === signature ? previous.key : createKey() };
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isReceipt(value: unknown) {
  if (!value || typeof value !== 'object') return false;
  const receipt = value as Record<string, unknown>;
  if (typeof receipt.createdAt !== 'string') return false;
  const created = new Date(receipt.createdAt);
  return receipt.status === 'submitted' && typeof receipt.responseId === 'string' &&
    uuid.test(receipt.responseId) && Number.isFinite(created.valueOf()) &&
    created.toISOString() === receipt.createdAt;
}

type FetchLike = (
  input: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
  },
) => Promise<Pick<Response, 'ok' | 'status' | 'json' | 'headers'>>;

export async function submitInvitationRsvp({
  eventId,
  idempotencyKey,
  payload,
  fetcher = fetch,
}: {
  eventId: string;
  idempotencyKey: string;
  payload: RsvpSubmissionPayload;
  fetcher?: FetchLike;
}): Promise<RsvpSubmissionResult> {
  try {
    const response = await fetcher(`/api/invitations/${encodeURIComponent(eventId)}/rsvp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(payload),
    });

    if (response.ok) {
      const valid = [200, 201].includes(response.status) &&
        response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json' &&
        isReceipt(await response.json().catch(() => null));
      return valid ? { ok: true } : { ok: false, status: response.status, code: 'invalid_receipt' };
    }
    const body = (await response.json().catch(() => undefined)) as
      | { error?: { code?: string } }
      | undefined;
    return { ok: false, status: response.status, code: body?.error?.code };
  } catch {
    return { ok: false, status: 0, code: 'network_error' };
  }
}
