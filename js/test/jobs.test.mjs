import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { APITimeoutError, JobFailedError, NotFoundError, Vekol, VekolError } from '../dist/esm/index.js';
import { KEY, ok, startStub } from './stub.mjs';

let stub;
const client = (extra = {}) => new Vekol({ apiKey: KEY, baseURL: stub.url, ...extra });
before(async () => (stub = await startStub()));
after(() => stub.close());
const route = (name, fn) => (stub.routes[name] = fn);
const job = (extra = {}) => ({ id: 'j1', status: 'queued', stage: 'queued', progress: 0, language: 'auto', durationSeconds: 61, credits: 16, speakers: false, error: null, tracks: [], ...extra });

test('subtitles: a small file goes up in one multipart request', async () => {
  route('POST /v1/subtitles', ({ req, body, json }) => {
    const text = body.toString('latin1');
    assert.match(req.headers['content-type'], /^multipart\/form-data/);
    assert.match(text, /name="file"; filename="talk.mp4"/);
    assert.match(text, /name="language"\r\n\r\nckb/);
    assert.match(text, /name="translate"\r\n\r\nen,ar/);
    assert.match(text, /name="speakers"\r\n\r\ntrue/);
    json(202, ok(job(), 'Subtitles started'), { 'X-Vekol-Credits-Charged': '16', 'X-Vekol-Credits-Balance': '84' });
  });
  const progress = [];
  const out = await client().subtitles.create(new Uint8Array(1000), {
    filename: 'talk.mp4',
    language: 'ckb',
    translate: ['en', 'ar'],
    speakers: true,
    onProgress: (p) => progress.push(p.loaded),
  });
  assert.equal(out.id, 'j1');
  assert.deepEqual([out.creditsCharged, out.creditsBalance], [16, 84]);
  assert.deepEqual(progress, [1000]);
  await assert.rejects(() => client().subtitles.create(new Uint8Array(10)), /extension/);
});

test('chunked upload: start → pieces in order → create with the upload id', async () => {
  const total = 20 * 1024 * 1024 + 123; // three pieces: 8 MB, 8 MB, 4 MB + 123
  const data = new Uint8Array(total);
  for (let i = 0; i < total; i += 4099) data[i] = i % 251;
  const order = [];
  let stored = Buffer.alloc(0);
  let failedOnce = false;
  route('POST /v1/dub/uploads', ({ body, json }) => {
    order.push('start');
    assert.deepEqual(JSON.parse(body), { name: 'film.mov', size: total });
    json(200, ok({ uploadId: 'up1', chunkSize: 8 * 1024 * 1024 }));
  });
  route('POST /v1/dub/uploads/up1/chunk', ({ req, url, body, json }) => {
    assert.equal(req.headers['content-type'], 'application/octet-stream');
    const offset = Number(url.searchParams.get('offset'));
    order.push(`chunk@${offset}:${body.length}`);
    if (offset === 8 * 1024 * 1024 && !failedOnce) {
      failedOnce = true; // stored, but the answer is lost → the SDK sends the piece again
      stored = Buffer.concat([stored, body]);
      return json(502, { success: false, message: 'bad gateway' });
    }
    if (offset + body.length <= stored.length) return json(200, ok({ received: stored.length })); // a repeat
    assert.equal(offset, stored.length, 'pieces arrive in order');
    stored = Buffer.concat([stored, body]);
    json(200, ok({ received: stored.length }));
  });
  route('POST /v1/dub', ({ body, json }) => {
    order.push('create');
    const text = body.toString('latin1');
    assert.match(text, /name="uploadId"\r\n\r\nup1/);
    assert.match(text, /name="target"\r\n\r\nckb/);
    assert.match(text, /name="rightsAccepted"\r\n\r\ntrue/);
    assert.match(text, /name="voice"\r\n\r\nnative/);
    assert.doesNotMatch(text, /name="file"/);
    json(201, ok({ id: 'd1', status: 'queued', credits: 40, fileUrl: null }), { 'X-Vekol-Credits-Charged': '40', 'X-Vekol-Credits-Balance': '60' });
  });
  const progress = [];
  const out = await client().dub.create(new Blob([data]), {
    filename: 'film.mov',
    target: 'ckb',
    voice: 'native',
    rightsAccepted: true,
    chunked: true,
    onProgress: (p) => progress.push(p.loaded),
  });
  const MB8 = 8 * 1024 * 1024;
  assert.deepEqual(order, ['start', `chunk@0:${MB8}`, `chunk@${MB8}:${MB8}`, `chunk@${MB8}:${MB8}`, `chunk@${2 * MB8}:${total - 2 * MB8}`, 'create']);
  assert.ok(stored.equals(Buffer.from(data)), 'the server holds exactly the file');
  assert.deepEqual(progress, [0, MB8, 2 * MB8, total, total]);
  assert.deepEqual([out.id, out.creditsCharged], ['d1', 40]);
});

