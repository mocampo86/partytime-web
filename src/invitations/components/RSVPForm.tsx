import { useId, useRef, useState, type FormEvent } from 'react';
import type { InvitationRSVPConfig } from '../../types/invitation';
import { prepareAttempt, submitInvitationRsvp } from './rsvpClient';

type RSVPFormMode = 'demo' | 'live';

type RSVPFormProps = {
  config?: InvitationRSVPConfig;
  eventId?: string;
  mode?: RSVPFormMode;
};

type SubmitState =
  | { kind: 'idle' }
  | { kind: 'submitting' }
  | { kind: 'success' }
  | { kind: 'error'; message: string };

type RsvpFormValues = {
  guestName: string;
  attendance: '' | 'yes' | 'no';
  companions: string;
  message: string;
};

const initialValues: RsvpFormValues = {
  guestName: '',
  attendance: '',
  companions: '0',
  message: '',
};

function getSubmitErrorMessage(status: number, code?: string) {
  if (status === 400 || status === 413) {
    return 'Revisá los datos ingresados. Algunos valores no son válidos.';
  }
  if (status === 404 || code === 'rsvp_disabled') {
    return 'Las confirmaciones no están disponibles para esta invitación.';
  }
  if (status === 429) {
    return 'Hiciste varios intentos seguidos. Esperá un minuto y volvé a intentar.';
  }
  if (status === 409 || code === 'duplicate_submission' || code === 'idempotency_conflict') {
    return 'Esta confirmación ya fue procesada anteriormente.';
  }
  return 'No pudimos guardar la confirmación. Revisá tu conexión e intentá nuevamente.';
}

function createIdempotencyKey() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();

  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex
    .slice(6, 8)
    .join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

export function RSVPForm({ config, eventId, mode = 'demo' }: RSVPFormProps) {
  const titleId = useId();
  const isDemo = mode === 'demo';
  const fields = new Set(config?.fields ?? ['name', 'attendance', 'message']);
  const maxCompanions = config?.maxCompanions ?? 3;
  const [values, setValues] = useState<RsvpFormValues>(initialValues);
  const [submitState, setSubmitState] = useState<SubmitState>({ kind: 'idle' });
  const lastAttempt = useRef<{ signature: string; key: string } | null>(null);
  const isSubmitting = submitState.kind === 'submitting';
  const isComplete = submitState.kind === 'success';

  const updateValue = (field: keyof RsvpFormValues, value: string) => {
    setValues((current) => ({ ...current, [field]: value }));
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting || isComplete) return;

    if (isDemo) {
      setSubmitState({
        kind: 'error',
        message: 'Demostración: esta confirmación no se guardó ni se envió.',
      });
      return;
    }

    if (!eventId) {
      setSubmitState({
        kind: 'error',
        message: 'Esta invitación no está configurada para recibir confirmaciones.',
      });
      return;
    }

    const companions = Number(values.companions || '0');
    if (
      values.guestName.trim().length < 2 ||
      !values.attendance ||
      !Number.isInteger(companions) ||
      companions < 0 ||
      companions > maxCompanions
    ) {
      setSubmitState({
        kind: 'error',
        message: 'Completá nombre, asistencia y una cantidad válida de acompañantes.',
      });
      return;
    }

    const attempt = prepareAttempt(eventId, {
      guestName: values.guestName, attendance: values.attendance, companions, message: values.message,
    }, lastAttempt.current, createIdempotencyKey);
    lastAttempt.current = attempt;

    setSubmitState({ kind: 'submitting' });
    const result = await submitInvitationRsvp({
      eventId,
      idempotencyKey: attempt.key,
      payload: attempt.payload,
    });

    if (result.ok) {
      setSubmitState({ kind: 'success' });
      return;
    }

    setSubmitState({
      kind: 'error',
      message: getSubmitErrorMessage(result.status, result.code),
    });
  };

  return (
    <section className="invitation-card invitation-rsvp" aria-labelledby={titleId}>
      <p className="invitation-eyebrow">RSVP</p>
      <h2 id={titleId}>{config?.title ?? 'Confirmá tu asistencia'}</h2>
      <p>{config?.description ?? 'Esta sección muestra la experiencia prevista de confirmación.'}</p>
      {isDemo ? (
        <p className="invitation-notice" role="note">
          Servicio simulado: ninguna respuesta se guarda ni se envía en esta demostración.
        </p>
      ) : (
        <p className="invitation-notice" role="note">
          Usaremos estos datos únicamente para organizar la asistencia al evento.
        </p>
      )}
      <form className="invitation-form" onSubmit={handleSubmit} aria-busy={isSubmitting}>
        {fields.has('name') ? (
          <label>
            Nombre y apellido
            <input
              autoComplete="name"
              disabled={isSubmitting || isComplete}
              maxLength={120}
              name="name"
              onChange={(event) => updateValue('guestName', event.target.value)}
              required
              type="text"
              value={values.guestName}
            />
          </label>
        ) : null}
        {fields.has('attendance') ? (
          <label>
            Asistencia
            <select
              disabled={isSubmitting || isComplete}
              name="attendance"
              onChange={(event) =>
                updateValue('attendance', event.target.value as RsvpFormValues['attendance'])
              }
              required
              value={values.attendance}
            >
              <option value="">Seleccionar</option>
              <option value="yes">Sí, asistiré</option>
              <option value="no">No podré asistir</option>
            </select>
          </label>
        ) : null}
        {fields.has('companions') ? (
          <label>
            Acompañantes
            <input
              disabled={isSubmitting || isComplete}
              min="0"
              max={maxCompanions}
              name="companions"
              onChange={(event) => updateValue('companions', event.target.value)}
              type="number"
              value={values.companions}
            />
          </label>
        ) : null}
        {fields.has('message') ? (
          <label>
            Mensaje
            <textarea
              disabled={isSubmitting || isComplete}
              maxLength={1000}
              name="message"
              onChange={(event) => updateValue('message', event.target.value)}
              rows={4}
              value={values.message}
            />
          </label>
        ) : null}
        <button className="invitation-button" disabled={isSubmitting || isComplete} type="submit">
          {isDemo
            ? 'Probar demostración'
            : isSubmitting
              ? 'Enviando confirmación…'
              : isComplete
                ? 'Confirmación recibida'
                : 'Confirmar asistencia'}
        </button>
      </form>
      {submitState.kind === 'success' ? (
        <p className="invitation-form__status" role="status">
          Gracias. Tu confirmación quedó registrada correctamente.
        </p>
      ) : null}
      {submitState.kind === 'error' ? (
        <p className="invitation-form__status" role="alert">
          {submitState.message}
        </p>
      ) : null}
      {config?.deadline ? <p>Fecha sugerida de respuesta: {config.deadline}</p> : null}
    </section>
  );
}
