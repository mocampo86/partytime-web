import { describe, expect, it } from 'vitest';
import {
  demoInvitations,
  getDemoInvitationByTemplateId,
  getInvitationBySlug,
  invalidInvitations,
  invitations,
  parseInvitation,
} from './loadInvitations';

const validInvitation = {
  slug: '20270115-evento-demo',
  status: 'published',
  templateId: 'rose-gold',
  event: {
    title: 'Mis XV',
    hostName: 'Nombre Ficticio',
    eventType: 'Cumpleaños de XV',
    date: '2027-01-15',
    time: '21:00',
    utcOffset: '-03:00',
    venueName: 'Salón Ficticio',
    mapsUrl: 'https://maps.google.com/?q=Uruguay',
  },
  features: {
    opening: true,
    music: false,
    countdown: true,
    eventDetails: true,
    location: true,
    gallery: false,
    rsvp: false,
    dressCode: false,
    gifts: false,
    accommodation: false,
    transport: false,
    collaborativePlaylist: false,
    partyPic: false,
    share: true,
  },
};

describe('parseInvitation', () => {
  it('acepta una invitación publicada con fecha, horario, offset y lugar', () => {
    const result = parseInvitation(validInvitation);
    expect(result.errors).toEqual([]);
    expect(result.invitation?.slug).toBe(validInvitation.slug);
  });

  it('normaliza solo datos permitidos y no expone propiedades extras', () => {
    const result = parseInvitation({ ...validInvitation, internalNote: 'secreto' });
    expect(result.invitation).toBeDefined();
    expect(result.invitation).not.toHaveProperty('internalNote');
  });

  it('conserva dimensiones válidas para evitar saltos de layout', () => {
    const result = parseInvitation({
      ...validInvitation,
      features: { ...validInvitation.features, gallery: true },
      gallery: {
        title: 'Galería',
        images: [
          {
            src: '/assets/invitations/rose-gold/gallery-01.svg',
            srcSet: '/assets/invitations/rose-gold/gallery-01.svg 1x',
            sizes: '(min-width: 48rem) 34vw, 78vw',
            objectPosition: '50% 35%',
            alt: 'Retrato editorial de muestra',
            width: 900,
            height: 1200,
          },
        ],
      },
    });

    expect(result.errors).toEqual([]);
    expect(result.invitation?.gallery?.images[0]).toMatchObject({
      srcSet: '/assets/invitations/rose-gold/gallery-01.svg 1x',
      sizes: '(min-width: 48rem) 34vw, 78vw',
      objectPosition: '50% 35%',
      width: 900,
      height: 1200,
    });
  });

  it('acepta una configuración de reproducción no repetida para música autorizada', () => {
    const result = parseInvitation({
      ...validInvitation,
      features: { ...validInvitation.features, music: true },
      music: {
        title: 'Vals autorizado',
        src: '/assets/invitations/rose-gold/vals.mp3',
        loop: false,
      },
    });

    expect(result.errors).toEqual([]);
    expect(result.invitation?.music).toMatchObject({ loop: false });
  });

  it('rechaza features habilitadas sin la configuración requerida', () => {
    const result = parseInvitation({
      ...validInvitation,
      features: { ...validInvitation.features, gallery: true, dressCode: true },
    });

    expect(result.invitation).toBeUndefined();
    expect(result.errors).toContain('features.gallery requiere gallery válido.');
    expect(result.errors).toContain('features.dressCode requiere content.dressCode.');
  });

  it('requiere horario, offset y lugar para invitaciones publicadas', () => {
    const result = parseInvitation({
      ...validInvitation,
      event: {
        ...validInvitation.event,
        time: undefined,
        utcOffset: undefined,
        venueName: undefined,
      },
    });

    expect(result.invitation).toBeUndefined();
    expect(result.errors).toContain('Las invitaciones publicadas requieren event.time.');
    expect(result.errors).toContain('Las invitaciones publicadas requieren event.utcOffset.');
    expect(result.errors).toContain('Las invitaciones publicadas requieren event.venueName.');
  });

  it('rechaza RSVP en invitaciones publicadas sin configuración live completa', () => {
    const result = parseInvitation({
      ...validInvitation,
      features: { ...validInvitation.features, rsvp: true },
      rsvp: { mode: 'demo', title: 'Confirmá tu asistencia' },
    });

    expect(result.invitation).toBeUndefined();
    expect(result.errors).toContain(
      'Las invitaciones publicadas con RSVP requieren un eventId UUID.',
    );
    expect(result.errors).toContain(
      'Las invitaciones publicadas solo pueden habilitar RSVP con rsvp.mode "live".',
    );
    expect(result.errors).toContain(
      'Las invitaciones publicadas con RSVP requieren rsvp.maxCompanions.',
    );
  });

  it('acepta una invitación publicada preparada para RSVP real', () => {
    const result = parseInvitation({
      ...validInvitation,
      eventId: '11111111-1111-4111-8111-111111111111',
      features: { ...validInvitation.features, rsvp: true },
      rsvp: {
        mode: 'live',
        title: 'Confirmá tu asistencia',
        fields: ['name', 'attendance', 'companions', 'message'],
        maxCompanions: 3,
      },
    });

    expect(result.errors).toEqual([]);
    expect(result.invitation).toMatchObject({
      eventId: '11111111-1111-4111-8111-111111111111',
      rsvp: { mode: 'live', maxCompanions: 3 },
    });
  });

  it('exige nombre y asistencia para RSVP live', () => {
    const result = parseInvitation({
      ...validInvitation,
      eventId: '11111111-1111-4111-8111-111111111111',
      features: { ...validInvitation.features, rsvp: true },
      rsvp: {
        mode: 'live',
        fields: ['companions', 'message'],
        maxCompanions: 3,
      },
    });

    expect(result.invitation).toBeUndefined();
    expect(result.errors).toContain('rsvp.fields live debe incluir name y attendance.');
  });

  it('acepta offsets reales y rechaza offsets fuera del rango ISO', () => {
    expect(
      parseInvitation({
        ...validInvitation,
        event: { ...validInvitation.event, utcOffset: '+14:00' },
      }).invitation,
    ).toBeDefined();

    const result = parseInvitation({
      ...validInvitation,
      event: { ...validInvitation.event, utcOffset: '+14:30' },
    });
    expect(result.invitation).toBeUndefined();
    expect(result.errors).toContain('event.utcOffset debe tener formato +HH:MM o -HH:MM.');
  });

  it('rechaza slugs que colisionan con rutas reservadas', () => {
    const result = parseInvitation({ ...validInvitation, slug: 'contacto' });
    expect(result.invitation).toBeUndefined();
    expect(result.errors).toContain('slug "contacto" entra en conflicto con una ruta reservada.');

    const adminResult = parseInvitation({ ...validInvitation, slug: 'admin' });
    expect(adminResult.invitation).toBeUndefined();
    expect(adminResult.errors).toContain('slug "admin" entra en conflicto con una ruta reservada.');
  });

  it('rechaza datos obligatorios inválidos', () => {
    const result = parseInvitation({
      ...validInvitation,
      slug: ' slug-con-espacios ',
      status: 'publicada',
      event: { ...validInvitation.event, date: '2027-02-31', mapsUrl: 'javascript:alert(1)' },
      features: { ...validInvitation.features, opening: 'sí' },
    });

    expect(result.invitation).toBeUndefined();
    expect(result.errors.join(' ')).toContain('slug');
    expect(result.errors.join(' ')).toContain('status');
    expect(result.errors.join(' ')).toContain('event.date');
    expect(result.errors.join(' ')).toContain('event.mapsUrl');
    expect(result.errors.join(' ')).toContain('features.opening');
  });
});

