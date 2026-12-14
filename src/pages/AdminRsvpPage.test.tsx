// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AdminRsvpPage } from './AdminRsvpPage';

function deferred() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}

function list(name: string) {
  return Response.json({
    items: [{ id: 'record', guestName: name, attendance: 'yes', companions: 2, message: '', createdAt: '2027-01-01' }],
    limit: 100, offset: 0, total: 1,
    summary: { total: 1, attending: 1, absent: 0, companions: 2, totalGuests: 3 },
  });
}

const fetcher = vi.fn<typeof fetch>();
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', fetcher.mockReset());
  fetcher.mockResolvedValueOnce(Response.json({ events: [
    { id: 'a', slug: 'a', title: 'Evento A' }, { id: 'b', slug: 'b', title: 'Evento B' },
  ] }));
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function select(index: number, value: string) {
  const element = container.querySelectorAll('select')[index];
  await act(async () => {
    element.value = value;
    element.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

it('ignora resultados y errores tardíos al cambiar de evento y filtro', async () => {
  const a = deferred();
  const b = deferred();
  fetcher.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise).mockResolvedValueOnce(list('Vigente'));
  await act(async () => root.render(<AdminRsvpPage />));
  await select(0, 'b');
  await select(1, 'yes');
  await act(async () => { b.resolve(list('Obsoleto')); a.resolve(new Response(null, { status: 403 })); });
  expect(container.textContent).toContain('Vigente');
  expect(container.textContent).not.toContain('Obsoleto');
  expect(container.querySelector('[aria-label="Resumen de asistencia"] strong')?.textContent).toBe('3');
  expect(container.querySelector('a[href*=".csv"]')?.getAttribute('href')).toBe('/api/admin/events/b/rsvps.csv?attendance=yes');
});

it('no envía DELETE sin confirmación ni recarga una selección anterior tras eliminar', async () => {
  const mutation = deferred();
  fetcher.mockResolvedValueOnce(list('Anterior')).mockReturnValueOnce(mutation.promise).mockResolvedValueOnce(list('Actual'));
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  await act(async () => root.render(<AdminRsvpPage />));
  const button = container.querySelector<HTMLButtonElement>('tbody button')!;
  await act(async () => button.click());
  expect(fetcher).toHaveBeenCalledTimes(2);
  await act(async () => button.click());
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(fetcher).toHaveBeenCalledWith('/api/admin/events/a/rsvps/record', { method: 'DELETE' });
  await select(0, 'b');
  await act(async () => mutation.resolve(Response.json({ deleted: true })));
  expect(container.textContent).toContain('Actual');
  expect(container.textContent).not.toContain('Confirmación eliminada');
  expect(fetcher).toHaveBeenCalledTimes(4);
});
