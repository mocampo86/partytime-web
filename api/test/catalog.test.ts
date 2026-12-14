import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAdminAccessMap, parseClientPrincipalHeader } from '../src/auth.js';
import { authorizedEvents } from '../src/eventCatalog.js';
import { rsvpsToCsv } from '../src/csv.js';
import { sampleRecord, adminPrincipal } from './helpers.js';

type PublicInvitation = {
  slug?: string;
  eventId?: string;
  status?: string;
  features?: { rsvp?: boolean };
  rsvp?: { mode?: string; maxCompanions?: number };
};

function publicEventConfigs() {
  const directory = join(process.cwd(), '..', 'src', 'data', 'invitations', 'events');
  return readdirSync(directory)
    .filter((file) => file.endsWith('.json'))
    .map((file) => JSON.parse(readFileSync(join(directory, file), 'utf8')) as PublicInvitation);
}

describe('catálogo controlado por el servidor', () => {
  it('mantiene sincronizados los eventos públicos con RSVP live', () => {
    const livePublicEvents = publicEventConfigs().filter(
      (event) => event.status === 'published' && event.features?.rsvp === true,
    );
    const catalogById = new Map(authorizedEvents.map((event) => [event.id.toLowerCase(), event]));
    expect(authorizedEvents.filter(event => event.rsvpEnabled).map(event => event.id)).toEqual([
      '1946e149-1451-41aa-9995-dac3c0f5fcc9',
    ]);
    expect(livePublicEvents.map(event => event.slug)).toEqual(['prueba-rsvp']);

    for (const publicEvent of livePublicEvents) {
      const catalogEvent = publicEvent.eventId
        ? catalogById.get(publicEvent.eventId.toLowerCase())
        : undefined;
      expect(catalogEvent, publicEvent.slug).toBeDefined();
      expect(catalogEvent).toMatchObject({
        slug: publicEvent.slug,
        status: 'published',
        rsvpEnabled: true,
        demo: false,
      });
      if (publicEvent.rsvp?.maxCompanions !== undefined) {
        expect(catalogEvent?.maxCompanions).toBe(publicEvent.rsvp.maxCompanions);
      }
    }
  });
});

describe('autenticación y contratos auxiliares', () => {
  it('acepta solo principales Entra con roles serializados por SWA', () => {
    const principal = parseClientPrincipalHeader(adminPrincipal());
    expect(principal).toMatchObject({
      userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      identityProvider: 'aad',
    });
    expect(principal?.roles).toContain('rsvp_admin');
    expect(
      parseClientPrincipalHeader(
        Buffer.from(JSON.stringify({ identityProvider: 'github', userId: 'x', userRoles: [] })).toString('base64'),
      ),
    ).toMatchObject({ identityProvider: 'github' });
  });

  it('rechaza matrices administrativas malformadas', () => {
    expect(() => parseAdminAccessMap('{')).toThrow('JSON');
    expect(() => parseAdminAccessMap('{"user":"no-array"}')).toThrow('asignación inválida');
    expect(parseAdminAccessMap('{"USER-1":["event-1","EVENT-1"]}')).toEqual({
      'user-1': ['event-1'],
    });
  });

  it('genera CSV UTF-8 con separador regional y celdas seguras', () => {
    const csv = rsvpsToCsv([
      sampleRecord({ guestName: 'Ana; María', attendance: 'no', message: '-2+3' }),
    ]);

    expect(csv.startsWith('\ufeff"Nombre";"Asistencia"')).toBe(true);
    expect(csv).toContain('"Ana; María"');
    expect(csv).toContain('"\u0027-2+3"');
    expect(csv).toContain('"No"');
  });
});