test('chunked upload from a path reads the file piece by piece; an out-of-step server stops it', async () => {
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = `${mkdtempSync(`${tmpdir()}/vekol-js-`)}/a.wav`;
  writeFileSync(path, Buffer.alloc(9 * 1024 * 1024, 7));
  const sizes = [];
  route('POST /v1/subtitles/uploads', ({ json }) => json(200, ok({ uploadId: 'up2', chunkSize: 8 * 1024 * 1024 })));
  route('POST /v1/subtitles/uploads/up2/chunk', ({ url, body, json }) => {
    sizes.push(body.length);
    json(200, ok({ received: Number(url.searchParams.get('offset')) + body.length }));
  });
  route('POST /v1/subtitles', ({ json }) => json(202, ok(job())));
  await client().subtitles.create(path, { chunked: true });
  assert.deepEqual(sizes, [8 * 1024 * 1024, 1024 * 1024]);

  route('POST /v1/subtitles/uploads/up2/chunk', ({ json }) => json(200, ok({ received: 0 })));
  await assert.rejects(() => client().subtitles.create(path, { chunked: true }), /out of step/);
});

test('dub.create insists on target and rightsAccepted before anything is sent', async () => {
  const before = stub.requests.length;
  await assert.rejects(() => client().dub.create(new Uint8Array(4), { filename: 'a.mp4', rightsAccepted: true }), /target/);
  await assert.rejects(() => client().dub.create(new Uint8Array(4), { filename: 'a.mp4', target: 'ckb' }), /rightsAccepted/);
  await assert.rejects(() => client().dub.create(new Uint8Array(4), { filename: 'a.mp4', target: 'ckb', rightsAccepted: 'yes' }), /rightsAccepted/);
  assert.equal(stub.requests.length, before);
});

test('subtitles: get, list, tracks in every format, translate, delete', async () => {
  route('GET /v1/subtitles/j1', ({ json }) => json(200, ok(job({ status: 'done' }))));
  route('GET /v1/subtitles', ({ json }) => json(200, ok([job()])));
  route('GET /v1/subtitles/j1/tracks/original', ({ url, res, json }) => {
    const format = url.searchParams.get('format');
    if (format === 'json') return json(200, ok({ language: 'ckb', kind: 'original', speakers: [], cues: [{ start: 0, end: 1.5, text: 'سڵاو' }] }));
    res.writeHead(200, { 'content-type': format === 'srt' ? 'application/x-subrip; charset=utf-8' : 'text/vtt; charset=utf-8' });
    res.end(`${format}:${url.searchParams.get('speakers')}:سڵاو`);
  });
  route('POST /v1/subtitles/j1/translate', ({ body, json }) => {
    assert.deepEqual(JSON.parse(body), { language: 'en' });
    json(202, ok(job({ tracks: [{ language: 'en', kind: 'translation', status: 'pending', lines: 0, error: null }] })), { 'X-Vekol-Credits-Charged': '6', 'X-Vekol-Credits-Balance': '1' });
  });
  route('DELETE /v1/subtitles/j1', ({ json }) => json(200, ok(null, 'Deleted')));
  const c = client();
  assert.equal((await c.subtitles.get('j1')).status, 'done');
  assert.equal((await c.subtitles.list()).length, 1);
  assert.deepEqual((await c.subtitles.track('j1', 'original')).cues, [{ start: 0, end: 1.5, text: 'سڵاو' }]);
  assert.equal(await c.subtitles.track('j1', 'original', { format: 'srt', speakers: true }), 'srt:true:سڵاو');
  assert.equal(await c.subtitles.track('j1', 'original', { format: 'vtt' }), 'vtt:null:سڵاو');
  assert.equal((await c.subtitles.translate('j1', 'en')).creditsCharged, 6);
  assert.equal(await c.subtitles.delete('j1'), undefined);
  await assert.rejects(() => c.subtitles.get('nope'), NotFoundError);
  await assert.rejects(() => c.subtitles.get('..'), /Invalid id/);
  // Ids are percent-encoded: they cannot climb out of their path.
  await c.subtitles.get('../../admin?x=1').catch(() => undefined);
  assert.equal(stub.requests.at(-1).path, '/v1/subtitles/..%2F..%2Fadmin%3Fx%3D1');
});

