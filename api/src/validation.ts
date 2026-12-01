import {
  RSVP_LIMITS,
  UUID_PATTERN,
  type ApiFailure,
  type RsvpRequestBody,
} from './contracts.js';

const RSVP_BODY_FIELDS = new Set(['guestName', 'attendance', 'companions', 'message']);
const CONTROL_CHARACTERS_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function failure(
  status: number,
  code: ApiFailure['code'],
  message: string,
  headers?: Record<string, string>,
): ApiFailure {
  return { status, code, message, ...(headers ? { headers } : {}) };
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

export function normalizeGuestName(value: string) {
  return value.trim().replace(/\s+/g, ' ');
}

export function normalizeMessage(value: string) {
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

export function validateIdempotencyKey(value: string | null): string | ApiFailure {
  if (!value) {
    return failure(400, 'missing_idempotency_key', 'Se requiere una clave de idempotencia.');
  }
  if (!isUuid(value)) {
    return failure(400, 'invalid_idempotency_key', 'La clave de idempotencia debe ser un UUID.');
  }
  return value.toLowerCase();
}

export function validateContentType(value: string | null): ApiFailure | undefined {
  const contentType = value?.split(';', 1)[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') {
    return failure(
      400,
      'invalid_content_type',
      'El cuerpo de la solicitud debe ser application/json.',
    );
  }
  return undefined;
}

export function validateRequestSize(
  declaredLength: number | undefined,
  bodyText: string,
): ApiFailure | undefined {
  if (
    (declaredLength !== undefined && declaredLength > RSVP_LIMITS.maxRequestBytes) ||
    Buffer.byteLength(bodyText, 'utf8') > RSVP_LIMITS.maxRequestBytes
  ) {
    return failure(413, 'payload_too_large', 'La solicitud supera el tamaño permitido.');
  }
  return undefined;
}

export function parseJsonBody(
  bodyText: string,
): Record<string, unknown> | ApiFailure {
  if (!bodyText.trim()) {
    return failure(400, 'invalid_json', 'El cuerpo de la solicitud no es JSON válido.');
  }

  try {
    const value = JSON.parse(bodyText) as unknown;
    if (!isRecord(value)) {
      return failure(400, 'invalid_request', 'El cuerpo debe ser un objeto JSON.');
    }
    return value;
  } catch {
    return failure(400, 'invalid_json', 'El cuerpo de la solicitud no es JSON válido.');
  }
}

export function validateRsvpBody(
  value: Record<string, unknown>,
  maxCompanions: number = RSVP_LIMITS.companionsMax,
): RsvpRequestBody | ApiFailure {
  const unknownField = Object.keys(value).find((field) => !RSVP_BODY_FIELDS.has(field));
  if (unknownField) {
    return failure(400, 'invalid_request', `Campo no permitido: ${unknownField}.`);
  }

  const guestNameValue = value.guestName;
  if (typeof guestNameValue !== 'string') {
    return failure(400, 'invalid_request', 'El nombre es obligatorio.');
  }
  const guestName = normalizeGuestName(guestNameValue);
  if (
    guestName.length < 2 ||
    guestName.length > RSVP_LIMITS.guestNameMaxLength ||
    CONTROL_CHARACTERS_PATTERN.test(guestName)
  ) {
    return failure(
      400,
      'invalid_request',
      `El nombre debe tener entre 2 y ${RSVP_LIMITS.guestNameMaxLength} caracteres.`,
    );
  }

  if (value.attendance !== 'yes' && value.attendance !== 'no') {
    return failure(400, 'invalid_request', 'La asistencia debe ser "yes" o "no".');
  }

  const companionsValue = value.companions ?? 0;
  if (
    typeof companionsValue !== 'number' ||
    !Number.isInteger(companionsValue) ||
    companionsValue < 0 ||
    companionsValue > maxCompanions
  ) {
    return failure(
      400,
      'invalid_request',
      `La cantidad de acompañantes debe ser un entero entre 0 y ${maxCompanions}.`,
    );
  }

  const messageValue = value.message ?? '';
  if (typeof messageValue !== 'string') {
    return failure(400, 'invalid_request', 'El mensaje debe ser texto.');
  }
  const message = normalizeMessage(messageValue);
  if (
    message.length > RSVP_LIMITS.messageMaxLength ||
    CONTROL_CHARACTERS_PATTERN.test(message)
  ) {
    return failure(
      400,
      'invalid_request',
      `El mensaje no puede superar ${RSVP_LIMITS.messageMaxLength} caracteres.`,
    );
  }

  return {
    guestName,
    attendance: value.attendance,
    companions: companionsValue,
    message,
  };
}
