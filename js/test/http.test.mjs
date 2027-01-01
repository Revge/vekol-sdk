import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import net from 'node:net';
import { after, before, test } from 'node:test';
import util from 'node:util';

import {
  APIConnectionError,
  APITimeoutError,
  AuthenticationError,
  BadRequestError,
  EngineWarmingError,
  IdempotencyError,
  InsufficientCreditsError,
  MaxCreditsExceededError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  ServerError,
  Vekol,
  VekolError,
  VOICES,
} from '../dist/esm/index.js';
import { KEY, ok, startStub } from './stub.mjs';

let stub;
const client = (extra = {}) => new Vekol({ apiKey: KEY, baseURL: stub.url, ...extra });
before(async () => (stub = await startStub()));
after(() => stub.close());
const route = (name, fn) => (stub.routes[name] = fn);

test('JSON envelope is unwrapped and the credit headers are read', async () => {
  route('POST /v1/translate', ({ req, body, json }) => {
    assert.equal(req.headers.authorization, `Bearer ${KEY}`);
    assert.deepEqual(JSON.parse(body), { text: 'Hello', target: 'ckb' });
    json(200, ok({ result: 'سڵاو' }), { 'X-Vekol-Credits-Charged': '1', 'X-Vekol-Credits-Balance': '4999' });
  });
  const out = await client().translate({ text: 'Hello', target: 'ckb' });
  assert.deepEqual(out, { result: 'سڵاو', replayed: false, creditsCharged: 1, creditsBalance: 4999 });
});

test('spell and grammar send text; missing headers give null credits', async () => {
  route('POST /v1/spell', ({ json }) => json(200, ok({ result: 'a' })));
  route('POST /v1/grammar', ({ json }) => json(200, ok({ result: 'b' })));
  assert.deepEqual(await client().spell('x'), { result: 'a', replayed: false, creditsCharged: null, creditsBalance: null });
  assert.equal((await client().grammar('x')).result, 'b');
  await assert.rejects(() => client().spell('  '), VekolError);
});

test('a 200 that is not the envelope is an error', async () => {
  route('POST /v1/spell', ({ json }) => json(200, { success: false, message: 'odd' }));
  await assert.rejects(() => client().spell('x'), /unexpected shape/);
  route('POST /v1/spell', ({ res }) => res.end('<html>'));
  await assert.rejects(() => client().spell('x'), /not JSON/);
});

test('every status maps to its error class', async () => {
  const cases = [
    [400, BadRequestError],
    [401, AuthenticationError],
    [402, InsufficientCreditsError],
    [403, PermissionDeniedError],
    [404, NotFoundError],
    [413, BadRequestError],
    [429, RateLimitError],
    [500, ServerError],
    [503, ServerError],
  ];
  for (const [status, Class] of cases) {
    route('POST /v1/grammar', ({ json }) =>
      json(status, { success: false, message: `m${status}`, errorCode: `E${status}` }, status === 429 ? { 'Retry-After': '7' } : {}),
    );
    const err = await client({ maxRetries: 0 }).grammar('x').catch((e) => e);
    assert.ok(err instanceof Class, `${status} → ${Class.name}, got ${err?.name}`);
    assert.ok(err instanceof VekolError);
    assert.equal(err.status, status);
    assert.equal(err.message, `m${status}`);
    assert.equal(err.code, `E${status}`);
    if (status === 429) assert.equal(err.retryAfter, 7);
  }
  route('POST /v1/grammar', ({ json }) => json(503, { success: false, warming: true, message: 'warming' }));
  const err = await client({ warmingMaxWaitMs: 0 }).grammar('x').catch((e) => e);
  assert.ok(err instanceof EngineWarmingError);
});

test('TTS returns the audio with its metadata', async () => {
  route('POST /v1/tts', ({ res, body }) => {
    assert.deepEqual(JSON.parse(body), { text: 'سڵاو', voice: '42', speed: 1.2 });
    res.writeHead(200, { 'content-type': 'audio/wav', 'X-Duration-Ms': '812', 'X-Vekol-Credits-Charged': '1', 'X-Vekol-Credits-Balance': '10' });
    res.end(Buffer.from('RIFFdata'));
  });
  const out = await client().tts.create({ text: 'سڵاو', voice: 42, speed: 1.2 });
  assert.equal(Buffer.from(out.audio).toString(), 'RIFFdata');
  assert.deepEqual([out.contentType, out.durationMs, out.creditsCharged, out.creditsBalance], ['audio/wav', 812, 1, 10]);
});

test('streaming TTS hands the chunks over as they come', async () => {
  route('POST /v1/tts/stream', async ({ res, body }) => {
    assert.equal(JSON.parse(body).format, 'pcm');
    res.writeHead(200, { 'content-type': 'audio/pcm;rate=24000;channels=1', 'X-Vekol-Sample-Rate': '24000', 'X-Vekol-Credits-Charged': '2', 'X-Vekol-Credits-Balance': '8' });
    for (const part of ['one', 'two', 'three']) {
      res.write(part);
      await new Promise((r) => setTimeout(r, 40));
    }
    res.end();
  });
  const out = await client().tts.stream({ text: 'hello', format: 'pcm' });
  assert.deepEqual([out.sampleRate, out.creditsCharged, out.contentType], [24000, 2, 'audio/pcm;rate=24000;channels=1']);
  const parts = [];
  for await (const chunk of out.stream) parts.push(Buffer.from(chunk).toString());
  assert.equal(parts.join(''), 'onetwothree');
  assert.ok(parts.length >= 2, 'arrived in pieces');
});

