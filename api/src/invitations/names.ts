export const invitationTemplateIds = ['rose-gold'] as const;

const reservedInvitationSlugs = new Set([
  'admin',
  'assets',
  'contacto',
  'eventos',
  'consultar-disponibilidad',
  'favicon.ico',
  'invitaciones',
  'servicios',
  'staticwebapp.config.json',
]);

export function isReservedInvitationSlug(slug: string) {
  return reservedInvitationSlugs.has(slug.toLowerCase());
}
