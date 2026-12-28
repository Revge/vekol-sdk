import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readdirSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { ConfigError, GuardError, READ_RULES, Session, SpendGuard, byChars, byMinutes, contentKind, createOutput, loadConfig, openForRead, probeSeconds } from '../dist/index.js';
import { KEY, mp4, sandbox, wav } from './helpers.mjs';

const dirs = sandbox();
const config = loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_ALLOWED_DIRS: dirs.work, VEKOL_MCP_OUTPUT_DIR: dirs.out }, dirs.work);
const session = new Session(config.maxOutputBytes);
const refuse = async (p, rule, pattern) => {
  const err = await openForRead(config, session, p, rule, dirs.work).catch((e) => e);
  assert.ok(err instanceof GuardError, `expected a refusal for ${p}, got ${err?.name ?? 'a file'}`);
  if (pattern) assert.match(err.message, pattern);
  return err.message;
};

test('config: the key is required; limits and folders are read from the environment', () => {
  assert.throws(() => loadConfig({}, dirs.work), ConfigError);
  assert.deepEqual(config.allowedDirs, [dirs.work]);
  assert.equal(config.outputDir, dirs.out);
  assert.deepEqual([config.maxCreditsPerCall, config.maxCreditsPerSession], [500, 5000]);
  assert.deepEqual([config.maxOutputBytes, config.allowDub], [2048 * 1024 * 1024, false]);
  const on = loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_ALLOW_DUB: '1', VEKOL_MCP_MAX_OUTPUT_MB: '10' }, dirs.work);
  assert.deepEqual([on.maxOutputBytes, on.allowDub], [10 * 1024 * 1024, true]);
  for (const notOn of ['true', 'yes', '0', '', ' ']) assert.equal(loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_ALLOW_DUB: notOn }, dirs.work).allowDub, false, notOn);
  assert.throws(() => loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_MAX_OUTPUT_MB: 'big' }, dirs.work), /megabytes/);
  const custom = loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_MAX_CREDITS_PER_CALL: '50', VEKOL_MCP_MAX_CREDITS_PER_SESSION: '0' }, dirs.work);
  assert.deepEqual([custom.maxCreditsPerCall, custom.maxCreditsPerSession], [50, 0]);
  assert.deepEqual(custom.allowedDirs, [dirs.work], 'default: the working folder only');
  assert.equal(custom.outputDir, path.join(dirs.work, 'vekol-output'));
  for (const bad of ['-1', 'lots', '1e9', '5.5']) {
    assert.throws(() => loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_MAX_CREDITS_PER_CALL: bad }, dirs.work), ConfigError, bad);
  }
  const two = loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_ALLOWED_DIRS: [dirs.work, dirs.outside].join(path.delimiter) }, dirs.work);
  assert.deepEqual(two.allowedDirs, [dirs.work, dirs.outside]);
});

test('config: "/", the home folder and anything above it are never readable or the output folder', () => {
  const root = path.parse(dirs.work).root;
  const home = homedir();
  for (const cwd of [root, home, path.dirname(home)]) {
    const c = loadConfig({ VEKOL_API_KEY: KEY }, cwd);
    assert.deepEqual(c.allowedDirs, [], `started in ${cwd}`);
    assert.equal(path.basename(c.outputDir), 'vekol-output');
    assert.equal(path.dirname(c.outputDir), statSync(home).isDirectory() ? c.outputDir.slice(0, -'/vekol-output'.length) : '');
  }
  for (const broad of [root, home, '~', path.dirname(home), `${home}/`, `${dirs.work}${path.delimiter}${home}`]) {
    assert.throws(() => loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_ALLOWED_DIRS: broad }, dirs.work), /filesystem root, your home folder or a folder above it/, broad);
    if (!broad.includes(path.delimiter)) {
      assert.throws(() => loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_OUTPUT_DIR: broad }, dirs.work), /filesystem root, your home folder or a folder above it/, broad);
    }
  }
  // A link to the home folder is the home folder.
  symlinkSync(home, path.join(dirs.root, 'home-link'));
  assert.throws(() => loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_ALLOWED_DIRS: path.join(dirs.root, 'home-link') }, dirs.work), /home folder/);
  assert.throws(() => loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_OUTPUT_DIR: path.join(dirs.root, 'home-link') }, dirs.work), /home folder/);
  // A folder INSIDE the home folder is fine.
  assert.equal(loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_OUTPUT_DIR: '~/vekol-output-test-never-created' }, dirs.work).outputDir, path.join(home, 'vekol-output-test-never-created'));
  assert.throws(() => loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_ALLOWED_DIRS: path.join(dirs.root, 'nope') }, dirs.work), /does not exist/);
});

