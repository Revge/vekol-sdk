import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';

import {
  AuthenticationError,
  EngineWarmingError,
  InsufficientCreditsError,
  RateLimitError,
  Vekol,
  VekolError,
} from '../dist/esm/index.js';
import { KEY, ok, startStub } from './stub.mjs';

let stub;
const client = (extra = {}) => new Vekol({ apiKey: KEY, baseURL: stub.url, WebSocket, ...extra });
before(async () => (stub = await startStub()));
after(() => stub.close());
const ready = { type: 'ready', sessionId: 's1', sampleRate: 16000, language: 'ckb', maxSeconds: 3600 };

test('live STT: header auth, query parameters, audio, events and a clean end', async () => {
  const got = { audio: 0, text: [] };
  stub.onSocket = (ws) => {
    ws.send(JSON.stringify(ready));
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        assert.ok(data.length <= 64 * 1024, 'no message above the server limit');
        got.audio += data.length;
        return;
      }
      const msg = JSON.parse(data.toString());
      got.text.push(msg.type);
      if (msg.type === 'commit') {
        ws.send(JSON.stringify({ type: 'partial', utterance: 1, text: 'سڵا' }));
        ws.send(JSON.stringify({ type: 'final', utterance: 1, text: 'سڵاو', start: 0.2, end: 1.1 }));
        ws.send(JSON.stringify({ type: 'credits', charged: 5, balance: 95 }));
      }
      if (msg.type === 'end') {
        ws.send(JSON.stringify({ type: 'closed', seconds: 3.5, credits: 5 }));
        ws.close(1000);
      }
    });
  };
  const session = await client().stt.stream({ language: 'ckb', partials: true, silenceMs: 700 });
  const events = [];
  for (const name of ['ready', 'partial', 'final', 'credits', 'closed', 'close', 'error']) {
    session.on(name, (e) => events.push([name, e]));
  }
  // Audio handed in before "ready" is kept and sent once the server is ready.
  session.sendAudio(new Int16Array(50_000)); // 100 000 bytes → cut into several messages
  const info = await session.ready;
  assert.equal(info.sessionId, 's1');
  session.sendAudio(new Uint8Array(320));
  session.sendAudio(new ArrayBuffer(320));
  session.commit();
  const summary = await session.end();
  assert.deepEqual(summary, { type: 'closed', seconds: 3.5, credits: 5 });
  assert.equal(got.audio, 100_640);
  assert.deepEqual(got.text, ['commit', 'end']);
  assert.deepEqual(events.map((e) => e[0]), ['ready', 'partial', 'final', 'credits', 'closed', 'close']);
  assert.deepEqual(events[2][1], { type: 'final', utterance: 1, text: 'سڵاو', start: 0.2, end: 1.1 });
  assert.equal(session.open, false);
  assert.throws(() => session.sendAudio(new Uint8Array(2)), /closed/);

  const upgrade = stub.upgrades.at(-1);
  assert.equal(upgrade.headers.authorization, `Bearer ${KEY}`);
  assert.equal(upgrade.url, '/v1/stt/stream?language=ckb&partials=true&silence_ms=700');
  assert.ok(!upgrade.url.includes('SECRET'), 'the key is never in the address');
});

