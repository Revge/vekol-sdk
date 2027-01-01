import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';

import { VekolError, WebhookVerificationError, verifyWebhook } from '../dist/esm/index.js';

// A made-up secret and made-up events: nothing here talks to any host.
const SECRET = 'whsec_0123456789abcdefghijklmnopqrstuv';
const NOW = 1_800_000_000_000; // ms
const T = NOW / 1000;
const sign = (body, t = T, secret = SECRET) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.`).update(body).digest('hex')}`;
const event = (type, data = {}) => JSON.stringify({ id: 'evt_1', type, createdAt: '2027-01-15T08:00:00.000Z', data });
const at = { now: NOW };

test('a correctly signed event is returned, from a string, a Buffer, a Uint8Array or an ArrayBuffer', async () => {
  const body = event('subtitles.completed', { id: 'j1', status: 'done', tracks: [{ language: 'ckb', kind: 'original', status: 'ready', lines: 3, error: null }], name: 'فیلم' });
  const header = sign(body);
  const fromString = await verifyWebhook(body, header, SECRET, at);
  assert.deepEqual(fromString, JSON.parse(body));
  assert.equal(fromString.type, 'subtitles.completed');
  assert.equal(fromString.data.name, 'فیلم', 'UTF-8 survives');
  const bytes = Buffer.from(body, 'utf8');
  assert.deepEqual(await verifyWebhook(bytes, header, SECRET, at), fromString);
  assert.deepEqual(await verifyWebhook(new Uint8Array(bytes), header, SECRET, at), fromString);
  assert.deepEqual(await verifyWebhook(new Uint8Array(bytes).buffer, header, SECRET, at), fromString);
  // A view into a larger buffer is read by its own bounds.
  const padded = Buffer.concat([Buffer.from('xx'), bytes, Buffer.from('yy')]);
  assert.deepEqual(await verifyWebhook(padded.subarray(2, 2 + bytes.length), header, SECRET, at), fromString);
});

test('every event type passes with its data untouched', async () => {
  const cases = {
    'webhook.test': { message: 'It works' },
    'subtitles.failed': { id: 'j1', status: 'failed', error: 'No speech was found' },
    'subtitles.translation.completed': { id: 'j1', status: 'done', translation: 'kmr' },
    'subtitles.translation.failed': { id: 'j1', status: 'done', translation: 'bad' },
    'subtitles.burn.completed': { id: 'j1', status: 'done', burn: { status: 'done', progress: 100, url: 'https://api.vekol.krd/api/subtitles/j1/burn/file?token=x', error: null, language: 'ckb' } },
    'subtitles.burn.failed': { id: 'j1', status: 'done', burn: { status: 'failed', progress: 40, url: null, error: 'x', language: 'original' } },
    'dub.completed': { id: 'd1', status: 'done', fileUrl: 'https://api.vekol.krd/api/dub/d1/file?token=x' },
    'dub.failed': { id: 'd1', status: 'failed', error: 'x' },
    'something.new': { later: true }, // a type this SDK does not know yet still verifies
  };
  for (const [type, data] of Object.entries(cases)) {
    const body = event(type, data);
    const out = await verifyWebhook(body, sign(body), SECRET, at);
    assert.equal(out.type, type);
    assert.deepEqual(out.data, data);
  }
});

test('a wrong signature, a changed body, a wrong secret or a changed time stamp is refused', async () => {
  const body = event('dub.completed', { id: 'd1', status: 'done' });
  const header = sign(body);
  const refuse = async (b, h, s = SECRET, pattern = /does not match/) => {
    const err = await verifyWebhook(b, h, s, at).catch((e) => e);
    assert.ok(err instanceof WebhookVerificationError, String(err));
    assert.ok(err instanceof VekolError);
    assert.match(err.message, pattern);
  };
  await refuse(body.replace('d1', 'd2'), header);
  await refuse(`${body} `, header);
  await refuse(body, header, 'whsec_another_secret_0000000000000');
  await refuse(body, sign(body, T, SECRET.slice(0, -1)));
  await refuse(body, header.replace(`t=${T}`, `t=${T + 1}`)); // the time stamp is part of what is signed
  await refuse(body, `t=${T},v1=${'0'.repeat(64)}`);
  await refuse(body, `t=${T},v1=${header.split('v1=')[1].slice(0, 62)}`); // a shortened signature
  // Signing the parsed-and-reprinted body is not the same bytes.
  await refuse(JSON.stringify(JSON.parse(body), null, 2), header);
});

