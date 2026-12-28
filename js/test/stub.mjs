// A local stand-in for the Vekol API. Nothing in these tests talks to a real host.
import http from 'node:http';
import { WebSocketServer } from 'ws';

export const KEY = 'vk_live_0123456789abcdefSECRETwxyz';

export const ok = (data, message = 'OK') => ({ success: true, message, data, meta: { timestamp: new Date().toISOString() } });

/**
 * routes: { 'POST /v1/tts': (ctx) => … }. ctx = { req, res, body (Buffer), url (URL), n (how
 * many times this route was hit, from 1), json(status, obj, headers) }.
 */
export async function startStub(routes = {}) {
  const requests = [];
  const hits = new Map();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const url = new URL(req.url, 'http://stub');
      const body = Buffer.concat(chunks);
      const name = `${req.method} ${url.pathname}`;
      requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body });
      const key = Object.keys(routes).find((r) => r === name) ?? Object.keys(routes).find((r) => r.endsWith('*') && name.startsWith(r.slice(0, -1)));
      const n = (hits.get(key) ?? 0) + 1;
      hits.set(key, n);
      const json = (status, obj, headers = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(obj));
      };
      if (!key) return json(404, { success: false, message: 'Not found', errorCode: 'NOT_FOUND' });
      try {
        await routes[key]({ req, res, body, url, n, json });
      } catch (err) {
        if (!res.headersSent) json(500, { success: false, message: String(err) });
      }
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  const stub = {
    routes,
    requests,
    upgrades: [],
    /** Set to (ws, req) => … to script a live session; or to a number to refuse the handshake. */
    onSocket: null,
    count: (name) => requests.filter((r) => `${r.method} ${r.path}` === name).length,
  };
  server.on('upgrade', (req, socket, head) => {
    stub.upgrades.push({ url: req.url, headers: req.headers });
    if (typeof stub.onSocket === 'number') {
      socket.end(`HTTP/1.1 ${stub.onSocket} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => stub.onSocket?.(ws, req));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  stub.port = server.address().port;
  stub.url = `http://127.0.0.1:${stub.port}`;
  stub.close = () =>
    new Promise((r) => {
      for (const c of wss.clients) c.terminate();
      server.closeAllConnections?.();
      server.close(() => r());
    });
  return stub;
}
