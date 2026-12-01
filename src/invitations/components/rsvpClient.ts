export type RsvpSubmissionPayload = {
  guestName: string;
  attendance: 'yes' | 'no';
  companions: number;
  message: string;
};

export type RsvpSubmissionResult =
  | { ok: true }
  | { ok: false; status: number; code?: string };

type FetchLike = (
  input: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
  },
) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>;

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

    if (response.ok) return { ok: true };
    const body = (await response.json().catch(() => undefined)) as
      | { error?: { code?: string } }
      | undefined;
    return { ok: false, status: response.status, code: body?.error?.code };
  } catch {
    return { ok: false, status: 0, code: 'network_error' };
  }
}
