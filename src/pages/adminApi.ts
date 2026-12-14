const messages = {
  unauthorized: 'Se requiere una sesión de Microsoft Entra.',
  forbidden: 'La API no autorizó esta operación.',
  platformAuth: 'Azure devolvió una página de acceso en lugar de la API. Iniciá sesión con Microsoft Entra o, si ya ingresaste, solicitá revisar el acceso en Azure.',
  html: 'Se recibió una página HTML en lugar de la respuesta de la API. Revisá el enrutamiento del sitio.',
  network: 'No se pudo conectar con la API administrativa. Revisá tu conexión.',
  unexpected: 'La API administrativa devolvió una respuesta inesperada.',
  service: 'La API administrativa no pudo completar la operación.',
} as const;

export type AdminFailure = keyof typeof messages;
export const adminMessages = messages;

class AdminApiError extends Error {
  constructor(readonly kind: AdminFailure) { super(messages[kind]); }
}

export function failureKind(error: unknown): AdminFailure {
  return error instanceof AdminApiError ? error.kind : 'unexpected';
}

async function request(path: string, expected: string, init?: RequestInit) {
  let response: Response;
  try {
    response = await fetch(`/api/rsvp-admin/${path}`, init);
  } catch {
    throw new AdminApiError('network');
  }
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (type === 'text/html' || type === 'application/xhtml+xml') {
    throw new AdminApiError([401, 403].includes(response.status) ? 'platformAuth' : 'html');
  }
  if (!response.ok) {
    if (response.status === 401) throw new AdminApiError('unauthorized');
    if (response.status === 403) throw new AdminApiError('forbidden');
    throw new AdminApiError('service');
  }
  if (type !== expected) throw new AdminApiError('unexpected');
  return response;
}

export async function adminJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await request(path, 'application/json', init);
  return await response.json() as T;
}

export async function adminCsv(path: string) {
  return (await request(path, 'text/csv')).blob();
}