test('wait(): success, failure and timeout', async () => {
  let looks = 0;
  route('GET /v1/subtitles/w1', ({ json }) => {
    looks++;
    if (looks < 3) return json(200, ok(job({ id: 'w1', status: 'processing', progress: looks * 30 })));
    if (looks === 3) return json(200, ok(job({ id: 'w1', status: 'done', tracks: [{ language: 'en', kind: 'translation', status: 'pending' }] })));
    json(200, ok(job({ id: 'w1', status: 'done', progress: 100, tracks: [{ language: 'en', kind: 'translation', status: 'ready' }] })));
  });
  const seen = [];
  const done = await client().subtitles.wait('w1', { pollIntervalMs: 500, onProgress: (j) => seen.push(j.status) });
  assert.equal(done.progress, 100);
  assert.deepEqual(seen, ['processing', 'processing', 'done', 'done'], 'waits for the pending translation too');

  route('GET /v1/dub/f1', ({ json }) => json(200, ok({ id: 'f1', status: 'failed', error: 'No speech was found' })));
  const err = await client().dub.wait('f1', { pollIntervalMs: 500 }).catch((e) => e);
  assert.ok(err instanceof JobFailedError);
  assert.match(err.message, /No speech was found/);
  assert.equal(err.job.id, 'f1');

  route('GET /v1/dub/slow', ({ json }) => json(200, ok({ id: 'slow', status: 'processing' })));
  const t0 = Date.now();
  await assert.rejects(() => client().dub.wait('slow', { pollIntervalMs: 500, timeoutMs: 1200 }), APITimeoutError);
  assert.ok(Date.now() - t0 < 1500);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const aborted = await client().dub.wait('slow', { signal: controller.signal }).catch((e) => e);
  assert.equal(aborted.name, 'AbortError');
});

test('dub: lines, updateLines (retried only under one key), delete', async () => {
  route('GET /v1/dub/d1/lines', ({ json }) => json(200, ok({ editable: true, revisionsLeft: 9, lines: [{ id: 1, start: 0, end: 2, speaker: 'S1', source: 'Hello', text: 'سڵاو' }] })));
  route('PUT /v1/dub/d1/lines', ({ body, json }) => {
    assert.deepEqual(JSON.parse(body), { edits: [{ id: 1, text: 'سڵاو هاوڕێ' }] });
    json(500, { success: false, message: 'x' });
  });
  route('DELETE /v1/dub/d1', ({ json }) => json(200, ok(null)));
  const c = client();
  assert.equal((await c.dub.lines('d1')).lines[0].text, 'سڵاو');
  const before = stub.count('PUT /v1/dub/d1/lines');
  await assert.rejects(() => c.dub.updateLines('d1', [{ id: 1, text: 'سڵاو هاوڕێ', extra: 'dropped' }]));
  const sent = stub.requests.filter((r) => r.method === 'PUT').slice(before);
  assert.equal(sent.length, 3);
  assert.equal(new Set(sent.map((r) => r.headers['idempotency-key'])).size, 1, 'an edit uses a revision: every retry is the same key');
  await assert.rejects(() => c.dub.updateLines('d1', []), VekolError);
  await c.dub.delete('d1');
});