test('reads: a file inside an allowed folder opens, by absolute or relative path', async () => {
  for (const p of [path.join(dirs.work, 'clip.wav'), 'clip.wav', './clip.wav']) {
    const file = await openForRead(config, session, p, READ_RULES.audio, dirs.work);
    assert.equal(file.name, 'clip.wav');
    assert.equal(file.size, wav(2).length);
    assert.equal(Buffer.from(await file.source.read(0, 4)).toString(), 'RIFF');
    assert.equal((await file.source.read(file.size - 10, file.size + 999)).length, 10, 'never reads past the checked size');
    await file.close();
  }
});

test('reads: traversal and absolute paths outside the allowed folders are refused', async () => {
  const outside = await refuse(path.join(dirs.outside, 'secret.wav'), READ_RULES.audio, /cannot be read/);
  const missing = await refuse(path.join(dirs.work, 'no-such.wav'), READ_RULES.audio);
  assert.equal(outside, missing, 'same answer for "outside" and "missing": the disk cannot be probed');
  assert.ok(!outside.includes(dirs.outside), 'the refusal does not echo outside paths');
  await refuse('../outside/secret.wav', READ_RULES.audio, /cannot be read/);
  await refuse(path.join(dirs.work, '..', 'outside', 'secret.wav'), READ_RULES.audio, /cannot be read/);
  await refuse(`${dirs.work}/../outside/id_rsa`, READ_RULES.audio, /cannot be read/);
  await refuse('/etc/hosts', READ_RULES.audio, /cannot be read/);
  await refuse('~/.ssh/id_rsa', READ_RULES.audio, /cannot be read/);
  await refuse(`${dirs.work}x/clip.wav`, READ_RULES.audio, /cannot be read/); // a sibling whose name starts the same
  for (const bad of ['', 'a\0b.wav', 7, null, undefined, { path: 'clip.wav' }, 'x'.repeat(5000)]) await refuse(bad, READ_RULES.audio, /path is required/);
});

test('reads: a symlink cannot lead out, even when its own name looks like audio', async () => {
  symlinkSync(path.join(dirs.outside, 'id_rsa'), path.join(dirs.work, 'voice.wav'));
  symlinkSync(path.join(dirs.outside, 'secret.wav'), path.join(dirs.work, 'linked.wav'));
  symlinkSync(dirs.outside, path.join(dirs.work, 'shortcut'));
  await refuse(path.join(dirs.work, 'voice.wav'), READ_RULES.audio, /cannot be read/);
  await refuse(path.join(dirs.work, 'linked.wav'), READ_RULES.audio, /cannot be read/);
  await refuse(path.join(dirs.work, 'shortcut', 'secret.wav'), READ_RULES.audio, /cannot be read/);
  // A link that stays inside is fine — but the REAL file's extension decides.
  symlinkSync(path.join(dirs.work, 'clip.wav'), path.join(dirs.work, 'alias.wav'));
  symlinkSync(path.join(dirs.work, 'notes.txt'), path.join(dirs.work, 'sneaky.wav'));
  await (await openForRead(config, session, path.join(dirs.work, 'alias.wav'), READ_RULES.audio)).close();
  await refuse(path.join(dirs.work, 'sneaky.wav'), READ_RULES.audio, /Not a supported audio file/);
});

