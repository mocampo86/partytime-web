export class GalleryError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly removed?: number[],
  ) {
    super(message);
  }
}
function text(value: unknown, max: number) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > max ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    throw new GalleryError(400, 'Revisá los campos obligatorios.');
  return value.trim();
}
export const deliveryFormatOptions = [
  { value: 'printed', label: 'Impresas' },
  { value: 'digital', label: 'Digitales' },
  { value: 'both', label: 'Impresas y digitales' },
] as const;
export type DeliveryFormat = (typeof deliveryFormatOptions)[number]['value'];
const deliveryFormats = new Set<string>(
  deliveryFormatOptions.map((option) => option.value),
);
export function parseDeliveryFormat(value: unknown): DeliveryFormat {
  if (typeof value !== 'string' || !deliveryFormats.has(value))
    throw new GalleryError(400, 'Elegí cómo querés recibir tus fotos.');
  return value as DeliveryFormat;
}
export function existingDeliveryFormat(value: unknown) {
  return typeof value === 'string' && deliveryFormats.has(value)
    ? (value as DeliveryFormat)
    : undefined;
}
export function deliveryFormatLabel(value: DeliveryFormat | undefined) {
  return (
    deliveryFormatOptions.find((option) => option.value === value)?.label ??
    'No especificado'
  );
}
export function contact(body: Record<string, unknown>) {
  const first = text(body.first, 100),
    last = text(body.last, 100),
    email = text(body.email, 254);
  let phone = text(body.phone, 40)
    .replace(/[\s().-]/g, '')
    .replace(/^00/, '+');
  if (/^09\d{7}$/.test(phone)) phone = '+598' + phone.slice(1);
  if (/^9\d{7}$/.test(phone)) phone = '+598' + phone;
  if (
    !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) ||
    !/^\+[1-9]\d{6,14}$/.test(phone)
  )
    throw new GalleryError(
      400,
      'Revisá tu correo y celular (Uruguay o con prefijo internacional).',
    );
  return { first, last, email, phone };
}
export function selectionContact(body: Record<string, unknown>) {
  return {
    ...contact(body),
    deliveryFormat: parseDeliveryFormat(body.deliveryFormat),
  };
}
export type SelectionContact = ReturnType<typeof selectionContact>;
export function numbers(value: unknown): number[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.some((n) => !Number.isSafeInteger(n) || n < 1)
  )
    throw new GalleryError(400, 'Seleccioná fotografías válidas.');
  return [...new Set<number>(value)].sort((a, b) => a - b);
}