test('the time stamp must be inside the tolerance — after the signature was checked', async () => {
  const body = event('dub.completed', { id: 'd1' });
  const old = sign(body, T - 301);
  await assert.rejects(() => verifyWebhook(body, old, SECRET, at), (e) => e instanceof WebhookVerificationError && /outside the tolerance of 300 seconds/.test(e.message));
  await assert.rejects(() => verifyWebhook(body, sign(body, T + 301), SECRET, at), /outside the tolerance/);
  assert.equal((await verifyWebhook(body, sign(body, T - 300), SECRET, at)).id, 'evt_1');
  assert.equal((await verifyWebhook(body, sign(body, T + 299), SECRET, at)).id, 'evt_1');
  assert.equal((await verifyWebhook(body, old, SECRET, { now: NOW, toleranceSeconds: 600 })).id, 'evt_1');
  await assert.rejects(() => verifyWebhook(body, sign(body, T - 11), SECRET, { now: NOW, toleranceSeconds: 10 }), /tolerance of 10 seconds/);
  // An old request with a forged signature says "does not match", not how old it is.
  await assert.rejects(() => verifyWebhook(body, `t=${T - 9999},v1=${'ab'.repeat(32)}`, SECRET, at), /does not match/);
  // Without `now`, the real clock is used: a fresh signature passes, an hour-old one does not.
  const fresh = Math.floor(Date.now() / 1000);
  assert.equal((await verifyWebhook(body, sign(body, fresh), SECRET)).id, 'evt_1');
  await assert.rejects(() => verifyWebhook(body, sign(body, fresh - 3600), SECRET), /outside the tolerance/);
  for (const bad of [0, -5, NaN, Infinity, '300']) {
    await assert.rejects(() => verifyWebhook(body, sign(body), SECRET, { now: NOW, toleranceSeconds: bad }), /toleranceSeconds/);
  }
});

test('a missing or malformed header is refused; spaces and extra parts are tolerated', async () => {
  const body = event('webhook.test');
  const good = sign(body);
  const [t, v1] = good.split(',');
  for (const header of [undefined, null, '', 'x'.repeat(2000)]) {
    await assert.rejects(() => verifyWebhook(body, header, SECRET, at), /header is missing/);
  }
  for (const header of ['nonsense', t, v1, `${t},v1=zz`, `${t},v1=abc`, `t=soon,${v1}`, `t=-5,${v1}`, `t=1e9,${v1}`, `${t},v0=${v1.slice(3)}`, `${t},v1=`]) {
    await assert.rejects(() => verifyWebhook(body, header, SECRET, at), (e) => e instanceof WebhookVerificationError && /malformed/.test(e.message), header);
  }
  assert.equal((await verifyWebhook(body, ` ${t} , ${v1} `, SECRET, at)).type, 'webhook.test');
  assert.equal((await verifyWebhook(body, `${v1},${t}`, SECRET, at)).type, 'webhook.test');
  // Several v1 values (a secret being rotated): one good one is enough.
  assert.equal((await verifyWebhook(body, `${t},v1=${'0'.repeat(64)},${v1},v2=later`, SECRET, at)).type, 'webhook.test');
  assert.equal((await verifyWebhook(body, good.toUpperCase().replace('T=', 't=').replace('V1=', 'v1='), SECRET, at)).type, 'webhook.test', 'hex in capitals');
});

test('a signed body that is not an event is refused; wrong arguments are plain errors', async () => {
  for (const body of ['not json', '[]', '"text"', 'null', '{"id":"evt_1"}', '{"id":1,"type":"dub.failed","createdAt":"x","data":{}}', '{"id":"e","type":"dub.failed","createdAt":"x","data":null}', Buffer.from([0x7b, 0xff, 0x7d])]) {
    await assert.rejects(() => verifyWebhook(body, sign(body), SECRET, at), (e) => e instanceof WebhookVerificationError && /not JSON|not a Vekol event/.test(e.message), String(body));
  }
  const body = event('webhook.test');
  for (const secret of ['', undefined, null, 7]) {
    await assert.rejects(() => verifyWebhook(body, sign(body), secret, at), (e) => e instanceof VekolError && !(e instanceof WebhookVerificationError) && /signing secret/.test(e.message));
  }
  // The classic mistake: handing over the body after a JSON body parser has had it.
  await assert.rejects(() => verifyWebhook(JSON.parse(body), sign(body), SECRET, at), /RAW request body/);
  const huge = 'x'.repeat(5 * 1024 * 1024 + 1);
  await assert.rejects(() => verifyWebhook(huge, sign(huge), SECRET, at), /too large/);
  // No message ever repeats the secret.
  const err = await verifyWebhook(body, 't=1,v1=00', SECRET, at).catch((e) => e);
  assert.ok(!String(err.message).includes(SECRET) && !String(err.stack).includes(SECRET));
});

test('it needs no client and no key, and works from the CommonJS build too', async () => {
  const saved = process.env.VEKOL_API_KEY;
  delete process.env.VEKOL_API_KEY;
  try {
    const cjs = createRequire(import.meta.url)('../dist/cjs/index.js');
    const body = event('dub.failed', { id: 'd1', status: 'failed', error: 'x' });
    const out = await cjs.verifyWebhook(body, sign(body), SECRET, at);
    assert.equal(out.data.error, 'x');
    await assert.rejects(() => cjs.verifyWebhook(body, sign(`${body}x`), SECRET, at), cjs.WebhookVerificationError);
  } finally {
    if (saved !== undefined) process.env.VEKOL_API_KEY = saved;
  }
});
