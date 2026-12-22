import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import sharp from 'sharp';
import { publish, renderPreview } from './publish.mjs';
import {
  assign,
  publication,
  read,
  table,
  previews,
} from '../../api/dist/gallery/storage.js';
import { handle } from '../../api/dist/gallery/routes.js';
import {
  listMailAttention,
  resendFailedSelection,
} from '../../api/dist/gallery/mailRecovery.js';
import {
  purgeExpiredRateLimits,
  purgeExpiredSelections,
} from '../../api/dist/gallery/retention.js';
import { cleanupPreviews } from './cleanup-previews.mjs';
import { exportRows, restoreRows } from '../../api/dist/gallery/backup.js';

const requireApi = createRequire(
  new URL('../../api/package.json', import.meta.url),
);
const { BlobServiceClient } = requireApi('@azure/storage-blob');
const { TableClient } = requireApi('@azure/data-tables');
const { HttpRequest } = requireApi('@azure/functions');
test('watermark changes central pixels; strips metadata and respects maximum size', async () => {
  for (const [w, h] of [
    [1600, 800],
    [100, 200],
  ]) {
    const original = await sharp({
      create: { width: w, height: h, channels: 3, background: '#777' },
    })
      .withMetadata()
      .jpeg()
      .toBuffer();
    const preview = await renderPreview(original, 0.6);
    const meta = await sharp(preview.data).metadata();
    assert.equal(meta.format, 'webp');
    assert.equal(meta.exif, undefined);
    assert.equal(meta.width, Math.min(w, 1000));
    assert.equal(meta.height, (meta.width * h) / w);
    const stats = await sharp(preview.data)
      .extract({
        left: Math.floor(meta.width * 0.2),
        top: Math.floor(meta.height * 0.4),
        width: Math.floor(meta.width * 0.6),
        height: Math.floor(meta.height * 0.2),
      })
      .stats();
    assert.ok(stats.channels[0].max - stats.channels[0].min > 30);
  }
});

test('zero watermark opacity leaves central pixels visually uniform', async () => {
  const original = await sharp({
    create: { width: 1600, height: 800, channels: 3, background: '#777' },
  })
    .jpeg()
    .toBuffer();
  const preview = await renderPreview(original, 0);
  const meta = await sharp(preview.data).metadata();
  const stats = await sharp(preview.data)
    .extract({
      left: Math.floor(meta.width * 0.2),
      top: Math.floor(meta.height * 0.4),
      width: Math.floor(meta.width * 0.6),
      height: Math.floor(meta.height * 0.2),
    })
    .stats();
  for (const channel of stats.channels.slice(0, 3))
    assert.ok(channel.max - channel.min < 15);
});