test('reads: only the types a tool needs, no hidden files, no folders, no empty or oversized files', async () => {
  await refuse(path.join(dirs.work, 'notes.txt'), READ_RULES.audio, /Allowed types: wav, mp3/);
  await refuse(path.join(dirs.work, 'clip.wav'), READ_RULES.image, /Not a supported image/);
  await refuse(path.join(dirs.work, 'page.png'), READ_RULES.dubMedia, /Not a supported video or audio/);
  writeFileSync(path.join(dirs.work, '.env'), `VEKOL_API_KEY=${KEY}`);
  writeFileSync(path.join(dirs.work, '.hidden.wav'), wav(1));
  mkdirSync(path.join(dirs.work, '.ssh'));
  writeFileSync(path.join(dirs.work, '.ssh', 'key.wav'), wav(1));
  await refuse(path.join(dirs.work, '.env'), READ_RULES.audio);
  await refuse(path.join(dirs.work, '.hidden.wav'), READ_RULES.audio, /Hidden/);
  await refuse(path.join(dirs.work, '.ssh', 'key.wav'), READ_RULES.audio, /Hidden/);
  mkdirSync(path.join(dirs.work, 'folder.wav'));
  await refuse(path.join(dirs.work, 'folder.wav'), READ_RULES.audio, /Not a regular file/);
  writeFileSync(path.join(dirs.work, 'empty.wav'), '');
  await refuse(path.join(dirs.work, 'empty.wav'), READ_RULES.audio, /empty/);
  writeFileSync(path.join(dirs.work, 'big.wav'), '');
  truncateSync(path.join(dirs.work, 'big.wav'), 25 * 1024 * 1024 + 1); // sparse: no real disk use
  await refuse(path.join(dirs.work, 'big.wav'), READ_RULES.audio, /too large.*25 MB/);
  writeFileSync(path.join(dirs.work, 'huge.mp4'), mp4(60));
  truncateSync(path.join(dirs.work, 'huge.mp4'), 500 * 1024 * 1024 + 1);
  await refuse(path.join(dirs.work, 'huge.mp4'), READ_RULES.dubMedia, /500 MB/);
  await (await openForRead(config, session, path.join(dirs.work, 'huge.mp4'), READ_RULES.subtitleMedia)).close(); // 1 GB limit there
});

test('writes: server-made names, one folder, private, never overwritten', async () => {
  assert.equal(existsSync(dirs.out), false);
  const made = [];
  for (let i = 0; i < 20; i++) {
    const out = await createOutput(config, session, 'speech', 'mp3');
    await out.handle.write('x');
    await out.handle.close();
    made.push(out.path);
  }
  assert.equal(new Set(made).size, 20);
  for (const p of made) {
    assert.equal(path.dirname(p), dirs.out);
    assert.match(path.basename(p), /^vekol-speech-\d{8}-\d{6}-[0-9a-f]{8}\.mp3$/);
    if (process.platform !== 'win32') assert.equal(statSync(p).mode & 0o777, 0o600);
  }
  if (process.platform !== 'win32') assert.equal(statSync(dirs.out).mode & 0o777, 0o700);
  assert.equal(readdirSync(dirs.out).length, 20);
  for (const ext of ['sh', 'exe', '../x', 'mp3/../../x', '', 'html']) {
    await assert.rejects(() => createOutput(config, session, 'speech', ext), GuardError, ext);
  }
  // Files this server wrote can be read back by a tool (speech → transcription).
  const out = await createOutput(config, session, 'speech', 'wav');
  await out.handle.write(wav(1));
  await out.handle.close();
  await (await openForRead(config, session, out.path, READ_RULES.audio)).close();
  // …but ONLY those: the output folder is not a read root for whatever else lies in it.
  writeFileSync(path.join(dirs.out, 'other.wav'), wav(1));
  writeFileSync(path.join(dirs.out, 'vekol-speech-20260101-000000-deadbeef.wav'), wav(1));
  await refuse(path.join(dirs.out, 'other.wav'), READ_RULES.audio, /cannot be read/);
  await refuse(path.join(dirs.out, 'vekol-speech-20260101-000000-deadbeef.wav'), READ_RULES.audio, /cannot be read/);
  const later = new Session(config.maxOutputBytes); // another run of the server
  const err = await openForRead(config, later, out.path, READ_RULES.audio).catch((e) => e);
  assert.ok(err instanceof GuardError);
});

