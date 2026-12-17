# PartyTime Web

Static React foundation for the PartyTime public website.

## Requirements

- Node.js 24 or a compatible LTS release
- npm 11 or a compatible release

## Commands

```bash
npm install
npm run dev
npm run typecheck
npm run build
npm run preview
npm run test
npm run test:api
npm run build:api
```

The `api` commands require `npm --prefix api ci` first.

## Structure

```text
api/          # Azure Functions RSVP API (TypeScript, Table Storage)
public/        # Static hosting configuration and public files
src/
├── assets/      # Approved media and brand assets
├── components/  # Reusable UI components
├── data/        # Structured site data
├── hooks/       # Shared React hooks
├── layouts/     # Page-level semantic layouts
├── pages/       # Route-level page compositions
├── sections/    # Landing-page sections
├── styles/      # Global CSS baseline
├── types/       # Shared TypeScript contracts
├── App.tsx
└── main.tsx
```

The public website remains a static React application. RSVP persistence is isolated in the managed Azure Functions API under `api/`; no secrets or guest lists belong in the frontend. SSR, CMS, analytics and a general administration system remain intentionally out of scope. The initial public language is Spanish; branding and final contact configuration will be supplied in later User Stories.

## Galerías de selección

Para las galerías privadas de selección (independientes de invitaciones y RSVP), ver [configuración, publicación automática y recuperación de selecciones](docs/galerias.md).

## Digital invitations

See `docs/invitaciones.md` for event configuration, template extension, privacy/SEO notes and the pending real RSVP integration.