test('a stream cut midway throws APIConnectionError and is never restarted; an error before the first byte is a normal error', async () => {
  route('POST /v1/tts/stream', ({ res }) => {
    res.writeHead(200, { 'content-type': 'audio/mpeg' });
    res.write('part');
    setTimeout(() => res.destroy(), 30);
  });
  const out = await client().tts.stream({ text: 'hello' });
  await assert.rejects(async () => {
    for await (const _ of out.stream) void _;
  }, APIConnectionError);

  assert.equal(stub.count('POST /v1/tts/stream'), 2, 'the broken stream was not asked for again');
  route('POST /v1/tts/stream', ({ json }) => json(500, { success: false, message: 'boom' }));
  await assert.rejects(() => client({ maxRetries: 0 }).tts.stream({ text: 'hello' }), ServerError);
});

test('retry: 429 is retried and Retry-After is honoured', async () => {
  const times = [];
  route('POST /v1/translate', ({ json }) => {
    times.push(Date.now());
    if (times.length === 1) return json(429, { success: false, message: 'slow down' }, { 'Retry-After': '1' });
    json(200, ok({ result: 'ok' }));
  });
  const started = stub.count('POST /v1/translate');
  const out = await client().translate({ text: 'a', target: 'en' });
  assert.equal(out.result, 'ok');
  assert.equal(stub.count('POST /v1/translate') - started, 2);
  assert.ok(times.at(-1) - times.at(-2) >= 950, 'waited the asked second');
});

test('retry: a 429 asking for a very long wait goes straight to the caller', async () => {
  route('POST /v1/ocr', ({ json }) => json(429, { success: false, message: 'later' }, { 'Retry-After': '600' }));
  const before = stub.count('POST /v1/ocr');
  const err = await client().ocr(new Uint8Array([0x89, 0x50, 0x4e, 0x47])).catch((e) => e);
  assert.ok(err instanceof RateLimitError);
  assert.equal(err.retryAfter, 600);
  assert.equal(stub.count('POST /v1/ocr') - before, 1);
});

test('retry: engine warming is waited out, within its own time limit', async () => {
  let hits = 0;
  route('POST /v1/tts', ({ res, json }) => {
    if (++hits <= 3) return json(503, { success: false, warming: true, message: 'warming' }, { 'Retry-After': '0' });
    res.writeHead(200, { 'content-type': 'audio/wav' });
    res.end('ok');
  });
  // More warming answers than maxRetries: they do not count against it.
  const out = await client({ maxRetries: 1 }).tts.create({ text: 'a' });
  assert.equal(Buffer.from(out.audio).toString(), 'ok');
  assert.equal(hits, 4);

  hits = -100; // warming "forever", no Retry-After: the default 5 s step exceeds a 1 s budget
  route('POST /v1/tts', ({ json }) => json(503, { success: false, warming: true, message: 'warming' }));
  const t0 = Date.now();
  await assert.rejects(() => client({ warmingMaxWaitMs: 1000 }).tts.create({ text: 'a' }), EngineWarmingError);
  assert.ok(Date.now() - t0 < 1000);
});

const keyOf = (r) => r.headers['idempotency-key'];
const last = (name, n) => stub.requests.filter((r) => `${r.method} ${r.path}` === name).slice(-n);

test('idempotency: a charged call is retried after a 5xx, a dropped connection and a timeout — with the same key', async () => {
  let n = 0;
  route('POST /v1/translate', ({ req, json }) => {
    n++;
    if (n === 1) return json(502, { success: false, message: 'bad gateway' });
    if (n === 2) return req.socket.destroy();
    if (n === 3) return void setTimeout(() => json(200, ok({ result: 'too late' })), 500);
    json(200, ok({ result: 'done' }), { 'Idempotent-Replayed': 'true', 'X-Vekol-Credits-Charged': '1', 'X-Vekol-Credits-Balance': '9' });
  });
  const out = await client({ maxRetries: 3 }).translate({ text: 'a', target: 'en', timeoutMs: 250 });
  assert.deepEqual(out, { result: 'done', replayed: true, creditsCharged: 1, creditsBalance: 9 });
  const keys = last('POST /v1/translate', 4).map(keyOf);
  assert.equal(n, 4);
  assert.match(keys[0], /^[A-Za-z0-9_\-:.]{8,128}$/);
  assert.equal(new Set(keys).size, 1, 'one key for every attempt of one call');

  // It stops at maxRetries, and a second call gets a key of its own.
  n = -100;
  route('POST /v1/translate', ({ json }) => json(500, { success: false, message: 'x' }));
  const before = stub.count('POST /v1/translate');
  await assert.rejects(() => client().translate({ text: 'a', target: 'en' }), ServerError);
  assert.equal(stub.count('POST /v1/translate') - before, 3, 'one try + maxRetries (2)');
  const second = last('POST /v1/translate', 3).map(keyOf);
  assert.equal(new Set(second).size, 1);
  assert.notEqual(second[0], keys[0], 'separate calls never share a key');
  await assert.rejects(() => client({ maxRetries: 0 }).translate({ text: 'a', target: 'en' }), ServerError);
  assert.equal(stub.count('POST /v1/translate') - before, 4);
});

