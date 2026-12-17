import type { FormEvent } from 'react';

const fields = [
  ['first', 'Nombre', 'given-name', 'text', 100],
  ['last', 'Apellido', 'family-name', 'text', 100],
  ['email', 'Correo electrónico', 'email', 'email', 254],
  ['phone', 'Celular', 'tel', 'tel', 40],
] as const;

export function ConfirmationForm({
  count,
  busy,
  error,
  submit,
}: {
  count: number;
  busy: boolean;
  error: string;
  submit: (e: FormEvent<HTMLFormElement>) => void;
}) {
  return (
    <>
      <p>{count} fotografías seleccionadas</p>
      <form onSubmit={submit}>
        {fields.map(([name, title, auto, type, max]) => (
          <label key={name}>
            {title}
            <input
              name={name}
              autoComplete={auto}
              type={type}
              required
              maxLength={max}
              readOnly={busy}
              placeholder={
                name === 'phone' ? '09X XXX XXX o +código de país' : undefined
              }
            />
          </label>
        ))}
        <p>
          Utilizaremos estos datos únicamente para gestionar tu selección de
          fotografías y contactarte en relación con ella.
        </p>
        {error && (
          <p className="eg-error" role="alert">
            {error}
          </p>
        )}
        <button className="eg-primary" disabled={busy}>
          {busy ? 'Enviando…' : 'Confirmar y enviar'}
        </button>
      </form>
    </>
  );
}
