// Local stand-ins only: nothing here talks to a real Vekol host.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const KEY = 'vk_live_0123456789abcdefSECRETwxyz';
export const ok = (data) => ({ success: true, message: 'OK', data });

export function wav(seconds = 2, rate = 16000) {
  const data = Buffer.alloc(Math.round(seconds * rate) * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/** A minimal MP4: ftyp + moov(mvhd v0) saying `seconds`, then padding. */
export function mp4(seconds, padBytes = 1000) {
  const box = (type, body) => {
    const b = Buffer.alloc(8 + body.length);
    b.writeUInt32BE(b.length, 0);
    b.write(type, 4, 'latin1');
    body.copy(b, 8);
    return b;
  };
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16);
  return Buffer.concat([box('ftyp', Buffer.from('isom\0\0\0\0isom')), box('moov', box('mvhd', mvhd)), box('mdat', Buffer.alloc(padBytes))]);
}

/** A sandbox: work/ (allowed), outside/ (not allowed), out/ (output). */
export function sandbox() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'vekol-mcp-')));
  const dirs = { root, work: path.join(root, 'work'), outside: path.join(root, 'outside'), out: path.join(root, 'out') };
  mkdirSync(dirs.work);
  mkdirSync(dirs.outside);
  writeFileSync(path.join(dirs.work, 'clip.wav'), wav(2));
  writeFileSync(path.join(dirs.work, 'page.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
  writeFileSync(path.join(dirs.work, 'short.mp4'), mp4(61));
  writeFileSync(path.join(dirs.work, 'long.mp4'), mp4(14 * 60));
  writeFileSync(path.join(dirs.work, 'notes.txt'), 'plain text');
  writeFileSync(path.join(dirs.outside, 'secret.wav'), wav(1));
  writeFileSync(path.join(dirs.outside, 'id_rsa'), 'PRIVATE KEY');
  return dirs;
}

export async function startStub(routes) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const url = new URL(req.url, 'http://stub');
      const body = Buffer.concat(chunks);
      requests.push({ method: req.method, path: url.pathname, headers: req.headers, body });
      const json = (status, obj, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(obj));
      const handler = routes[`${req.method} ${url.pathname}`];
      if (!handler) return json(404, { success: false, message: 'Not found', errorCode: 'NOT_FOUND' });
      await handler({ req, res, body, url, json });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, requests, routes, count: (name) => requests.filter((r) => `${r.method} ${r.path}` === name).length, close: () => new Promise((r) => (server.closeAllConnections?.(), server.close(r))) };
}
