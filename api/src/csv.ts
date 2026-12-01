import type { RsvpRecord } from './contracts.js';

const FORMULA_PREFIX_PATTERN = /^[=+\-@]/;

function csvCell(value: string | number) {
  const text = String(value);
  const safeText = FORMULA_PREFIX_PATTERN.test(text.trimStart()) ? `'${text}` : text;
  return `"${safeText.replace(/"/g, '""')}"`;
}

export function rsvpsToCsv(records: readonly RsvpRecord[]) {
  const header = ['Nombre', 'Asistencia', 'Acompañantes', 'Mensaje', 'Fecha de respuesta'];
  const rows = records.map((record) => [
    record.guestName,
    record.attendance === 'yes' ? 'Sí' : 'No',
    record.companions,
    record.message,
    record.createdAt,
  ]);

  return `\ufeff${[header, ...rows]
    .map((row) => row.map(csvCell).join(';'))
    .join('\r\n')}\r\n`;
}
