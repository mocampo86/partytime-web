import { app, type HttpRequest, type InvocationContext } from '@azure/functions';
import { registerGallery } from './gallery/routes.js';
import { createRuntimeDependencies, type ApiDependencies } from './dependencies.js';
import { adminRoutes, invitationAdmin } from './invitations/admin.js';
import {
  handleDeleteAdminRsvp,
  handleExportAdminRsvpsCsv,
  handleListAdminEvents,
  handleListAdminRsvps,
  handleRetentionPurge,
  handleSubmitRsvp,
} from './handlers.js';

let dependencies: ApiDependencies | undefined;
registerGallery();

for (const key of Object.keys(adminRoutes) as (keyof typeof adminRoutes)[]) {
  const [method, suffix] = adminRoutes[key];
  app.http(`invitationAdmin_${key}`, {
    authLevel: 'anonymous', methods: [method], route: `invitation-admin/invitations${suffix}`,
    handler: (request, context) => invitationAdmin(key, request, undefined, undefined, context),
  });
}

function getDependencies() {
  dependencies ??= createRuntimeDependencies();
  return dependencies;
}

app.post('invitationsRsvp', {
  authLevel: 'anonymous',
  route: 'invitations/{eventId}/rsvp',
  handler: (request: HttpRequest, context: InvocationContext) =>
    handleSubmitRsvp(request, context, getDependencies()),
});

app.get('adminEvents', {
  authLevel: 'anonymous',
  route: 'rsvp-admin/events',
  handler: (request: HttpRequest, context: InvocationContext) =>
    handleListAdminEvents(request, context, getDependencies()),
});

app.get('adminRsvps', {
  authLevel: 'anonymous',
  route: 'rsvp-admin/events/{eventId}/rsvps',
  handler: (request: HttpRequest, context: InvocationContext) =>
    handleListAdminRsvps(request, context, getDependencies()),
});

app.get('adminRsvpsCsv', {
  authLevel: 'anonymous',
  route: 'rsvp-admin/events/{eventId}/rsvps.csv',
  handler: (request: HttpRequest, context: InvocationContext) =>
    handleExportAdminRsvpsCsv(request, context, getDependencies()),
});

app.deleteRequest('adminRsvpDelete', {
  authLevel: 'anonymous',
  route: 'rsvp-admin/events/{eventId}/rsvps/{responseId}',
  handler: (request: HttpRequest, context: InvocationContext) =>
    handleDeleteAdminRsvp(request, context, getDependencies()),
});

app.post('adminRetentionPurge', {
  authLevel: 'anonymous',
  route: 'rsvp-admin/retention-purge',
  handler: (request: HttpRequest, context: InvocationContext) =>
    handleRetentionPurge(request, context, getDependencies()),
});