test('writes: a per-session byte budget stops the output folder from filling the disk', async () => {
  const small = new Session(1000);
  const a = await createOutput(config, small, 'dub', 'mp4');
  await a.write(new Uint8Array(600));
  await a.write('x'.repeat(300));
  assert.equal(a.bytes, 900);
  await assert.rejects(() => a.write(new Uint8Array(101)), /may write 0 MB.*VEKOL_MCP_MAX_OUTPUT_MB/s);
  assert.equal(small.outputBytes, 900);
  await a.close();
  const b = await createOutput(config, small, 'speech', 'mp3');
  await assert.rejects(() => b.write(new Uint8Array(200)), GuardError);
  await b.discard();
  assert.equal(existsSync(b.path), false);
  assert.equal(small.written.has(b.path), false);
  await a.discard(); // a deleted file gives its bytes back
  assert.equal(small.outputBytes, 0);
  const none = new Session(0);
  const c = await createOutput(config, none, 'speech', 'mp3');
  await assert.rejects(() => c.write('x'), GuardError);
  await c.discard();
});

test('reads: the content must match — a renamed text file is not audio', async () => {
  writeFileSync(path.join(dirs.work, 'secrets.env.wav'), `VEKOL_API_KEY=${KEY}\nAWS_SECRET_ACCESS_KEY=abc\n`);
  writeFileSync(path.join(dirs.work, 'id_rsa.mp3'), '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n');
  writeFileSync(path.join(dirs.work, 'notes.png'), 'just text');
  writeFileSync(path.join(dirs.work, 'db.mp4'), 'SQLite format 3\0' + 'x'.repeat(100));
  writeFileSync(path.join(dirs.work, 'photo.wav'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])); // a real PNG is still not audio
  await refuse(path.join(dirs.work, 'secrets.env.wav'), READ_RULES.audio, /content of that file is not a supported audio file/);
  await refuse(path.join(dirs.work, 'id_rsa.mp3'), READ_RULES.audio, /content/);
  await refuse(path.join(dirs.work, 'notes.png'), READ_RULES.image, /content/);
  await refuse(path.join(dirs.work, 'db.mp4'), READ_RULES.dubMedia, /content/);
  await refuse(path.join(dirs.work, 'db.mp4'), READ_RULES.subtitleMedia, /content/);
  await refuse(path.join(dirs.work, 'photo.wav'), READ_RULES.audio, /content/);
  const b = (...x) => Uint8Array.from(x.flatMap((v) => (typeof v === 'string' ? [...Buffer.from(v, 'latin1')] : [v])));
  assert.equal(contentKind(b('RIFF', 0, 0, 0, 0, 'WAVE')), 'audio');
  assert.equal(contentKind(b('RIFF', 0, 0, 0, 0, 'AVI ')), 'video');
  assert.equal(contentKind(b(0, 0, 0, 24, 'ftypisom')), 'audio');
  assert.equal(contentKind(b(0, 0, 0, 8, 'wide', 0, 0, 0, 0)), 'video');
  assert.equal(contentKind(b(0x1a, 0x45, 0xdf, 0xa3)), 'audio');
  assert.equal(contentKind(b('OggS')), 'audio');
  assert.equal(contentKind(b('ID3', 4)), 'audio');
  assert.equal(contentKind(b(0xff, 0xd8, 0xff)), 'image');
  assert.equal(contentKind(b('PK', 3, 4)), '');
  assert.equal(contentKind(b('#!/bin/sh')), '');
  assert.equal(contentKind(new Uint8Array(0)), '');
});