test('live STT: async iteration; bad server messages are dropped', async () => {
  stub.onSocket = (ws) => {
    ws.send(JSON.stringify(ready));
    ws.send('not json');
    ws.send('[1,2,3]');
    ws.send('"text"');
    ws.send(JSON.stringify({ type: 'eval', code: 'process.exit(1)' })); // unknown type
    ws.send(JSON.stringify({ type: 'partial', utterance: 'x', text: 5 })); // wrong kinds
    ws.send(Buffer.from([1, 2, 3])); // binary
    ws.send(JSON.stringify({ type: 'partial', utterance: 1, text: 'a', __proto__: { polluted: true } }));
    ws.send(JSON.stringify({ type: 'error', code: 'transcription_failed', message: 'one phrase lost' }));
    ws.send(JSON.stringify({ type: 'final', utterance: 2, text: 'b' }));
    ws.close(1000);
  };
  const session = await client().stt.stream();
  const errors = [];
  session.on('error', (e) => errors.push(e.code));
  const seen = [];
  for await (const message of session) seen.push(message);
  assert.deepEqual(seen.map((m) => m.type), ['ready', 'partial', 'error', 'final']);
  assert.deepEqual(seen[1], { type: 'partial', utterance: 1, text: 'a' });
  assert.deepEqual(seen[3], { type: 'final', utterance: 2, text: 'b', start: 0, end: 0 });
  assert.deepEqual(errors, ['transcription_failed']);
  assert.equal({}.polluted, undefined);
});

test('live STT: fatal errors and close codes become typed errors', async () => {
  stub.onSocket = (ws) => {
    ws.send(JSON.stringify(ready));
    ws.send(JSON.stringify({ type: 'error', code: 'insufficient_credits', message: 'Not enough credits' }));
    ws.close(4402);
  };
  let session = await client().stt.stream();
  const errors = [];
  session.on('error', (e) => errors.push(e));
  await assert.rejects(async () => {
    for await (const _ of session) void _;
  }, InsufficientCreditsError);
  assert.equal(errors.length, 1, 'reported once');
  assert.equal(errors[0].code, 'insufficient_credits');
  await assert.rejects(() => session.end(), InsufficientCreditsError);

  stub.onSocket = (ws) => ws.close(4503); // closed before "ready", no message
  session = await client().stt.stream();
  await assert.rejects(() => session.ready, EngineWarmingError);

  stub.onSocket = (ws) => {
    ws.send(JSON.stringify(ready));
    ws.send(JSON.stringify({ type: 'error', code: 'too_fast', message: 'Audio is arriving faster than real time' }));
    ws.close(1008);
  };
  session = await client().stt.stream();
  await assert.rejects(() => session.end(), RateLimitError);

  stub.onSocket = (ws) => {
    ws.send(JSON.stringify(ready));
    setTimeout(() => ws.terminate(), 20); // the connection just dies
  };
  session = await client().stt.stream();
  const err = await session.end().catch((e) => e);
  assert.ok(err instanceof VekolError && /lost/.test(err.message), err.message);
});

test('live STT: a refused handshake maps the HTTP status', async () => {
  stub.onSocket = 401;
  let session = await client().stt.stream();
  const seen = [];
  session.on('error', (e) => seen.push(e));
  await assert.rejects(() => session.ready, AuthenticationError);
  assert.equal(seen[0].status, 401);
  stub.onSocket = 429;
  session = await client().stt.stream();
  await assert.rejects(() => session.ready, RateLimitError);
  stub.onSocket = 503;
  session = await client().stt.stream();
  await assert.rejects(async () => {
    for await (const _ of session) void _;
  }, EngineWarmingError);
});

test('live STT: close() ends quietly; an oversized message closes the session', async () => {
  stub.onSocket = (ws) => ws.send(JSON.stringify(ready));
  let session = await client().stt.stream();
  await session.ready;
  const errors = [];
  session.on('error', (e) => errors.push(e));
  const closed = new Promise((r) => session.on('close', r));
  session.close();
  await closed;
  assert.deepEqual(errors, []);
  assert.equal(await session.end(), undefined);

  stub.onSocket = (ws) => {
    ws.send(JSON.stringify(ready));
    ws.send(JSON.stringify({ type: 'partial', utterance: 1, text: 'x'.repeat(1_100_000) }));
  };
  session = await client().stt.stream();
  await assert.rejects(() => session.end(), /oversized/);
});