test(
  'isolated Azurite: catalog publication, atomic numbering, access and durable selection',
  { timeout: 480000 },
  async (t) => {
    const port = 17000 + Math.floor(Math.random() * 12000);
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(
          new URL(
            './node_modules/azurite/dist/src/azurite.js',
            import.meta.url,
          ),
        ),
        '--inMemoryPersistence',
        '--disableTelemetry',
        '--skipApiVersionCheck',
        '--silent',
        '--blobPort',
        String(port),
        '--queuePort',
        String(port + 1),
        '--tablePort',
        String(port + 2),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    t.after(() => child.kill());
    await Promise.race([
      new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(Error('Azurite startup timeout')),
          60000,
        );
        child.stdout.on('data', (b) => {
          if (String(b).includes('Table service is successfully listening')) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once('exit', () => {
          clearTimeout(timer);
          reject(Error('Azurite stopped'));
        });
      }),
      once(child, 'error').then(([err]) => Promise.reject(err)),
    ]);
    const account = 'devstoreaccount1';
    const cs = `DefaultEndpointsProtocol=http;AccountName=${account};AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;BlobEndpoint=http://127.0.0.1:${port}/${account};TableEndpoint=http://127.0.0.1:${port + 2}/${account}`;
    const source =
      BlobServiceClient.fromConnectionString(cs).getContainerClient(
        'originals',
      );
    const event = {
      id: 'test',
      active: true,
      codeEnv: 'GALLERY_CODE_TEST',
      name: 'Fiesta',
      prefix: 'album/',
      containerUrl: source.url,
      watermarkOpacity: 0.5,
    };
    Object.assign(process.env, {
      AZURE_TABLES_CONNECTION_STRING: cs,
      GALLERY_SOURCE_CONNECTION_STRING: cs,
      GALLERY_BLOB_CONNECTION_STRING: cs,
      GALLERY_PREVIEW_CONTAINER: 'previews',
      GALLERY_EVENTS_JSON: JSON.stringify([event]),
      GALLERY_RATE_TABLE_NAME: 'GalleryLimits',
      GALLERY_TABLE_NAME: 'GalleryData',
      GALLERY_CODE_TEST: 'ficticio',
      GALLERY_SESSION_SECRET: 'x'.repeat(40),
      GALLERY_ORIGIN: 'http://localhost',
    });
    delete process.env.GALLERY_EMAIL_CONNECTION_STRING;
    await Promise.all([
      table().createTable(),
      TableClient.fromConnectionString(cs, 'GalleryLimits', {
        allowInsecureConnection: true,
      }).createTable(),
      previews().create(),
      source.create(),
    ]);
    const backupSource = TableClient.fromConnectionString(cs, 'BackupSource', {
      allowInsecureConnection: true,
    });
    const backupTarget = TableClient.fromConnectionString(cs, 'BackupTarget', {
      allowInsecureConnection: true,
    });
    await Promise.all([backupSource.createTable(), backupTarget.createTable()]);
    await backupSource.createEntity({
      partitionKey: 'evento',
      rowKey: 'number:1',
      number: 1,
      ready: true,
      path: 'album/foto.jpg',
    });
    const backupLines = [];
    assert.equal(
      await exportRows(backupSource, (line) => backupLines.push(line)),
      1,
    );
    assert.equal(await restoreRows(backupTarget, backupLines), 1);
    const restored = await backupTarget.getEntity('evento', 'number:1');
    assert.equal(restored.number, 1);
    assert.equal(restored.ready, true);
    assert.equal(restored.path, 'album/foto.jpg');
    const concurrent = await Promise.all(
      ['a', 'b', 'a', 'c', 'd', 'b'].map((path) =>
        assign(table(), 'race', path),
      ),
    );
    assert.equal(new Set(concurrent).size, 4);
    assert.equal(concurrent[0], concurrent[2]);
    assert.equal(concurrent[1], concurrent[5]);
    let cookie = '';
    const call = (action, body, key, ev = 'test', extraHeaders = {}) =>
      handle(
        action,
        new HttpRequest({
          url: 'http://localhost/api/galleries/' + ev,
          method: body ? 'POST' : 'GET',
          params: { eventId: ev },
          headers: {
            origin: 'http://localhost',
            cookie,
            'content-type': 'application/json',
            ...(key && { 'idempotency-key': key }),
            ...extraHeaders,
          },
          ...(body && { body: { string: JSON.stringify(body) } }),
        }),
      );
    assert.equal((await call('photos')).status, 401);
    assert.equal((await call('session', { code: 'bad' })).status, 401);
    const login = await call('session', { code: 'ficticio' });
    assert.equal(login.status, 200);
    cookie = `pt_gallery=${login.cookies[0].value}`;
    const secondLogin = await call('session', { code: 'ficticio' });
    assert.notEqual(secondLogin.cookies[0].value, login.cookies[0].value);
    assert.equal((await call('info')).jsonBody.authenticated, true);
    const originalCookie = cookie;
    cookie += 'tampered';
    assert.equal((await call('photos')).status, 401);
    cookie = originalCookie;
    process.env.GALLERY_EVENTS_JSON = JSON.stringify([
      event,
      { ...event, id: 'other' },
    ]);
    assert.equal(
      (await call('photos', undefined, undefined, 'other')).status,
      401,
    );
    process.env.GALLERY_CODE_TEST = 'rotated';
    assert.equal((await call('photos')).status, 401);
    process.env.GALLERY_CODE_TEST = 'ficticio';
    assert.equal((await call('photos')).jsonBody.preparing, true);
    await publish(event);
    assert.equal((await call('photos')).jsonBody.total, 0);
    const sample = await sharp({
      create: { width: 64, height: 48, channels: 3, background: '#785' },
    })
      .jpeg()
      .toBuffer();
    const count = process.env.GALLERY_LARGE_TEST === 'true' ? 1001 : 5;
    await source
      .getBlockBlobClient('album/0000-fête #.JPEG')
      .uploadData(sample);
    const publishers = await Promise.allSettled([
      publish(event),
      publish(event),
    ]);
    assert.ok(publishers.some((p) => p.status === 'fulfilled'));
    assert.equal((await call('photos')).jsonBody.items[0].number, 1);
    const staleEvent = { ...event, id: 'stale', prefix: 'stale/' };
    await source.getBlockBlobClient('stale/a.jpg').uploadData(sample);
    await assert.rejects(
      publish(staleEvent, {
        beforeCommit: async () => {
          await source.getBlockBlobClient('stale/b.jpg').uploadData(sample);
          await publish(staleEvent);
        },
      }),
      (error) => error.name === 'PublicationSuperseded',
    );
    const stalePointer = await publication(staleEvent.id);
    assert.equal((await read(previews(), stalePointer.key)).total, 2);
    await source.getBlockBlobClient('stale/c.jpg').uploadData(sample);
    await assert.rejects(
      publish(staleEvent, {
        beforeCommit: async () => {
          throw Error('simulated interruption');
        },
      }),
    );
    assert.equal((await publication(staleEvent.id)).key, stalePointer.key);
    await publish(staleEvent);
    assert.equal(
      (await read(previews(), (await publication(staleEvent.id)).key)).total,
      3,
    );
    for (let i = 0; i < count; i += 16)
      await Promise.all(
        Array.from({ length: Math.min(16, count - i) }, (_, n) =>
          source
            .getBlockBlobClient(
              `album/${String(n + i).padStart(4, '0')}-fête #.JPEG`,
            )
            .uploadData(sample),
        ),
      );
    await source.getBlockBlobClient('album/notes.txt').uploadData(sample);
    await publish(event);
    const pointer = await publication(event.id);
    await assert.rejects(
      publish({ ...event, containerUrl: source.url + '-missing' }),
    );
    assert.equal((await publication(event.id)).key, pointer.key);
    const page = (await call('photos')).jsonBody;
    assert.equal(page.total, count);
    assert.equal(page.items.length, Math.min(48, count));
    assert.ok(!JSON.stringify(page).includes('originals'));
    assert.equal((await fetch(page.items[0].url)).status, 200);
    await publish(event);
    assert.equal((await publication(event.id)).etag, pointer.etag);
    const manifest = await read(previews(), pointer.key);
    const first = (await read(previews(), manifest.pages[0].key))[0];
    const payload = {
      first: 'María',
      last: 'Prueba',
      phone: '099 123 456',
      email: 'test@example.test',
      deliveryFormat: 'digital',
      numbers: Array.from({ length: count }, (_, i) => count - i),
    };
    const key = randomUUID();
    const missingFormat = { ...payload };
    delete missingFormat.deliveryFormat;
    assert.equal(
      (await call('selections', missingFormat, randomUUID())).status,
      400,
    );
    assert.equal(
      (
        await call(
          'selections',
          { ...payload, deliveryFormat: 'print' },
          randomUUID(),
        )
      ).status,
      400,
    );
    const responses = await Promise.all([
      call('selections', payload, key),
      call('selections', payload, key),
    ]);
    assert.deepEqual(
      responses.map((r) => r.status),
      [200, 200],
    );
    assert.equal(
      (
        await call(
          'selections',
          { ...payload, deliveryFormat: 'printed' },
          key,
        )
      ).status,
      409,
    );
    const receipt = responses[0].jsonBody;
    assert.equal(receipt.reference, responses[1].jsonBody.reference);
    assert.equal(receipt.count, count);
    const row = await table().getEntity(event.id, 'selection:' + key);
    assert.equal(row.ready, true);
    assert.equal(row.mail, 'failed');
    assert.equal(row.errorCode, 'email_configuration');
    assert.equal(row.mailAttempts, 1);
    assert.equal(row.deliveryFormat, 'digital');
    const details = [];
    for await (const chunk of table().listEntities({
      queryOptions: { filter: `PartitionKey eq '${receipt.reference}'` },
    }))
      details.push(...JSON.parse(chunk.items));
    assert.equal(details.length, count);
    assert.deepEqual(details[0], [1, first.path]);
    const attention = await listMailAttention(event.id, table());
    assert.equal(attention.length, 1);
    assert.equal(attention[0].mail, 'failed');
    assert.equal('email' in attention[0], false);
    const sent = [];
    const send = async (mail, operationId) => {
      sent.push({ mail, operationId });
      return { state: 'accepted', providerId: operationId, errorCode: '' };
    };
    const recovered = await resendFailedSelection(event, key, {
      db: table(),
      send,
    });
    assert.equal(recovered.state, 'accepted');
    assert.equal(recovered.recorded, true);
    assert.equal(sent.length, 1);
    assert.notEqual(sent[0].operationId, receipt.reference);
    assert.ok(sent[0].mail.content.plainText.includes('- #0001'));
    assert.ok(sent[0].mail.content.plainText.includes(first.path));
    assert.ok(
      sent[0].mail.content.plainText.includes('Formato de entrega: Digitales'),
    );
    const recoveredRow = await table().getEntity(event.id, 'selection:' + key);
    assert.equal(recoveredRow.mail, 'accepted');
    assert.equal(recoveredRow.mailAttempts, 2);
    const legacyReference = randomUUID(),
      legacyKey = randomUUID();
    for await (const chunk of table().listEntities({
      queryOptions: { filter: `PartitionKey eq '${receipt.reference}'` },
    }))
      await table().createEntity({
        partitionKey: legacyReference,
        rowKey: chunk.rowKey,
        items: chunk.items,
      });
    await table().createEntity({
      partitionKey: event.id,
      rowKey: 'selection:' + legacyKey,
      reference: legacyReference,
      hash: 'legacy',
      created: row.created,
      count,
      index: row.index,
      ready: true,
      mail: 'failed',
      mailAttempts: 1,
      first: 'María',
      last: 'Prueba',
      email: 'test@example.test',
      phone: '+59899123456',
    });
    const legacyRecovery = await resendFailedSelection(event, legacyKey, {
      db: table(),
      send,
    });
    assert.equal(legacyRecovery.state, 'accepted');
    assert.equal(sent.length, 2);
    assert.ok(
      sent[1].mail.content.plainText.includes(
        'Formato de entrega: No especificado',
      ),
    );
    await table().deleteEntity(event.id, 'selection:' + legacyKey);
    for await (const chunk of table().listEntities({
      queryOptions: { filter: `PartitionKey eq '${legacyReference}'` },
    }))
      await table().deleteEntity(legacyReference, chunk.rowKey);
    await assert.rejects(
      resendFailedSelection(event, key, { db: table(), send }),
      /fallo confirmado/,
    );
    await table().updateEntity(
      {
        partitionKey: event.id,
        rowKey: 'selection:' + key,
        mail: 'failed',
        errorCode: 'test_failure',
      },
      'Merge',
    );
    const concurrentSends = [];
    const concurrentSend = async (mail, operationId) => {
      concurrentSends.push(operationId);
      return { state: 'accepted', providerId: operationId, errorCode: '' };
    };
    const recoveryRace = await Promise.allSettled([
      resendFailedSelection(event, key, { db: table(), send: concurrentSend }),
      resendFailedSelection(event, key, { db: table(), send: concurrentSend }),
    ]);
    assert.equal(concurrentSends.length, 1);
    assert.equal(
      recoveryRace.filter((result) => result.status === 'fulfilled').length,
      1,
    );
    await table().updateEntity(
      {
        partitionKey: event.id,
        rowKey: 'selection:' + key,
        mail: 'uncertain',
      },
      'Merge',
    );
    await assert.rejects(
      resendFailedSelection(event, key, {
        db: table(),
        send: concurrentSend,
      }),
      /fallo confirmado/,
    );
    assert.equal(concurrentSends.length, 1);
    await source.getBlockBlobClient(first.path).delete();
    await source.getBlockBlobClient('album/new.png').uploadData(sample);
    await publish(event);
    assert.equal(
      (await call('selections', payload, key)).jsonBody.reference,
      receipt.reference,
    );
    assert.equal((await call('selections', payload, randomUUID())).status, 409);
    const resolved = (await call('resolve', { numbers: [1, 2, count + 1] }))
      .jsonBody.items;
    assert.deepEqual(
      resolved.map((p) => p.number),
      [2, count + 1],
    );
    process.env.GALLERY_TRUST_SWA_IP = 'true';
    process.env.RSVP_INGRESS = 'managed-swa';
    const forwarded = (ip) => ({
      'x-forwarded-for': `${ip}:5500, 20.205.82.199:46830`,
    });
    const concurrentClients = await Promise.all([
      ...Array.from({ length: 12 }, () =>
        call('session', { code: 'bad' }, undefined, undefined, forwarded('203.0.113.10')),
      ),
      ...Array.from({ length: 8 }, () =>
        call('session', { code: 'bad' }, undefined, undefined, forwarded('203.0.113.11')),
      ),
    ]);
    assert.ok(
      concurrentClients.slice(0, 12).some((response) => response.status === 429),
    );
    assert.ok(
      concurrentClients.slice(12).every((response) => response.status === 401),
    );
    await table().updateEntity(
      {
        partitionKey: event.id,
        rowKey: 'selection:' + key,
        created: '2000-01-01T00:00:00.000Z',
      },
      'Merge',
    );
    const drySelections = await purgeExpiredSelections(
      table(),
      [event.id],
      new Date(),
      false,
    );
    assert.equal(drySelections.selectionCandidates, 1);
    assert.ok(drySelections.detailCandidates > 0);
    assert.equal(drySelections.selectionsDeleted, 0);
    await table().getEntity(event.id, 'selection:' + key);
    const purgedSelections = await purgeExpiredSelections(
      table(),
      [event.id],
      new Date(),
      true,
    );
    assert.equal(purgedSelections.selectionsDeleted, 1);
    assert.equal(purgedSelections.detailsDeleted, drySelections.detailCandidates);
    assert.equal(purgedSelections.errors, 0);
    await assert.rejects(table().getEntity(event.id, 'selection:' + key));
    let remainingDetails = 0;
    for await (const unused of table().listEntities({
      queryOptions: { filter: `PartitionKey eq '${receipt.reference}'` },
    }))
      remainingDetails += 1;
    assert.equal(remainingDetails, 0);
    assert.ok(await table().getEntity(event.id, 'counter'));
    assert.ok(await table().getEntity(event.id, 'number:1'));
    assert.ok((await table().getEntity(event.id, 'published')).key);
    const limits = TableClient.fromConnectionString(cs, 'GalleryLimits', {
      allowInsecureConnection: true,
    });
    const expired = '2000-01-01T00:00:00.000Z';
    await limits.createEntity({
      partitionKey: 'gallery:test',
      rowKey: 'retention-expired',
      count: 1,
      windowStartedAt: expired,
      expiresAt: expired,
    });
    await limits.createEntity({
      partitionKey: 'other',
      rowKey: 'retention-expired',
      count: 1,
      windowStartedAt: expired,
      expiresAt: expired,
    });
    const dryRates = await purgeExpiredRateLimits(
      limits,
      [event.id],
      new Date(),
      false,
    );
    assert.ok(dryRates.candidates >= 1);
    await limits.getEntity('gallery:test', 'retention-expired');
    const purgedRates = await purgeExpiredRateLimits(
      limits,
      [event.id],
      new Date(),
      true,
    );
    assert.ok(purgedRates.deleted >= 1);
    assert.equal(purgedRates.errors, 0);
    await assert.rejects(limits.getEntity('gallery:test', 'retention-expired'));
    assert.ok(await limits.getEntity('other', 'retention-expired'));
    const finalPointer = await publication(event.id);
    const finalIndex = await read(previews(), finalPointer.key);
    const liveEntry = (await read(previews(), finalIndex.pages[0].key))[0];
    const orphan = previews().getBlockBlobClient(
      `${event.id}/preview/orphan-cleanup.webp`,
    );
    await orphan.uploadData(sample);
    const cleanupCutoff = new Date(Date.now() + 60_000);
    const dryCleanup = await cleanupPreviews(event.id, {
      cutoff: cleanupCutoff,
      confirmDelete: false,
    });
    assert.ok(dryCleanup.candidates >= 1);
    assert.equal(dryCleanup.deleted, 0);
    await orphan.getProperties();
    const cleanupResult = await cleanupPreviews(event.id, {
      cutoff: cleanupCutoff,
      confirmDelete: true,
    });
    assert.ok(cleanupResult.deleted >= 1);
    assert.equal(cleanupResult.errors, 0);
    await assert.rejects(orphan.getProperties());
    await previews().getBlockBlobClient(liveEntry.blob).getProperties();
    await previews().getBlockBlobClient(finalPointer.key).getProperties();
    process.env.GALLERY_EVENTS_JSON = JSON.stringify([
      { ...event, active: false },
    ]);
    assert.equal((await call('photos')).status, 404);
  },
);
