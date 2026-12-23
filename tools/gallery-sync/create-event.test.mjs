import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newEvent, register } from './create-event.mjs';

const inputs = { event_id: 'fiesta-27', name: 'Fiesta', opacity: '0' };
const source = 'https://example.blob.core.windows.net/originals';
const event = newEvent(inputs, source);
function fixture() {
  const older = { ...event, id: 'old', codeEnv: 'GALLERY_CODE_OLD' };
  let actions = [older], site = [{ ...older, active: false }];
  return {
    readActions: () => actions,
    writeActions: events => { actions = events; },
    readSite: () => ({ events: site, hasCode: true }),
    writeSite: events => { site = events; },
    hasHistory: async () => false,
    publish: async () => {},
  };
}

test('form derives code name and validates date, prefix and watermark before writes', () => {
  assert.equal(event.codeEnv, 'GALLERY_CODE_FIESTA_27');
  assert.equal(event.watermarkOpacity, 0);
  for (const bad of [{ date: '2026-02-29' }, { prefix: '../' }, { opacity: '' }, { opacity: '0.1' }])
    assert.throws(() => newEvent({ ...inputs, ...bad }, source));
});

test('failed publication stays private; retry preserves distinct catalogs and refuses duplicates', async () => {
  const ops = fixture();
  await assert.rejects(register(event, { ...ops, publish: async () => { throw Error('offline'); } }), /offline/);
  assert.equal(ops.readSite().events.length, 1);
  assert.equal(ops.readActions().length, 2);
  await assert.rejects(register({ ...event, prefix: 'other/' }, ops), /ID ya existe/);
  await register(event, ops);
  assert.deepEqual(ops.readActions().map(e => e.active), [true, true]);
  assert.deepEqual(ops.readSite().events.map(e => e.active), [false, true]);
  await assert.rejects(register(event, ops), /ID ya existe/);
});

test('missing access code and historical ID are rejected before reserving the ID', async () => {
  const ops = fixture();
  await assert.rejects(register(event, { ...ops, readSite: () => ({ events: [], hasCode: false }) }), /Falta configurar/);
  await assert.rejects(register(event, { ...ops, hasHistory: async () => true }), /historial/);
  assert.equal(ops.readActions().length, 1);
});
