import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { ConfigError, GuardError, READ_RULES, SpendGuard, byChars, byMinutes, createOutput, loadConfig, openForRead, probeSeconds } from '../dist/index.js';
import { KEY, mp4, sandbox, wav } from './helpers.mjs';

const dirs = sandbox();
const config = loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_ALLOWED_DIRS: dirs.work, VEKOL_MCP_OUTPUT_DIR: dirs.out }, dirs.work);
const refuse = async (p, rule, pattern) => {
  const err = await openForRead(config, p, rule, dirs.work).catch((e) => e);
  assert.ok(err instanceof GuardError, `expected a refusal for ${p}, got ${err?.name ?? 'a file'}`);
  if (pattern) assert.match(err.message, pattern);
  return err.message;
};

test('config: the key is required; limits and folders are read from the environment', () => {
  assert.throws(() => loadConfig({}, dirs.work), ConfigError);
  assert.deepEqual(config.allowedDirs, [dirs.work]);
  assert.equal(config.outputDir, dirs.out);
  assert.deepEqual([config.maxCreditsPerCall, config.maxCreditsPerSession], [500, 5000]);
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

test('config: "/" and the home folder are never a default; the root can never be allowed', () => {
  const root = path.parse(dirs.work).root;
  for (const cwd of [root, homedir()]) {
    const c = loadConfig({ VEKOL_API_KEY: KEY }, cwd);
    assert.deepEqual(c.allowedDirs, [], `started in ${cwd}`);
    assert.equal(c.outputDir, path.join(homedir(), 'vekol-output'));
  }
  assert.throws(() => loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_ALLOWED_DIRS: root }, dirs.work), /filesystem root/);
  assert.throws(() => loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_OUTPUT_DIR: root }, dirs.work), /filesystem root/);
  assert.throws(() => loadConfig({ VEKOL_API_KEY: KEY, VEKOL_MCP_ALLOWED_DIRS: path.join(dirs.root, 'nope') }, dirs.work), /does not exist/);
});

test('reads: a file inside an allowed folder opens, by absolute or relative path', async () => {
  for (const p of [path.join(dirs.work, 'clip.wav'), 'clip.wav', './clip.wav']) {
    const file = await openForRead(config, p, READ_RULES.audio, dirs.work);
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
  await (await openForRead(config, path.join(dirs.work, 'alias.wav'), READ_RULES.audio)).close();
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
  writeFileSync(path.join(dirs.work, 'huge.mp4'), '');
  truncateSync(path.join(dirs.work, 'huge.mp4'), 500 * 1024 * 1024 + 1);
  await refuse(path.join(dirs.work, 'huge.mp4'), READ_RULES.dubMedia, /500 MB/);
  await (await openForRead(config, path.join(dirs.work, 'huge.mp4'), READ_RULES.subtitleMedia)).close(); // 1 GB limit there
});

test('writes: server-made names, one folder, private, never overwritten', async () => {
  assert.equal(existsSync(dirs.out), false);
  const made = [];
  for (let i = 0; i < 20; i++) {
    const out = await createOutput(config, 'speech', 'mp3');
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
    await assert.rejects(() => createOutput(config, 'speech', ext), GuardError, ext);
  }
  // Files this server wrote can be read back by a tool (speech → transcription).
  const out = await createOutput(config, 'speech', 'wav');
  await out.handle.write(wav(1));
  await out.handle.close();
  await (await openForRead(config, out.path, READ_RULES.audio)).close();
});

test('spending: per-call limit, session budget, real charges are what counts', () => {
  assert.equal(byChars(1, 150), 1);
  assert.equal(byChars(151, 150), 2);
  assert.equal(byChars(20000, 400), 50);
  assert.equal(byMinutes(1, 5), 5);
  assert.equal(byMinutes(61, 40), 80);

  const guard = new SpendGuard(100, 250);
  assert.throws(() => guard.reserve(101, 'this dub'), /above this server's limit of 100 credits per call.*VEKOL_MCP_MAX_CREDITS_PER_CALL/s);
  guard.reserve(100, 'a')(80); // estimated 100, really charged 80
  assert.equal(guard.spent, 80);
  guard.reserve(100, 'b')(null); // the API did not say → the estimate is booked
  assert.equal(guard.spent, 180);
  guard.reserve(60, 'c')(0); // failed and refunded → nothing booked
  assert.equal(guard.spent, 180);
  assert.throws(() => guard.reserve(71, 'd'), /already used 180 of its 250-credit budget.*VEKOL_MCP_MAX_CREDITS_PER_SESSION/s);
  // Calls in flight count too: two 40s cannot both slip under the last 70.
  const first = guard.reserve(40, 'e');
  assert.throws(() => guard.reserve(40, 'f'), GuardError);
  first(40);
  first(40); // settling twice books once
  assert.equal(guard.spent, 220);
  assert.throws(() => new SpendGuard(0, 100).reserve(1, 'x'), GuardError, 'a limit of 0 blocks every charged call');
});

test('media length is read from wav, mp4 and mp3 headers; otherwise guessed long', async () => {
  const check = async (name, bytes, rule = READ_RULES.subtitleMedia) => {
    writeFileSync(path.join(dirs.work, name), bytes);
    const file = await openForRead(config, path.join(dirs.work, name), rule);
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
  const unknown = await check('x.mkv', Buffer.alloc(40000, 1));
  assert.deepEqual(unknown, { seconds: 20, exact: false });
  const broken = await check('bad.mp4', Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from('ftyp'), Buffer.alloc(100)]));
  assert.equal(broken.exact, false);
});
