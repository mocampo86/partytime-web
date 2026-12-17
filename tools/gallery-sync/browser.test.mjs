import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { preview } from '../../node_modules/vite/dist/node/index.js';

test('mobile and desktop: direct navigation, reload, multi-page selection and safe retry', async (t) => {
  const server = await preview({
    root: fileURLToPath(new URL('../..', import.meta.url)),
    preview: { host: '127.0.0.1', port: 0 },
  });
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const url = `http://127.0.0.1:${server.httpServer.address().port}/eventos/test`;
  for (const width of [375, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    let auth = false;
    const attempts = [];
    const photo = (n) => ({
      number: n,
      width: 400,
      height: 300,
      url: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"/>',
    });
    await page.route('**/api/galleries/test**', async (route) => {
      const req = route.request(),
        path = new URL(req.url()).pathname;
      let status = 200,
        json;
      if (path.endsWith('/session')) {
        auth = true;
        json = { authenticated: true };
      } else if (path.endsWith('/photos'))
        json = {
          total: 49,
          items:
            new URL(req.url()).searchParams.get('page') === '1'
              ? [photo(49)]
              : Array.from({ length: 48 }, (_, i) => photo(i + 1)),
        };
      else if (path.endsWith('/resolve'))
        json = { total: 49, items: req.postDataJSON().numbers.map(photo) };
      else if (path.endsWith('/selections')) {
        attempts.push(req.headers()['idempotency-key']);
        if (attempts.length === 1) return route.abort('connectionreset');
        json = {
          stored: true,
          count: 2,
          reference: '00000000-0000-4000-8000-000000000001',
        };
      } else json = { authenticated: auth, name: 'Fiesta de prueba' };
      await route.fulfill({ json, status });
    });
    await page.goto(url);
    await page.getByLabel('Código de acceso').fill('test');
    await page.getByRole('button', { name: 'Acceder a la galería' }).click();
    await page.getByRole('button', { name: 'Foto #0001', exact: true }).click();
    await page.getByRole('button', { name: 'Ampliar foto #0001' }).click();
    await page.getByRole('dialog').waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Siguiente' }).click();
    await page.getByRole('button', { name: 'Foto #0049', exact: true }).click();
    await page.reload();
    await page.getByText('2 seleccionadas', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Ver selección' }).click();
    await page
      .getByRole('button', { name: 'Foto #0049', exact: true })
      .waitFor();
    assert.equal(await page.locator('.eg-grid article').count(), 2);
    assert.equal(
      await page
        .locator('.eg-grid')
        .evaluate(
          (el) => getComputedStyle(el).gridTemplateColumns.split(' ').length,
        ),
      width === 375 ? 2 : 4,
    );
    assert.equal(
      await page.locator('meta[name=robots]').getAttribute('content'),
      'noindex, nofollow',
    );
    await page
      .getByRole('button', { name: 'Enviar selección', exact: true })
      .click();
    const confirm = page.getByRole('button', { name: 'Confirmar y enviar' });
    await confirm.click();
    assert.equal(attempts.length, 0);
    for (const [field, value] of Object.entries({
      Nombre: 'María',
      Apellido: 'Test',
      'Correo electrónico': 'test@example.test',
      Celular: '099123456',
    }))
      await page.getByLabel(field, { exact: true }).fill(value);
    await confirm.click();
    await page.getByRole('alert').waitFor();
    assert.equal(
      await page.evaluate(() => localStorage.getItem('partytime.gallery.test')),
      '[1,49]',
    );
    await confirm.click();
    await page
      .getByRole('heading', { name: '¡Recibimos tu selección!' })
      .waitFor();
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0], attempts[1]);
    assert.equal(
      await page.evaluate(() => localStorage.getItem('partytime.gallery.test')),
      '[]',
    );
    await page.close();
  }
});