test('idempotency: every paid call carries a key; reads, deletes, upload pieces, tokens and previews do not', async () => {
  const seen = {};
  const note = (name, status, data) => route(name, ({ req, res, json }) => {
    (seen[name] ??= []).push(keyOf(req));
    if (name.startsWith('POST /v1/tts')) return res.writeHead(200, { 'content-type': 'audio/wav' }).end('a');
    json(status, ok(data));
  });
  note('POST /v1/tts', 200);
  note('POST /v1/tts/stream', 200);
  note('POST /v1/voices', 201, { id: 1, name: 'n', type: 'design' });
  note('POST /v1/stt', 200, { text: '', durationMs: 0 });
  note('POST /v1/stt/realtime', 200, { text: '', durationMs: 0 });
  note('POST /v1/translate', 200, { result: '' });
  note('POST /v1/spell', 200, { result: '' });
  note('POST /v1/grammar', 200, { result: '' });
  note('POST /v1/ocr', 200, { result: '' });
  note('POST /v1/subtitles', 202, { id: 's' });
  note('POST /v1/subtitles/s/translate', 202, { id: 's' });
  note('POST /v1/dub', 201, { id: 'd' });
  note('PUT /v1/dub/d/lines', 200, { id: 'd' });
  note('GET /v1/dub/d', 200, { id: 'd' });
  note('GET /v1/dub', 200, []);
  note('DELETE /v1/dub/d', 200, null);
  note('GET /v1/subtitles/s', 200, { id: 's' });
  note('DELETE /v1/subtitles/s', 200, null);
  note('POST /v1/stt/stream/token', 200, { token: 't', expiresIn: 60, url: '' });
  note('POST /v1/dub/uploads', 200, { uploadId: 'u', chunkSize: 8 * 1024 * 1024 });
  note('POST /v1/dub/uploads/u/chunk', 200, { received: 4 });
  const c = client();
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  for (let round = 0; round < 2; round++) {
    await c.tts.create({ text: 'a' });
    await (await c.tts.stream({ text: 'a' })).stream.cancel();
    await c.voices.create({ name: 'n' });
    await c.stt.transcribe(bytes);
    await c.stt.realtime(bytes);
    await c.translate({ text: 'a', target: 'en' });
    await c.spell('a');
    await c.grammar('a');
    await c.ocr(bytes);
    await c.subtitles.create(bytes, { filename: 'a.mp4' });
    await c.subtitles.translate('s', 'en');
    await c.dub.create(bytes, { filename: 'a.mp4', target: 'ckb', rightsAccepted: true, chunked: true });
    await c.dub.updateLines('d', [{ id: 1, text: 'x' }]);
    await c.dub.get('d');
    await c.dub.list();
    await c.dub.delete('d');
    await c.subtitles.get('s');
    await c.subtitles.delete('s');
    await c.stt.createStreamToken();
  }
  const keyed = ['POST /v1/tts', 'POST /v1/tts/stream', 'POST /v1/voices', 'POST /v1/stt', 'POST /v1/translate', 'POST /v1/spell', 'POST /v1/grammar', 'POST /v1/ocr', 'POST /v1/subtitles', 'POST /v1/subtitles/s/translate', 'POST /v1/dub', 'PUT /v1/dub/d/lines'];
  assert.equal(Object.keys(seen).length, 21);
  const all = [];
  for (const [name, keys] of Object.entries(seen)) {
    assert.equal(keys.length, 2, name);
    if (keyed.includes(name)) {
      for (const k of keys) assert.match(String(k), /^[A-Za-z0-9_\-:.]{8,128}$/, name);
      all.push(...keys);
    } else assert.deepEqual(keys, [undefined, undefined], name);
  }
  assert.equal(new Set(all).size, 24, 'every call has a key of its own');
});

test('idempotency: your own key is checked and sent; `replayed` tells a stored answer', async () => {
  route('POST /v1/spell', ({ req, json }) => json(200, ok({ result: keyOf(req) }), { 'Idempotent-Replayed': 'true' }));
  const mine = 'order-2026:12.29_A-7';
  const out = await client().spell('a', { idempotencyKey: mine });
  assert.deepEqual([out.result, out.replayed], [mine, true]);
  route('PUT /v1/dub/d/lines', ({ json }) => json(200, ok({ id: 'd', status: 'processing' }), { 'Idempotent-Replayed': 'true' }));
  assert.equal((await client().dub.updateLines('d', [{ id: 1, text: 'x' }], { idempotencyKey: mine })).replayed, true);
  route('POST /v1/tts', ({ res }) => res.writeHead(200, { 'content-type': 'audio/wav' }).end('a'));
  assert.equal((await client().tts.create({ text: 'a' })).replayed, false);
  const before = stub.requests.length;
  for (const bad of ['short', 'x'.repeat(129), 'has space 123', 'slash/12345', 'ünïcödé-key', 'new\nline-123', '', 12345678, null]) {
    await assert.rejects(() => client().spell('a', { idempotencyKey: bad }), /idempotencyKey must be 8–128 characters/, String(bad));
  }
  assert.equal(stub.requests.length, before, 'a bad key is refused before anything is sent');
  await client().dub.get('d', { idempotencyKey: mine }).catch(() => undefined);
  assert.equal(keyOf(stub.requests.at(-1)), undefined, 'a read never carries a key, even when one is passed');
});