test('download: only the API host (or downloadHosts); the key goes to the API origin only', async () => {
  const cdn = await startStub({ 'GET /file.mp4': ({ res }) => res.writeHead(200, { 'content-type': 'video/mp4' }).end('CDN') });
  try {
    route('GET /api/dub/d1/file', ({ url, res }) => {
      assert.equal(url.searchParams.get('token'), 'signed');
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': '5' }).end('VIDEO');
    });
    route('GET /v1/dub/d1', ({ json }) => json(200, ok({ id: 'd1', status: 'done', fileUrl: `${stub.url}/api/dub/d1/file?token=signed` })));
    route('GET /v1/dub/d0', ({ json }) => json(200, ok({ id: 'd0', status: 'processing', fileUrl: null })));
    const c = client();
    const file = await c.dub.download('d1');
    assert.equal(Buffer.from(file.data).toString(), 'VIDEO');
    assert.equal(file.contentType, 'video/mp4');
    assert.equal(stub.requests.at(-1).headers.authorization, `Bearer ${KEY}`); // same origin

    const streamed = await c.dub.downloadStream({ fileUrl: `${stub.url}/api/dub/d1/file?token=signed` });
    assert.equal(streamed.size, 5);
    assert.equal(await new Response(streamed.stream).text(), 'VIDEO');

    // A link to any other host is refused before a single byte is requested — whether it
    // came in a job from the server or was passed in by hand.
    const elsewhere = `${cdn.url.replace('127.0.0.1', 'localhost')}/file.mp4`;
    route('GET /v1/dub/evil', ({ json }) => json(200, ok({ id: 'evil', status: 'done', fileUrl: elsewhere })));
    for (const from of ['evil', elsewhere, { fileUrl: elsewhere }, 'https://files.example.com/a.mp4', 'https://169.254.169.254/latest/meta-data', { fileUrl: 'file:///etc/passwd' }, { fileUrl: `https://user:pw@127.0.0.1:${stub.port}/x` }]) {
      await assert.rejects(() => c.dub.download(from), /unexpected host|user name or password/, JSON.stringify(from));
      await assert.rejects(() => c.dub.downloadStream(from), /unexpected host|user name or password/);
    }
    assert.equal(cdn.requests.length, 0);

    // An explicitly allowed extra host works, and never sees the key.
    const allowed = client({ downloadHosts: ['localhost'] });
    const other = await allowed.dub.download(elsewhere);
    assert.equal(Buffer.from(other.data).toString(), 'CDN');
    assert.equal(cdn.requests.length, 1);
    assert.equal(cdn.requests[0].headers.authorization, undefined);
    assert.ok(!JSON.stringify(cdn.requests[0].headers).includes('SECRET'));

    // Plain http is only for a local base URL: a real (https) client refuses it everywhere.
    const real = new Vekol({ apiKey: KEY, downloadHosts: ['localhost', 'files.example.com'] });
    await assert.rejects(() => real.dub.download('http://localhost:9/a.mp4'), /unencrypted/);
    await assert.rejects(() => real.dub.download('http://files.example.com/a.mp4'), /unencrypted/);
    await assert.rejects(() => real.dub.download('http://api.vekol.krd/a.mp4'), /unencrypted/);
    await assert.rejects(() => allowed.dub.download({ fileUrl: 'ftp://localhost/a.mp4' }), /unencrypted/);
    for (const bad of [['https://x.com'], ['x.com/path'], ['x.com:8080'], 'x.com', [7]]) {
      assert.throws(() => client({ downloadHosts: bad }), /downloadHosts/);
    }
    await assert.rejects(() => c.dub.download('d0'), /no file yet/);
  } finally {
    await cdn.close();
  }
});
