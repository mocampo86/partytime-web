import '../styles/admin-rsvp.css';
import { useCallback, useEffect, useRef, useState } from 'react';

type AdminEvent = {
  id: string;
  slug: string;
  title: string;
};

type AdminRsvp = {
  id: string;
  guestName: string;
  attendance: 'yes' | 'no';
  companions: number;
  message: string;
  createdAt: string;
};

type AdminRsvpSummary = {
  total: number;
  attending: number;
  absent: number;
  companions: number;
  totalGuests: number;
};

type LoadState = 'loading' | 'ready' | 'unauthorized' | 'forbidden' | 'error';

type AdminRsvpListResponse = {
  items: AdminRsvp[];
  total: number;
  limit: number;
  offset: number;
  nextOffset?: number;
  summary: AdminRsvpSummary;
};

const PAGE_SIZE = 100;

const emptySummary: AdminRsvpSummary = {
  total: 0,
  attending: 0,
  absent: 0,
  companions: 0,
  totalGuests: 0,
};

const dateFormatter = new Intl.DateTimeFormat('es-UY', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

function formatCreatedAt(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Fecha no disponible' : dateFormatter.format(date);
}

async function readJsonResponse<T>(response: Response): Promise<T> {
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    throw new Error('La API no devolvió JSON.');
  }
  return (await response.json()) as T;
}

function responseToState(response: Response): LoadState {
  if (response.status === 401) return 'unauthorized';
  if (response.status === 403) return 'forbidden';
  return 'error';
}

