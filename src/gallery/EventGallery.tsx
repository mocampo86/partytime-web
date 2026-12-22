import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import logo from '../assets/branding/partytime-logo-horizontal.png';
import { selectionContact } from '../../api/src/gallery/validation';
import { ConfirmationForm } from './ConfirmationForm';
import { PhotoGrid } from './PhotoGrid';
import {
  attempt,
  Failure,
  label,
  pageSize,
  request,
  saved,
  storageKey,
  type Info,
  type Page,
  type Photo,
  type Receipt,
} from './client';
import '../styles/event-gallery.css';

function Modal({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!,
      previous = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className="eg-modal"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <header>
        <h2>{title}</h2>
        <button type="button" aria-label="Cerrar" onClick={close}>
          ×
        </button>
      </header>
      {children}
    </dialog>
  );
}

export default function EventGallery({ id }: { id: string }) {
  const [info, setInfo] = useState<Info | null>(null),
    [code, setCode] = useState('');
  const [selected, setSelected] = useState(() => saved(id)),
    [only, setOnly] = useState(false);
  const [page, setPage] = useState(0),
    [result, setResult] = useState<Page | null>(null),
    [retry, setRetry] = useState(0);
  const [error, setError] = useState(''),
    [unavailable, setUnavailable] = useState(false),
    [busy, setBusy] = useState(false);
  const [zoom, setZoom] = useState<Photo | null>(null),
    [form, setForm] = useState(false),
    [receipt, setReceipt] = useState<Receipt | null>(null);
  const lock = useRef(false);
  const [missing, setMissing] = useState<number[]>([]),
    [storageWarning, setStorageWarning] = useState(false);
  const slice = only
    ? selected.slice(page * pageSize, (page + 1) * pageSize).join(',')
    : '';
  const authenticated = info?.authenticated;
  function problem(e: unknown) {
    setError(
      e instanceof Failure
        ? e.message
        : 'No pudimos conectar. Intentá nuevamente.',
    );
    if (e instanceof Failure && e.status === 401) {
      setInfo((prev) => prev && { ...prev, authenticated: false });
      setForm(false);
      setZoom(null);
      setResult(null);
    }
    if (e instanceof Failure && e.status === 404) {
      setUnavailable(true);
      setZoom(null);
      setForm(false);
      setResult(null);
    }
    if (e instanceof Failure && e.removed.length) {
      setMissing(e.removed);
      setForm(false);
      setOnly(true);
      setPage(0);
    }
  }
  useEffect(() => {
    let live = true;
    if (!authenticated && !receipt)
      request<Info>(id, '')
        .then((v) => {
          if (live) setInfo(v);
        })
        .catch((e) => {
          if (live) problem(e);
        });
    return () => {
      live = false;
    };
  }, [id, retry, authenticated, receipt]);
  useEffect(() => {
    if (!authenticated || receipt) return;
    let live = true;
    setResult(null);
    setError('');
    const load = async () => {
      const value =
        only && slice
          ? await request<Page>(id, '/photos/resolve', {
              numbers: slice.split(',').map(Number),
            })
          : await request<Page>(id, `/photos?page=${only ? 0 : page}`);
      if (!live) return;
      const items = only && !slice ? [] : value.items;
      setResult({ ...value, items });
      if (only && slice && !value.preparing)
        setMissing((prev) => [
          ...new Set([
            ...prev,
            ...slice
              .split(',')
              .map(Number)
              .filter((n) => !items.some((p) => p.number === n)),
          ]),
        ]);
    };
    void load().catch((e) => {
      if (live) problem(e);
    });
    const refresh = () => {
      if (!document.hidden)
        void load().catch((e) => {
          if (live) problem(e);
        });
    };
    const timer = window.setInterval(refresh, 5 * 60_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [id, authenticated, page, only, slice, retry, receipt]);
  useEffect(() => {
    try {
      localStorage.setItem(storageKey(id), JSON.stringify(selected));
    } catch {
      setStorageWarning(true);
    }
    if (only)
      setPage((p) =>
        Math.min(p, Math.max(0, Math.ceil(selected.length / pageSize) - 1)),
      );
  }, [id, selected, only]);
  const toggle = (n: number) =>
    setSelected((s) =>
      s.includes(n)
        ? s.filter((v) => v !== n)
        : [...s, n].sort((a, b) => a - b),
    );
  async function login(e: FormEvent) {
    e.preventDefault();
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await request(id, '/session', { code });
      setCode('');
      setInfo((v) => v && { ...v, authenticated: true });
    } catch (err) {
      problem(err);
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }
  async function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const fields = Object.fromEntries(new FormData(e.currentTarget));
      let client;
      try {
        client = selectionContact(fields);
      } catch (err) {
        setError((err as Error).message);
        return;
      }
      const data = { ...client, numbers: selected };
      const r = await request<Receipt>(
        id,
        '/selections',
        data,
        await attempt(id, data),
      );
      if (
        r.stored !== true ||
        !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(r.reference) ||
        r.count !== selected.length
      )
        throw new Failure(
          502,
          'No se pudo verificar el recibo. Reintentá sin cambiar los datos.',
        );
      setReceipt(r);
      setForm(false);
      setSelected([]);
      sessionStorage.removeItem(storageKey(id) + '.attempt');
    } catch (err) {
      problem(err);
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }
  const alert = error && (
    <p className="eg-error" role="alert">
      {error}
    </p>
  );
  const totalPages = Math.ceil(
    (only ? selected.length : (result?.total ?? 0)) / pageSize,
  );
  return (
    <main className="eg">
      <header className="eg-mast">
        <img src={logo} alt="PartyTime" />
        <span>Fotografía de eventos</span>
      </header>
      {unavailable ? (
        <section className="eg-panel">
          <h1>Galería no disponible</h1>
          {alert}
        </section>
      ) : receipt ? (
        <section className="eg-panel">
          <small>Selección registrada</small>
          <h1>¡Recibimos tu selección!</h1>
          <p>
            Gracias por elegir tus fotografías. Recibimos tu selección
            correctamente y nos pondremos en contacto contigo a la brevedad.
          </p>
          <p>
            {info?.name} · {receipt.count} fotografías
          </p>
          <p>
            Referencia: <strong>{receipt.reference}</strong>
          </p>
        </section>
      ) : !authenticated ? (
        <section className="eg-panel">
          <small>Galería privada</small>
          <h1>{info?.name ?? 'Galería del evento'}</h1>
          {info ? (
            <form onSubmit={login}>
              <p>
                Ingresá el código de acceso que te proporcionamos para
                visualizar y seleccionar las fotografías de tu evento.
              </p>
              <label>
                Código de acceso
                <input
                  type="password"
                  required
                  maxLength={256}
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                />
              </label>
              <button className="eg-primary" disabled={busy}>
                Acceder a la galería
              </button>
            </form>
          ) : (
            !error && <p role="status">Buscando el evento…</p>
          )}
          {alert}
          {!info && error && (
            <button onClick={() => setRetry((n) => n + 1)}>Reintentar</button>
          )}
        </section>
      ) : (
        <>
          <section className="eg-intro">
            <small>Galería de selección</small>
            <h1>{info.name}</h1>
            <p>
              {info.date &&
                `${new Intl.DateTimeFormat('es-UY', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(info.date))} · `}
              {result && `${result.total} fotografías`}
            </p>
            <p>
              Revive los mejores momentos de tu evento. Seleccioná las
              fotografías que más te gusten y envianos tu selección.
            </p>
          </section>
          {storageWarning && (
            <p role="status">
              El navegador no permite guardar tu selección al recargar.
            </p>
          )}
          {!form && alert}
          {!form && error && (
            <button onClick={() => setRetry((n) => n + 1)}>Reintentar</button>
          )}
          {only && <h2>Tu selección</h2>}
          {missing.some((n) => selected.includes(n)) && (
            <p role="status">
              Se retiraron fotografías de la galería.{' '}
              <button
                onClick={() => {
                  setSelected((s) => s.filter((n) => !missing.includes(n)));
                  setMissing([]);
                  setError('');
                }}
              >
                Quitar las retiradas (
                {missing.filter((n) => selected.includes(n)).length})
              </button>
            </p>
          )}
          {!result && !error && <p role="status">Cargando fotografías…</p>}
          {result && !result.items.length && (
            <p>
              {result.preparing
                ? 'Estamos preparando las fotografías.'
                : only
                  ? 'No hay fotos disponibles en esta selección.'
                  : 'Todavía no hay fotografías en esta página.'}
            </p>
          )}
          <PhotoGrid
            photos={result?.items ?? []}
            selected={selected}
            enlarge={setZoom}
            toggle={toggle}
          />
          {(totalPages > 1 || page > 0) && (
            <nav aria-label="Páginas de fotografías" className="eg-pages">
              <button disabled={!page} onClick={() => setPage((p) => p - 1)}>
                Anterior
              </button>{' '}
              {page + 1} / {totalPages || '…'}{' '}
              <button
                disabled={page + 1 >= totalPages}
                onClick={() => setPage((p) => p + 1)}
              >
                Siguiente
              </button>
            </nav>
          )}
          <aside className="eg-bar">
            <strong aria-live="polite">{selected.length} seleccionadas</strong>
            <button
              onClick={() => {
                setOnly((v) => !v);
                setPage(0);
              }}
            >
              {only ? 'Ver galería' : 'Ver selección'}
            </button>
            <button
              disabled={!selected.length}
              onClick={() => {
                if (window.confirm('¿Limpiar la selección de este evento?'))
                  setSelected([]);
              }}
            >
              Limpiar selección
            </button>
            <button
              className="eg-primary"
              disabled={!selected.length}
              onClick={() => {
                setError('');
                setForm(true);
              }}
            >
              Enviar selección
            </button>
          </aside>
          {zoom && (
            <Modal
              title={`Foto ${label(zoom.number)}`}
              close={() => setZoom(null)}
            >
              <img
                className="eg-large"
                src={
                  result?.items.find((p) => p.number === zoom.number)?.url ??
                  zoom.url
                }
                alt={`Foto ${label(zoom.number)}`}
              />
              <button
                aria-pressed={selected.includes(zoom.number)}
                onClick={() => toggle(zoom.number)}
              >
                {selected.includes(zoom.number)
                  ? 'Quitar de la selección'
                  : 'Seleccionar fotografía'}
              </button>
            </Modal>
          )}
          {form && (
            <Modal
              title="Confirmá tu selección"
              close={() => {
                if (!busy) setForm(false);
              }}
            >
              <ConfirmationForm
                count={selected.length}
                busy={busy}
                error={error}
                submit={send}
              />
            </Modal>
          )}
        </>
      )}
    </main>
  );
}