test('reads: a hard link to a file elsewhere is refused; a pipe named like audio does not hang', { skip: process.platform === 'win32' }, async () => {
  linkSync(path.join(dirs.outside, 'secret.wav'), path.join(dirs.work, 'hard.wav')); // same file, second name
  await refuse(path.join(dirs.work, 'hard.wav'), READ_RULES.audio, /more than one name on disk/);
  writeFileSync(path.join(dirs.work, 'single.wav'), wav(1));
  await (await openForRead(config, session, path.join(dirs.work, 'single.wav'), READ_RULES.audio)).close();
  linkSync(path.join(dirs.work, 'single.wav'), path.join(dirs.work, 'second-name.wav'));
  await refuse(path.join(dirs.work, 'single.wav'), READ_RULES.audio, /more than one name/);

  execFileSync('mkfifo', [path.join(dirs.work, 'pipe.wav')]);
  const t0 = Date.now();
  const outcome = await Promise.race([
    openForRead(config, session, path.join(dirs.work, 'pipe.wav'), READ_RULES.audio).catch((e) => e),
    new Promise((r) => setTimeout(() => r('hung'), 2000)),
  ]);
  assert.ok(outcome instanceof GuardError, String(outcome));
  assert.match(outcome.message, /Not a regular file/);
  assert.ok(Date.now() - t0 < 1000);
});

test('spending: per-call limit, session budget, real charges are what counts', () => {
  assert.equal(byChars(1, 150), 1);
  assert.equal(byChars(151, 150), 2);
  assert.equal(byChars(20000, 400), 50);
  assert.equal(byMinutes(1, 5), 5);
  assert.equal(byMinutes(61, 40), 80);

  const guard = new SpendGuard(100, 250);
  assert.throws(() => guard.reserve(101, 'this dub'), /above this server's limit of 100 credits per call.*VEKOL_MCP_MAX_CREDITS_PER_CALL/s);
  const a = guard.reserve(100, 'a');
  assert.equal(a.allowance, 100, 'the server-side limit is the per-call limit while the session has room');
  a.settle(80); // estimated 100, really charged 80
  assert.equal(guard.spent, 80);
  guard.reserve(100, 'b').settle(null); // unknown → the estimate is booked
  assert.equal(guard.spent, 180);
  const c = guard.reserve(60, 'c');
  assert.equal(c.allowance, 70, '…and what is left of the session once that is smaller');
  c.settle(0); // refused before any charge → nothing booked
  assert.equal(guard.spent, 180);
  assert.equal(guard.left, 70);
  assert.throws(() => guard.reserve(71, 'd'), /already used 180 of its 250-credit budget.*VEKOL_MCP_MAX_CREDITS_PER_SESSION/s);
  // Calls in flight count too: two 40s cannot both slip under the last 70.
  const first = guard.reserve(40, 'e');
  assert.throws(() => guard.reserve(40, 'f'), GuardError);
  assert.equal(guard.reserve(30, 'g').allowance, 30, 'a second call in flight may only take what the first leaves');
  first.settle(40);
  first.settle(40); // settling twice books once
  assert.equal(guard.spent, 220);
  assert.equal(guard.left, 0, 'the unsettled 30 is still set aside');
  assert.throws(() => new SpendGuard(0, 100).reserve(1, 'x'), GuardError, 'a limit of 0 blocks every charged call');
});

test('media length is read from wav, mp4 and mp3 headers; otherwise guessed long', async () => {
  const check = async (name, bytes, rule = READ_RULES.subtitleMedia) => {
    writeFileSync(path.join(dirs.work, name), bytes);
    const file = await openForRead(config, session, path.join(dirs.work, name), rule);
    const probe = await probeSeconds(file.handle, file.size);
    await file.close();
    return probe;
  };
  assert.deepEqual(await check('two.wav', wav(2)), { seconds: 2, exact: true });
  assert.deepEqual(await check('m.mp4', mp4(754.5)), { seconds: 754.5, exact: true });
  const frame = Buffer.alloc(16000);
  frame.set([0xff, 0xfb, 0x90, 0x00]); // MPEG-1 layer III, 128 kbit/s
  const mp3 = await check('s.mp3', frame);
  assert.ok(mp3.exact && Math.abs(mp3.seconds - 1) < 0.01);
  const mkv = Buffer.alloc(40000, 1);
  mkv.set([0x1a, 0x45, 0xdf, 0xa3]);
  const unknown = await check('x.mkv', mkv);
  assert.deepEqual(unknown, { seconds: 20, exact: false });
  const broken = await check('bad.mp4', Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from('ftyp'), Buffer.alloc(100)]));
  assert.equal(broken.exact, false);
});