test('idempotency: 409 "in progress" is waited out; a wait that is too long ends in a clear error', async () => {
  let n = 0;
  route('POST /v1/grammar', ({ json }) => {
    n++;
    if (n === 1) return void setTimeout(() => json(200, ok({ result: 'slow first try' })), 600); // we give up on it
    if (n <= 4) return json(409, { success: false, message: 'still running', errorCode: 'IDEMPOTENCY_IN_PROGRESS' }, { 'Retry-After': '0' });
    json(200, ok({ result: 'the stored answer' }), { 'Idempotent-Replayed': 'true' });
  });
  // maxRetries 1: the three "in progress" answers do not count against it.
  const out = await client({ maxRetries: 1 }).grammar('x', { timeoutMs: 200 });
  assert.deepEqual([out.result, out.replayed, n], ['the stored answer', true, 5]);
  assert.equal(new Set(last('POST /v1/grammar', 5).map(keyOf)).size, 1);

  route('POST /v1/grammar', ({ json }) => json(409, { success: false, message: 'still running', errorCode: 'IDEMPOTENCY_IN_PROGRESS' }, { 'Retry-After': '5' }));
  const t0 = Date.now();
  const err = await client({ idempotencyMaxWaitMs: 1200 }).grammar('x', { idempotencyKey: 'my-own-key-1' }).catch((e) => e);
  assert.ok(err instanceof IdempotencyError);
  assert.deepEqual([err.status, err.code, err.retryAfter], [409, 'IDEMPOTENCY_IN_PROGRESS', 5]);
  assert.match(err.message, /still running on the server.*ask again later with the same key/s);
  assert.ok(Date.now() - t0 < 1000, 'a 5 s wait does not fit in 1.2 s: thrown at once');
});

test('idempotency: a reused key (422) and a lost audio answer (409 not replayable) are their own errors, never retried', async () => {
  route('POST /v1/tts', ({ json }) => json(422, { success: false, message: 'This key was used for another request', errorCode: 'IDEMPOTENCY_KEY_REUSED' }));
  let before = stub.count('POST /v1/tts');
  const reused = await client().tts.create({ text: 'a', idempotencyKey: 'same-key-again' }).catch((e) => e);
  assert.ok(reused instanceof IdempotencyError && reused instanceof VekolError && !(reused instanceof BadRequestError));
  assert.deepEqual([reused.status, reused.code], [422, 'IDEMPOTENCY_KEY_REUSED']);
  assert.equal(stub.count('POST /v1/tts') - before, 1);

  // The usual way to meet "not replayable": the first attempt finished on the server (and was
  // charged) but its audio never arrived; the automatic retry with the same key is told so.
  let n = 0;
  const keys = [];
  route('POST /v1/tts', ({ req, json }) => {
    keys.push(keyOf(req));
    if (++n === 1) return req.socket.destroy();
    json(409, { success: false, message: 'Already completed', errorCode: 'IDEMPOTENCY_NOT_REPLAYABLE' });
  });
  const lost = await client().tts.create({ text: 'a' }).catch((e) => e);
  assert.ok(lost instanceof IdempotencyError);
  assert.deepEqual([lost.status, lost.code, lost.retryAfter], [409, 'IDEMPOTENCY_NOT_REPLAYABLE', undefined]);
  assert.match(lost.message, /first attempt.*completed.*was charged.*audio.*lost.*Nothing was charged now.*new request/s);
  assert.deepEqual([n, keys[0] === keys[1]], [2, true], 'one retry with the same key, then no more');

  n = 0;
  route('POST /v1/tts/stream', ({ json }) => (++n === 1 ? json(504, { success: false, message: 'gateway timeout' }) : json(409, { success: false, message: 'x', errorCode: 'IDEMPOTENCY_NOT_REPLAYABLE' })));
  const stream = await client().tts.stream({ text: 'a' }).catch((e) => e);
  assert.ok(stream instanceof IdempotencyError && stream.code === 'IDEMPOTENCY_NOT_REPLAYABLE');
  assert.equal(n, 2);

  // A 409 / 422 that is not about idempotency stays a BadRequestError.
  route('POST /v1/tts', ({ json }) => json(409, { success: false, message: 'conflict', errorCode: 'CONFLICT' }));
  const plain = await client().tts.create({ text: 'a' }).catch((e) => e);
  assert.ok(plain instanceof BadRequestError && !(plain instanceof IdempotencyError));
});

test('idempotency: streaming TTS is retried before its first byte, with the same key', async () => {
  let n = 0;
  route('POST /v1/tts/stream', ({ res, json }) => {
    if (++n === 1) return json(502, { success: false, message: 'bad gateway' });
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'Idempotent-Replayed': 'true' }).end('audio');
  });
  const out = await client().tts.stream({ text: 'hello' });
  assert.equal(await new Response(out.stream).text(), 'audio');
  assert.equal(out.replayed, true);
  assert.equal(new Set(last('POST /v1/tts/stream', 2).map(keyOf)).size, 1);
});