test('live STT with a token: ?token= and no Authorization header', async () => {
  stub.routes['POST /v1/stt/stream/token'] = ({ req, json }) => {
    assert.equal(req.headers.authorization, `Bearer ${KEY}`);
    json(200, ok({ token: 'tok_once', expiresIn: 60, url: 'wss://api.vekol.krd/v1/stt/stream' }));
  };
  const token = await client().stt.createStreamToken();
  assert.deepEqual(token, { token: 'tok_once', expiresIn: 60, url: 'wss://api.vekol.krd/v1/stt/stream' });

  stub.onSocket = (ws) => {
    ws.send(JSON.stringify(ready));
    ws.close(1000);
  };
  const session = await client().stt.stream({ token: token.token, language: 'en' });
  await session.end();
  const upgrade = stub.upgrades.at(-1);
  assert.equal(upgrade.url, '/v1/stt/stream?language=en&token=tok_once');
  assert.equal(upgrade.headers.authorization, undefined);

  // The key itself is refused as a "token": it would end up in the address.
  await assert.rejects(() => client().stt.stream({ token: KEY }), /Refusing to put the API key in a URL/);
});

test('live STT in a browser needs a token; without any WebSocket the error says what to do', async () => {
  // Node 20 has no global WebSocket: a client without the option explains how to pass "ws".
  if (typeof globalThis.WebSocket === 'undefined') {
    const bare = new Vekol({ apiKey: KEY, baseURL: stub.url });
    await assert.rejects(() => bare.stt.stream(), /Install the "ws" package/);
  }
  // With a built-in WebSocket (Node 22+, Bun, Deno, browsers) and no injected one, the SDK
  // fetches a one-time token instead of trying to set a header.
  const opened = [];
  class FakeSocket {
    constructor(url, options) {
      opened.push({ url, options });
      this.readyState = 0;
    }
    addEventListener() {}
    send() {}
    close() {}
  }
  globalThis.WebSocket = FakeSocket;
  try {
    const bare = new Vekol({ apiKey: KEY, baseURL: stub.url });
    await bare.stt.stream();
    assert.equal(opened[0].url, `ws://127.0.0.1:${stub.port}/v1/stt/stream?token=tok_once`);
    assert.equal(opened[0].options, undefined);

    globalThis.window = { document: {} };
    const inBrowser = new Vekol({ baseURL: stub.url, apiKey: undefined });
    await assert.rejects(() => inBrowser.stt.stream(), /needs a token/);
    await inBrowser.stt.stream({ token: 'tok_browser' });
    assert.match(opened.at(-1).url, /token=tok_browser$/);
    const risky = new Vekol({ apiKey: KEY, baseURL: stub.url, dangerouslyAllowBrowser: true });
    await assert.rejects(() => risky.stt.stream(), /needs a token/);
  } finally {
    delete globalThis.window;
    delete globalThis.WebSocket;
  }
});

test('live STT: parameters are checked; wss is required off localhost', async () => {
  await assert.rejects(() => client().stt.stream({ silenceMs: 100 }), /300 to 2000/);
  await assert.rejects(() => client().stt.stream({ language: 'fr' }), /ckb, kmr, bad, ar or en/);
  const remote = new Vekol({ apiKey: KEY, baseURL: 'https://api.vekol.krd', WebSocket: class { constructor(url, o) { this.url = url; this.o = o; } addEventListener() {} } });
  const s = await remote.stt.stream();
  assert.ok(s); // built a wss:// address without connecting anywhere (fake socket)
  // Kurmanji and Badini are live languages too; they go into the address like the others.
  const urls = [];
  const fake = new Vekol({ apiKey: KEY, baseURL: 'https://api.vekol.krd', WebSocket: class { constructor(url) { urls.push(url); } addEventListener() {} } });
  await fake.stt.stream({ language: 'kmr' });
  await fake.stt.stream({ language: 'bad' });
  assert.deepEqual(urls, ['wss://api.vekol.krd/v1/stt/stream?language=kmr', 'wss://api.vekol.krd/v1/stt/stream?language=bad']);
});