describe('carga de configuraciones', () => {
  it('mantiene el evento ficticio como borrador no publicado', () => {
    expect(invalidInvitations).toEqual([]);
    expect(invitations.find(({ invitation }) => invitation.slug === '20261128-XVGuada')?.invitation.status).toBe('draft');
    expect(getInvitationBySlug('prueba-rsvp')?.invitation.rsvp?.mode).toBe('live');
    expect(getInvitationBySlug('20261128-XVGuada')).toBeUndefined();
  });

  it('mantiene las demos aisladas de invitaciones publicadas', () => {
    expect(demoInvitations).toHaveLength(1);
    expect(getDemoInvitationByTemplateId('rose-gold')?.invitation.rsvp?.mode).toBe('demo');
    expect(getDemoInvitationByTemplateId('rose-gold')?.invitation.slug).toBe('demo-rose-gold');
    expect(invitations.some(({ invitation }) => invitation.slug === 'demo-rose-gold')).toBe(false);
  });

  it('conserva los metadatos responsivos de la galería comercial de la demo', () => {
    const demo = getDemoInvitationByTemplateId('rose-gold');
    const hero = demo?.invitation.gallery?.images[0];

    expect(demo).toBeDefined();
    expect(demo?.invitation.gallery?.images).toHaveLength(4);
    expect(hero).toMatchObject({
      src: '/assets/invitations/rose-gold/hero-900x1200.webp',
      sizes: '(min-width: 48rem) 34vw, 78vw',
      objectPosition: '50% 42%',
      width: 900,
      height: 1200,
    });
    expect(hero?.srcSet).toContain('hero-1800x2400.webp 1800w');
    expect(demo?.invitation.music?.src).toBeUndefined();
  });

  it('no publica slugs inexistentes', () => {
    expect(getInvitationBySlug('no-existe')).toBeUndefined();
  });
});