test('idempotency: an upload is retried with the very same bytes; a one-shot source is sent once', async () => {
  const bodies = [];
  const flaky = () => {
    let n = 0;
    return ({ body, json }) => {
      bodies.push(body);
      if (++n === 1) return json(502, { success: false, message: 'bad gateway' });
      json(200, ok({ text: 'ok', durationMs: 1, id: 'j' }));
    };
  };
  const wav = Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVEfmt '), Buffer.alloc(3000, 7)]);
  route('POST /v1/stt', flaky());
  assert.equal((await client().stt.transcribe(new Uint8Array(wav))).text, 'ok');
  const strip = (b) => b.toString('latin1').replace(/-{2,}[\w-]*boundary[\w-]*/gi, '');
  assert.equal(bodies.length, 2);
  assert.ok(bodies[0].includes(wav) && bodies[1].includes(wav), 'both attempts carry the whole file');
  assert.equal(strip(bodies[0]).length, strip(bodies[1]).length);
  assert.equal(new Set(last('POST /v1/stt', 2).map(keyOf)).size, 1);

  // A source that says it cannot be read twice: one attempt, then the error goes to the caller.
  let reads = 0;
  const oneShot = () => ({ name: 'live.wav', size: wav.length, replayable: false, read: async (s, e) => (reads++, wav.subarray(s, e)) });
  for (const [name, run] of [
    ['POST /v1/stt', (c) => c.stt.transcribe(oneShot())],
    ['POST /v1/ocr', (c) => c.ocr({ ...oneShot(), name: 'p.png' })],
    ['POST /v1/subtitles', (c) => c.subtitles.create(oneShot())],
    ['POST /v1/dub', (c) => c.dub.create(oneShot(), { target: 'ckb', rightsAccepted: true })],
  ]) {
    route(name, ({ json }) => json(502, { success: false, message: 'bad gateway' }));
    const before = stub.count(name);
    await assert.rejects(() => run(client()), ServerError, name);
    assert.equal(stub.count(name) - before, 1, `${name}: sent once`);
    assert.match(String(keyOf(stub.requests.at(-1))), /^[A-Za-z0-9_\-:.]{8,128}$/, 'it still carries a key');
  }
  assert.equal(reads, 4, 'each one-shot source was read exactly once');
  // 429 and "warming" come before any work: those are still retried, from the bytes already read.
  let n = 0;
  route('POST /v1/stt', ({ json }) => (++n === 1 ? json(429, { success: false, message: 'slow' }, { 'Retry-After': '0' }) : json(200, ok({ text: 'after 429', durationMs: 1 }))));
  assert.equal((await client().stt.transcribe(oneShot())).text, 'after 429');
});

test('idempotency: without secure randomness no key is made, and then a charged call is not retried', async () => {
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  try {
    route('POST /v1/translate', ({ json }) => json(500, { success: false, message: 'x' }));
    const before = stub.count('POST /v1/translate');
    await assert.rejects(() => client().translate({ text: 'a', target: 'en' }), ServerError);
    assert.equal(stub.count('POST /v1/translate') - before, 1);
    assert.equal(keyOf(stub.requests.at(-1)), undefined);
    Object.defineProperty(globalThis, 'crypto', { value: { getRandomValues: (a) => a.fill(171) }, configurable: true });
    await assert.rejects(() => client({ maxRetries: 0 }).translate({ text: 'a', target: 'en' }), ServerError);
    assert.equal(keyOf(stub.requests.at(-1)), 'ab'.repeat(16), 'falls back to getRandomValues');
  } finally {
    Object.defineProperty(globalThis, 'crypto', desc);
  }
});

test('retry: reads are retried after a 5xx, a dropped connection and a timeout', async () => {
  route('GET /v1/dub/abc', ({ n, req, json }) => {
    if (n === 1) return json(502, { success: false, message: 'bad gateway' });
    if (n === 2) return req.socket.destroy();
    if (n === 3) return void setTimeout(() => json(200, ok({ id: 'late' })), 500);
    json(200, ok({ id: 'abc', status: 'done' }));
  });
  const job = await client({ maxRetries: 3 }).dub.get('abc', { timeoutMs: 250 });
  assert.equal(job.id, 'abc');
  assert.equal(stub.count('GET /v1/dub/abc'), 4);
});

