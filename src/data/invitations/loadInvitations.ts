import { parseInvitation } from '../../../api/src/invitations/parse';
import type { InvalidInvitation, LoadedInvitation } from '../../types/invitation';

export { parseInvitation };

const eventModules = import.meta.glob('./events/*.json', {
  eager: true,
  import: 'default',
});
const demoModules = import.meta.glob('./demos/*.json', {
  eager: true,
  import: 'default',
});

function loadInvitationModules(modules: Record<string, unknown>) {
  const loadedInvitations: LoadedInvitation[] = [];
  const invalidInvitations: InvalidInvitation[] = [];

  Object.entries(modules).forEach(([path, rawInvitation]) => {
    const fileName = path.split('/').pop() ?? path;
    const { invitation, errors } = parseInvitation(rawInvitation);
    if (invitation) loadedInvitations.push({ invitation, fileName });
    else invalidInvitations.push({ fileName, errors });
  });

  const duplicateSlugs = new Set(
    loadedInvitations
      .map(({ invitation }) => invitation.slug.toLowerCase())
      .filter((slug, index, slugs) => slugs.indexOf(slug) !== index),
  );
  const invitations = loadedInvitations.filter(
    ({ invitation }) => !duplicateSlugs.has(invitation.slug.toLowerCase()),
  );

  duplicateSlugs.forEach((slug) => {
    invalidInvitations.push({ fileName: slug, errors: [`El slug "${slug}" está duplicado.`] });
  });

  return { invitations, invalidInvitations };
}

const loadedEvents = loadInvitationModules(eventModules);
const loadedDemos = loadInvitationModules(demoModules);

const crossCollectionDuplicateSlugs = new Set(
  [...loadedEvents.invitations, ...loadedDemos.invitations]
    .map(({ invitation }) => invitation.slug.toLowerCase())
    .filter((slug, index, slugs) => slugs.indexOf(slug) !== index),
);

export const invitations = loadedEvents.invitations.filter(
  ({ invitation }) => !crossCollectionDuplicateSlugs.has(invitation.slug.toLowerCase()),
);
export const demoInvitations = loadedDemos.invitations.filter(
  ({ invitation }) => !crossCollectionDuplicateSlugs.has(invitation.slug.toLowerCase()),
);
export const invalidInvitations = [
  ...loadedEvents.invalidInvitations,
  ...loadedDemos.invalidInvitations,
  ...[...crossCollectionDuplicateSlugs].map((slug) => ({
    fileName: slug,
    errors: [`El slug "${slug}" está duplicado entre eventos y demos.`],
  })),
];

if (import.meta.env.DEV && invalidInvitations.length) {
  console.warn('Configuraciones de invitación inválidas:', invalidInvitations);
}

export function getInvitationBySlug(slug: string | undefined) {
  const normalizedSlug = slug?.toLowerCase();
  return invitations.find(
    ({ invitation }) =>
      invitation.status === 'published' &&
      invitation.slug.toLowerCase() === normalizedSlug,
  );
}

export function getDemoInvitationByTemplateId(templateId: string) {
  return demoInvitations.find(({ invitation }) => invitation.templateId === templateId);
}