export function AdminRsvpPage() {
  const [events, setEvents] = useState<AdminEvent[]>([]);
  const [selectedEventId, setSelectedEventId] = useState('');
  const [records, setRecords] = useState<AdminRsvp[]>([]);
  const [attendanceFilter, setAttendanceFilter] = useState<'all' | 'yes' | 'no'>('all');
  const [recordsOffset, setRecordsOffset] = useState(0);
  const [recordsTotal, setRecordsTotal] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | undefined>();
  const [summary, setSummary] = useState<AdminRsvpSummary>(emptySummary);
  const [eventsState, setEventsState] = useState<LoadState>('loading');
  const [recordsState, setRecordsState] = useState<LoadState>('loading');
  const [notice, setNotice] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState<string | null>(null);
  const [isPurging, setIsPurging] = useState(false);

  const selectedEvent = events.find((event) => event.id === selectedEventId);
  const generation = useRef(0);

  const loadRecords = useCallback(
    async (eventId: string, filter: 'all' | 'yes' | 'no', offset = 0) => {
      const current = ++generation.current;
      if (!eventId) {
        setRecords([]);
        setRecordsOffset(0);
        setRecordsTotal(0);
        setNextOffset(undefined);
        setSummary(emptySummary);
        setRecordsState('ready');
        return;
      }

      setRecordsState('loading');
      setNotice(null);
      try {
        const params = new URLSearchParams({
          limit: String(PAGE_SIZE),
          offset: String(offset),
          attendance: filter,
        });
        const response = await fetch(
          `/api/admin/events/${encodeURIComponent(eventId)}/rsvps?${params}`,
        );
        if (current !== generation.current) return;
        if (!response.ok) {
          setRecordsState(responseToState(response));
          return;
        }
        const body = await readJsonResponse<AdminRsvpListResponse>(response);
        if (current !== generation.current) return;

        setRecords(body.items);
        setRecordsOffset(body.offset);
        setRecordsTotal(body.total);
        setNextOffset(body.nextOffset);
        setSummary(body.summary);
        setRecordsState('ready');
      } catch {
        if (current === generation.current) setRecordsState('error');
      }
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    async function loadEvents() {
      try {
        const response = await fetch('/api/admin/events');
        if (!response.ok) {
          if (!cancelled) setEventsState(responseToState(response));
          return;
        }
        const body = await readJsonResponse<{ events: AdminEvent[] }>(response);
        if (cancelled) return;
        setEvents(body.events);
        setSelectedEventId(body.events[0]?.id ?? '');
        setEventsState('ready');
        void loadRecords(body.events[0]?.id ?? '', 'all');
      } catch {
        if (!cancelled) setEventsState('error');
      }
    }

    void loadEvents();
    return () => {
      cancelled = true;
      generation.current++;
    };
  }, [loadRecords]);

  const changeFilter = (filter: 'all' | 'yes' | 'no') => {
    setAttendanceFilter(filter);
    void loadRecords(selectedEventId, filter);
  };

  const deleteRecord = async (responseId: string) => {
    if (!selectedEventId || isDeleting || isPurging ||
        !window.confirm(`¿Eliminar esta confirmación de ${selectedEvent?.title}? No se puede deshacer.`)) return;
    const current = generation.current;
    setIsDeleting(responseId);
    setNotice(null);
    try {
      const response = await fetch(
        `/api/admin/events/${encodeURIComponent(selectedEventId)}/rsvps/${encodeURIComponent(responseId)}`,
        { method: 'DELETE' },
      );
      if (current !== generation.current) return;
      if (!response.ok) {
        setNotice('No se pudo eliminar la confirmación.');
        return;
      }
      void loadRecords(selectedEventId, attendanceFilter, records.length === 1
        ? Math.max(0, recordsOffset - PAGE_SIZE) : recordsOffset);
      setNotice('Confirmación eliminada.');
    } catch {
      if (current === generation.current) setNotice('No se pudo eliminar la confirmación.');
    } finally {
      setIsDeleting(null);
    }
  };

  const purgeExpired = async () => {
    if (isPurging || isDeleting ||
        !window.confirm('¿Eliminar los datos vencidos de TODOS tus eventos asignados? No se puede deshacer.')) return;
    const current = generation.current;
    setIsPurging(true);
    setNotice(null);
    try {
      const response = await fetch('/api/admin/retention-purge', { method: 'POST' });
      if (current !== generation.current) return;
      if (!response.ok) {
        setNotice('No se pudo ejecutar la eliminación de registros expirados.');
        return;
      }
      const body = await readJsonResponse<{ removed: number }>(response);
      if (current !== generation.current) return;
      void loadRecords(selectedEventId, attendanceFilter);
      setNotice(`Se eliminaron ${body.removed} registros expirados.`);
    } catch {
      if (current === generation.current) setNotice('No se pudo ejecutar la eliminación de registros expirados.');
    } finally {
      setIsPurging(false);
    }
  };

  const pageStart = recordsTotal === 0 ? 0 : recordsOffset + 1;
  const pageEnd = recordsOffset + records.length;

  if (eventsState === 'unauthorized' || recordsState === 'unauthorized') {
    return (
      <main className="admin-rsvp admin-rsvp--centered">
        <section className="admin-rsvp__panel">
          <p className="admin-rsvp__eyebrow">Administración</p>
          <h1>Iniciar sesión para administrar invitados</h1>
          <p>El acceso está restringido a cuentas Microsoft Entra autorizadas por PartyTime.</p>
          <a className="admin-rsvp__button" href={`/.auth/login/aad?post_login_redirect_uri=${encodeURIComponent('/admin/rsvp')}`}>
            Ingresar con Microsoft Entra
          </a>
        </section>
      </main>
    );
  }

  if (eventsState === 'forbidden' || recordsState === 'forbidden') {
    return (
      <main className="admin-rsvp admin-rsvp--centered">
        <section className="admin-rsvp__panel">
          <p className="admin-rsvp__eyebrow">Administración</p>
          <h1>Acceso no autorizado</h1>
          <p>Tu cuenta no tiene el rol administrativo o no está asignada a eventos habilitados.</p>
          <a className="admin-rsvp__button admin-rsvp__button--ghost" href="/.auth/logout">
            Cerrar sesión
          </a>
        </section>
      </main>
    );
  }

  return (
    <main className="admin-rsvp">
      <header className="admin-rsvp__header">
        <div>
          <p className="admin-rsvp__eyebrow">Administración privada</p>
          <h1>Confirmaciones de invitados</h1>
          <p>
            Consultá únicamente los eventos autorizados. Los datos personales se muestran solo para
            gestionar la asistencia.
          </p>
        </div>
        <a className="admin-rsvp__button admin-rsvp__button--ghost" href="/.auth/logout">
          Cerrar sesión
        </a>
      </header>

      <section className="admin-rsvp__toolbar" aria-label="Controles del panel">
        <label>
          Evento
          <select
            disabled={eventsState !== 'ready' || !events.length}
            onChange={(event) => {
              setSelectedEventId(event.target.value);
              void loadRecords(event.target.value, attendanceFilter);
            }}
            value={selectedEventId}
          >
            {events.length ? (
              events.map((event) => (
                <option key={event.id} value={event.id}>
                  {event.title} ({event.slug})
                </option>
              ))
            ) : (
              <option value="">Sin eventos autorizados</option>
            )}
          </select>
        </label>
        <label>
          Asistencia
          <select
            onChange={(event) => changeFilter(event.target.value as 'all' | 'yes' | 'no')}
            disabled={!selectedEventId}
            value={attendanceFilter}
          >
            <option value="all">Todas</option>
            <option value="yes">Asisten</option>
            <option value="no">No asisten</option>
          </select>
        </label>
        <div className="admin-rsvp__actions">
          {selectedEventId ? (
            <a
              className="admin-rsvp__button"
              href={`/api/admin/events/${encodeURIComponent(selectedEventId)}/rsvps.csv?attendance=${attendanceFilter}`}
            >
              Exportar CSV
            </a>
          ) : (
            <button className="admin-rsvp__button" disabled type="button">
              Exportar CSV
            </button>
          )}
          <button
            className="admin-rsvp__button admin-rsvp__button--ghost"
            disabled={isPurging || Boolean(isDeleting) || !selectedEventId}
            onClick={purgeExpired}
            type="button"
          >
            {isPurging ? 'Eliminando…' : 'Eliminar expirados'}
          </button>
        </div>
      </section>

      {eventsState === 'loading' ? <p role="status">Cargando eventos…</p> : null}
      {eventsState === 'error' ? (
        <p className="admin-rsvp__notice" role="alert">
          No se pudo conectar con la API administrativa.
        </p>
      ) : null}
      {eventsState === 'ready' && !events.length ? (
        <p className="admin-rsvp__notice">Tu cuenta no tiene eventos asignados actualmente.</p>
      ) : null}

      {recordsState === 'ready' && selectedEvent && <section className="admin-rsvp__summary" aria-label="Resumen de asistencia">
        <article>
          <strong>{summary.totalGuests}</strong>
          <span>personas confirmadas</span>
        </article>
        <article>
          <strong>{summary.attending}</strong>
          <span>respuestas afirmativas</span>
        </article>
        <article>
          <strong>{summary.companions}</strong>
          <span>acompañantes</span>
        </article>
        <article>
          <strong>{summary.absent}</strong>
          <span>no asisten</span>
        </article>
      </section>}

      {notice ? (
        <p className="admin-rsvp__notice" role="status">
          {notice}
        </p>
      ) : null}
      {selectedEvent && recordsState === 'loading' ? <p role="status">Cargando confirmaciones…</p> : null}
      {recordsState === 'error' ? (
        <p className="admin-rsvp__notice" role="alert">
          No se pudieron cargar las confirmaciones.
        </p>
      ) : null}
      {recordsState === 'ready' && selectedEvent ? (
        <>
          <div className="admin-rsvp__table-wrap">
            <table className="admin-rsvp__table">
              <caption>
                {recordsTotal
                  ? `${recordsTotal} respuestas para ${selectedEvent.title}`
                  : `No hay respuestas para ${selectedEvent.title}`}
              </caption>
            <thead>
              <tr>
                <th scope="col">Nombre</th>
                <th scope="col">Asistencia</th>
                <th scope="col">Acompañantes</th>
                <th scope="col">Mensaje</th>
                <th scope="col">Fecha</th>
                <th scope="col">Acción</th>
              </tr>
            </thead>
            <tbody>
              {records.map((record) => (
                <tr key={record.id}>
                  <td>{record.guestName}</td>
                  <td>{record.attendance === 'yes' ? 'Asiste' : 'No asiste'}</td>
                  <td>{record.companions}</td>
                  <td className="admin-rsvp__message">{record.message || '—'}</td>
                  <td>{formatCreatedAt(record.createdAt)}</td>
                  <td>
                    <button
                      className="admin-rsvp__delete"
                      disabled={Boolean(isDeleting) || isPurging}
                      onClick={() => void deleteRecord(record.id)}
                      type="button"
                    >
                      {isDeleting === record.id ? 'Eliminando…' : 'Eliminar'}
                    </button>
                  </td>
                </tr>
              ))}
              </tbody>
            </table>
          </div>
          {recordsTotal > PAGE_SIZE ? (
            <nav className="admin-rsvp__pagination" aria-label="Paginación de confirmaciones">
              <button
                className="admin-rsvp__button admin-rsvp__button--ghost"
                disabled={recordsOffset === 0}
                onClick={() =>
                  void loadRecords(
                    selectedEventId,
                    attendanceFilter,
                    Math.max(0, recordsOffset - PAGE_SIZE),
                  )
                }
                type="button"
              >
                Anterior
              </button>
              <span>
                Mostrando {pageStart}-{pageEnd} de {recordsTotal}
              </span>
              <button
                className="admin-rsvp__button admin-rsvp__button--ghost"
                disabled={nextOffset === undefined}
                onClick={() =>
                  nextOffset !== undefined &&
                  void loadRecords(selectedEventId, attendanceFilter, nextOffset)
                }
                type="button"
              >
                Siguiente
              </button>
            </nav>
          ) : null}
        </>
      ) : null}
    </main>
  );
}