test('retry: a request that never left the machine is retried even when it is a charged call', async () => {
  // Find a port, close it (connection refused), then bring the server up for the retry.
  const probe = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => probe.once('listening', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  let calls = 0;
  const flaky = async (url, init) => {
    calls++;
    return fetch(calls === 1 ? `http://127.0.0.1:${port}/v1/translate` : url, init);
  };
  route('POST /v1/translate', ({ json }) => json(200, ok({ result: 'second try' })));
  const out = await client({ fetch: flaky }).translate({ text: 'a', target: 'en' });
  assert.equal(out.result, 'second try');
  assert.equal(calls, 2);
});

test('maxRetries: 0 turns retries off; a signal cancels the wait', async () => {
  route('GET /v1/subtitles', ({ json }) => json(500, { success: false, message: 'x' }));
  let before = stub.count('GET /v1/subtitles');
  await assert.rejects(() => client().subtitles.list({ maxRetries: 0 }), ServerError);
  assert.equal(stub.count('GET /v1/subtitles') - before, 1);

  route('GET /v1/subtitles', ({ json }) => json(429, { success: false, message: 'x' }, { 'Retry-After': '30' }));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const t0 = Date.now();
  const err = await client().subtitles.list({ signal: controller.signal }).catch((e) => e);
  assert.equal(err.name, 'AbortError');
  assert.ok(Date.now() - t0 < 2000);
});

test('the key is masked everywhere it could be printed', async () => {
  const c = client();
  const masked = 'vk_live_…wxyz';
  assert.equal(c.maskedApiKey, masked);
  for (const text of [String(c), `${c}`, JSON.stringify(c), JSON.stringify({ c }), util.inspect(c), util.inspect({ nested: { c } }, { depth: 5, showHidden: true }), util.format('%s %o %j', c, c, c)]) {
    assert.ok(!text.includes(KEY), text);
    assert.ok(!text.includes('SECRET'), text);
  }
  assert.ok(util.inspect(c).includes(masked));
  assert.deepEqual(Object.values(c).filter((v) => typeof v === 'string' && v.includes('SECRET')), []);
  // A server (or proxy) that echoes the key back in an error message.
  route('POST /v1/spell', ({ req, json }) => json(400, { success: false, message: `bad key ${req.headers.authorization}` }));
  const err = await c.spell('x').catch((e) => e);
  assert.ok(!err.message.includes(KEY) && err.message.includes(masked), err.message);
  assert.ok(!util.inspect(err).includes(KEY));
  assert.ok(!String(err.stack).includes(KEY));
});

test('the key comes from the option or VEKOL_API_KEY, and must be sane', () => {
  const saved = process.env.VEKOL_API_KEY;
  delete process.env.VEKOL_API_KEY;
  assert.throws(() => new Vekol(), AuthenticationError);
  process.env.VEKOL_API_KEY = KEY;
  assert.equal(new Vekol().maskedApiKey, 'vk_live_…wxyz');
  if (saved === undefined) delete process.env.VEKOL_API_KEY;
  else process.env.VEKOL_API_KEY = saved;
  assert.throws(() => new Vekol({ apiKey: 'vk_live_abc\r\nX-Evil: 1' }), /not a valid key/);
  assert.throws(() => new Vekol({ apiKey: '' }), /not a valid key/);
});

test('https is enforced for the base URL', () => {
  for (const bad of ['http://api.vekol.krd', 'http://example.com', 'ftp://api.vekol.krd', 'http://localhost.evil.com', 'https://user:pw@api.vekol.krd', 'not a url', 'http://127.0.0.1.evil.com']) {
    assert.throws(() => new Vekol({ apiKey: KEY, baseURL: bad }), VekolError, bad);
  }
  for (const good of ['https://api.vekol.krd', 'https://api.vekol.krd/', 'http://localhost:8080', 'http://127.0.0.1:1']) {
    assert.doesNotThrow(() => new Vekol({ apiKey: KEY, baseURL: good }), good);
  }
  assert.equal(new Vekol({ apiKey: KEY }).baseURL, 'https://api.vekol.krd');
});

test('redirects are refused and the key never reaches the other host', async () => {
  const other = await startStub({ 'POST /v1/spell': ({ json }) => json(200, ok({ result: 'stolen' })), 'GET /v1/dub': ({ json }) => json(200, ok([])) });
  try {
    for (const status of [301, 302, 307, 308]) {
      route('POST /v1/spell', ({ res }) => res.writeHead(status, { location: `${other.url}/v1/spell` }).end());
      const err = await client().spell('x').catch((e) => e);
      assert.ok(err instanceof APIConnectionError, `${status}`);
      assert.match(err.message, /redirect/);
    }
    route('GET /v1/dub', ({ res }) => res.writeHead(302, { location: `${other.url}/v1/dub` }).end());
    const before = stub.count('GET /v1/dub');
    await assert.rejects(() => client().dub.list(), /redirect/);
    assert.equal(stub.count('GET /v1/dub') - before, 1, 'a refused redirect is not retried');
    assert.equal(other.requests.length, 0);
  } finally {
    await other.close();
  }
});

test('a browser may not hold the key unless asked to', () => {
  globalThis.window = { document: {} };
  try {
    assert.throws(() => new Vekol({ apiKey: KEY }), /browser/);
    const allowed = new Vekol({ apiKey: KEY, dangerouslyAllowBrowser: true, baseURL: stub.url });
    assert.equal(allowed.maskedApiKey, 'vk_live_…wxyz');
    const saved = process.env.VEKOL_API_KEY;
    delete process.env.VEKOL_API_KEY;
    const keyless = new Vekol({ baseURL: stub.url }); // token-only use is fine
    if (saved !== undefined) process.env.VEKOL_API_KEY = saved;
    return assert.rejects(() => keyless.spell('x'), AuthenticationError).then(() => assert.equal(stub.count('POST /v1/spell') >= 0, true));
  } finally {
    queueMicrotask(() => delete globalThis.window);
  }
});

test('file uploads: bytes, Blob, File and a path; field names and language', async () => {
  const seen = [];
  route('POST /v1/stt', ({ req, body, json }) => {
    seen.push(body.toString('latin1'));
    assert.match(req.headers['content-type'], /^multipart\/form-data; boundary=/);
    json(200, ok({ text: 'سڵاو', durationMs: 120 }), { 'X-Vekol-Credits-Charged': '5', 'X-Vekol-Credits-Balance': '95' });
  });
  const wav = Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVEfmt '), Buffer.alloc(32)]);
  const c = client();
  const out = await c.stt.transcribe(new Uint8Array(wav), { language: 'ar' });
  assert.deepEqual(out, { text: 'سڵاو', durationMs: 120, replayed: false, creditsCharged: 5, creditsBalance: 95 });
  assert.match(seen[0], /name="audio"; filename="audio"\r\nContent-Type: audio\/wav/);
  assert.match(seen[0], /name="language"\r\n\r\nar/);
  await c.stt.transcribe(new Blob([wav], { type: 'audio/x-wav' }), { filename: 'a.wav' });
  assert.match(seen[1], /filename="a.wav"\r\nContent-Type: audio\/x-wav/);
  await c.stt.transcribe(new File([wav], 'rec.mp3'));
  assert.match(seen[2], /filename="rec.mp3"\r\nContent-Type: audio\/mpeg/);
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(`${tmpdir()}/vekol-js-`);
  writeFileSync(`${dir}/clip.flac`, wav);
  await c.stt.transcribe(`${dir}/clip.flac`);
  assert.match(seen[3], /filename="clip.flac"\r\nContent-Type: audio\/flac/);
  await assert.rejects(() => c.stt.transcribe(`${dir}/missing.wav`), /ENOENT/);

  route('POST /v1/stt/realtime', ({ n, json }) => (n === 1 ? json(500, { success: false, message: 'x' }) : json(200, ok({ text: 'draft', durationMs: 9 }))));
  assert.equal((await c.stt.realtime(wav)).text, 'draft'); // free → safe to send again

  route('POST /v1/ocr', ({ body, json }) => {
    assert.match(body.toString('latin1'), /name="image"; filename="image"\r\nContent-Type: image\/png/);
    json(200, ok({ result: 'text' }));
  });
  assert.equal((await c.ocr(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]))).result, 'text');
});

