export { isReservedInvitationSlug } from '../../api/src/invitations/names';

export function isReservedInvitationPath(pathname: string) {
  const normalizedPath = pathname.replace(/\/+$/, '') || '/';

  return (
    normalizedPath === '/' ||
    normalizedPath === '/admin' ||
    normalizedPath === '/eventos' ||
    normalizedPath.startsWith('/eventos/') ||
    normalizedPath.startsWith('/admin/') ||
    normalizedPath === '/contacto' ||
    normalizedPath === '/consultar-disponibilidad' ||
    normalizedPath === '/invitaciones' ||
    normalizedPath.startsWith('/invitaciones/') ||
    normalizedPath === '/servicios' ||
    normalizedPath.startsWith('/servicios/') ||
    normalizedPath === '/assets' ||
    normalizedPath.startsWith('/assets/') ||
    normalizedPath === '/favicon.ico' ||
    normalizedPath === '/staticwebapp.config.json'
  );
}