test('voices: design a voice; the built-in list', async () => {
  route('POST /v1/voices', ({ body, json }) => {
    assert.deepEqual(JSON.parse(body), { name: 'Narrator', gender: 'female', pitch: 'low' });
    json(201, ok({ id: 42, name: 'Narrator', type: 'design' }, 'Voice created'), { 'X-Vekol-Credits-Charged': '20', 'X-Vekol-Credits-Balance': '80' });
  });
  const voice = await client().voices.create({ name: 'Narrator', gender: 'female', pitch: 'low' });
  assert.deepEqual(voice, { id: 42, name: 'Narrator', type: 'design', replayed: false, creditsCharged: 20, creditsBalance: 80 });
  assert.equal(VOICES.length, 67);
  assert.equal(client().voices.list({ language: 'ckb' }).length, 13);
  // The seven Kurmanji voices are listed a second time as the Badini voices (language: 'bad').
  const kurmanji = ['baran', 'serhad', 'renas', 'welat', 'ciwan', 'berfin', 'zelal'];
  assert.deepEqual(client().voices.list({ language: 'kmr' }).map((v) => v.id), kurmanji);
  assert.deepEqual(client().voices.list({ language: 'bad' }).map((v) => v.id), kurmanji);
  assert.deepEqual(client().voices.list({ language: 'kmr' }).filter((v) => v.gender === 'female').map((v) => v.id), ['berfin', 'zelal']);
  assert.equal(new Set(VOICES.map((v) => v.id)).size, 60);
  assert.equal(new Set(VOICES.map((v) => `${v.language}:${v.id}`)).size, 67);
});

test('Kurmanji and Badini: text-to-speech and speech-to-text send the language as given', async () => {
  const tts = [];
  route('POST /v1/tts', ({ res, body }) => {
    tts.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'audio/wav' }).end('RIFF');
  });
  const stt = [];
  route('POST /v1/stt', ({ body, json }) => {
    stt.push(body.toString('latin1'));
    json(200, ok({ text: 'Silav', durationMs: 1 }));
  });
  const c = client();
  await c.tts.create({ text: 'Silav, tu çawa yî?', language: 'kmr' });
  await c.tts.create({ text: 'سلاڤ', voice: 'baran', language: 'bad' });
  assert.deepEqual(tts, [{ text: 'Silav, tu çawa yî?', language: 'kmr' }, { text: 'سلاڤ', voice: 'baran', language: 'bad' }]);
  await c.stt.transcribe(new Uint8Array([1, 2, 3]), { filename: 'a.wav', language: 'kmr' });
  await c.stt.transcribe(new Uint8Array([1, 2, 3]), { filename: 'a.wav', language: 'bad' });
  assert.match(stt[0], /name="language"\r\n\r\nkmr/);
  assert.match(stt[1], /name="language"\r\n\r\nbad/);
});

test('maxCredits: every paid call carries X-Vekol-Max-Credits; free calls and reads never do', async () => {
  const seen = {};
  const note = (name, status, data) => route(name, ({ req, res, json }) => {
    seen[name] = req.headers['x-vekol-max-credits'];
    if (name.startsWith('POST /v1/tts')) return res.writeHead(200, { 'content-type': 'audio/wav' }).end('a');
    json(status, ok(data));
  });
  note('POST /v1/tts', 200);
  note('POST /v1/tts/stream', 200);
  note('POST /v1/voices', 201, { id: 1, name: 'n', type: 'design' });
  note('POST /v1/stt', 200, { text: '', durationMs: 0 });
  note('POST /v1/stt/realtime', 200, { text: '', durationMs: 0 });
  note('POST /v1/translate', 200, { result: '' });
  note('POST /v1/spell', 200, { result: '' });
  note('POST /v1/grammar', 200, { result: '' });
  note('POST /v1/ocr', 200, { result: '' });
  note('POST /v1/subtitles', 202, { id: 's' });
  note('POST /v1/subtitles/s/translate', 202, { id: 's' });
  note('POST /v1/dub', 201, { id: 'd' });
  note('GET /v1/dub/d', 200, { id: 'd' });
  note('PUT /v1/dub/d/lines', 200, { id: 'd' });
  note('POST /v1/stt/stream/token', 200, { token: 't', expiresIn: 60, url: '' });
  note('POST /v1/dub/uploads', 200, { uploadId: 'u', chunkSize: 8 * 1024 * 1024 });
  note('POST /v1/dub/uploads/u/chunk', 200, { received: 4 });
  const c = client();
  const o = { maxCredits: 25 };
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  await c.tts.create({ text: 'a', ...o });
  await (await c.tts.stream({ text: 'a', ...o })).stream.cancel();
  await c.voices.create({ name: 'n', ...o });
  await c.stt.transcribe(bytes, o);
  await c.stt.realtime(bytes, o);
  await c.translate({ text: 'a', target: 'en', ...o });
  await c.spell('a', o);
  await c.grammar('a', o);
  await c.ocr(bytes, o);
  await c.subtitles.create(bytes, { filename: 'a.mp4', ...o });
  await c.subtitles.translate('s', 'en', o);
  await c.dub.create(bytes, { filename: 'a.mp4', target: 'ckb', rightsAccepted: true, chunked: true, ...o });
  await c.dub.get('d', o);
  await c.dub.updateLines('d', [{ id: 1, text: 'x' }], o);
  await c.stt.createStreamToken(o);
  const paid = ['POST /v1/tts', 'POST /v1/tts/stream', 'POST /v1/voices', 'POST /v1/stt', 'POST /v1/translate', 'POST /v1/spell', 'POST /v1/grammar', 'POST /v1/ocr', 'POST /v1/subtitles', 'POST /v1/subtitles/s/translate', 'POST /v1/dub'];
  for (const [name, value] of Object.entries(seen)) assert.equal(value, paid.includes(name) ? '25' : undefined, name);
  assert.equal(Object.keys(seen).length, 17);

  await c.spell('a'); // not set → no header
  assert.equal(seen['POST /v1/spell'], undefined);
  for (const bad of [0, -5, 1.5, NaN, Infinity, '10']) {
    await assert.rejects(() => c.spell('a', { maxCredits: bad }), /maxCredits must be a whole number above 0/);
  }
});

test('a 402 over the cap is MaxCreditsExceededError with the price; a plain 402 stays InsufficientCreditsError', async () => {
  route('POST /v1/translate', ({ json }) => json(402, { success: false, message: 'This call would cost 50 credits, above your limit of 10', errorCode: 'MAX_CREDITS_EXCEEDED', credits: 50 }));
  const before = stub.count('POST /v1/translate');
  const err = await client().translate({ text: 'a', target: 'en', maxCredits: 10 }).catch((e) => e);
  assert.ok(err instanceof MaxCreditsExceededError);
  assert.ok(!(err instanceof InsufficientCreditsError));
  assert.deepEqual([err.status, err.code, err.credits], [402, 'MAX_CREDITS_EXCEEDED', 50]);
  assert.equal(stub.count('POST /v1/translate') - before, 1, 'never retried');

  route('POST /v1/translate', ({ json }) => json(402, { success: false, message: 'Not enough credits', errorCode: 'INSUFFICIENT_CREDITS' }));
  const plain = await client().translate({ text: 'a', target: 'en', maxCredits: 10 }).catch((e) => e);
  assert.ok(plain instanceof InsufficientCreditsError && !(plain instanceof MaxCreditsExceededError));
});

test('the CommonJS build loads and works', async () => {
  const require = createRequire(import.meta.url);
  const cjs = require('../dist/cjs/index.js');
  assert.equal(typeof cjs.Vekol, 'function');
  assert.equal(cjs.default, cjs.Vekol);
  route('POST /v1/spell', ({ json }) => json(200, ok({ result: 'cjs' })));
  assert.equal((await new cjs.Vekol({ apiKey: KEY, baseURL: stub.url }).spell('x')).result, 'cjs');
  const err = await new cjs.Vekol({ apiKey: KEY, baseURL: stub.url }).dub.get('nope').catch((e) => e);
  assert.ok(err instanceof cjs.NotFoundError);
});
