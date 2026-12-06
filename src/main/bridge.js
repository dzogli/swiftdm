'use strict';
// Local bridge: lets the SwiftDM Chrome extension hand downloads to the app.
// Listens on 127.0.0.1 only. Requests must come from a browser extension origin
// (web pages cannot fake the Origin header) and carry a custom header, which
// also forces a CORS preflight. Host header is checked against DNS rebinding.
const http = require('http');

const PORT = 17891;

function startBridge({ onAdd, version }) {
  const server = http.createServer((req, res) => {
    const origin = req.headers.origin || '';
    const okOrigin = /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
    const okHost = /^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host || '');
    const cors = okOrigin
      ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'X-SwiftDM, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', Vary: 'Origin' }
      : {};
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json', ...cors });
      res.end(JSON.stringify(obj));
    };
    if (!okHost || !okOrigin) return send(403, { error: 'forbidden' });
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (req.headers['x-swiftdm'] !== '1') return send(403, { error: 'forbidden' });

    if (req.method === 'GET' && req.url === '/ping') return send(200, { app: 'SwiftDM', version });
    if (req.method === 'POST' && req.url === '/add') {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
      req.on('end', () => {
        let msg;
        try { msg = JSON.parse(body); } catch (_) { return send(400, { error: 'bad json' }); }
        if (!msg || typeof msg.url !== 'string' || !/^https?:\/\//i.test(msg.url)) return send(400, { error: 'bad url' });
        const headers = {};
        if (typeof msg.referer === 'string' && /^https?:\/\//i.test(msg.referer)) headers.Referer = msg.referer;
        if (typeof msg.cookie === 'string' && msg.cookie && !/[\r\n]/.test(msg.cookie)) headers.Cookie = msg.cookie;
        if (typeof msg.userAgent === 'string' && msg.userAgent && !/[\r\n]/.test(msg.userAgent)) headers['User-Agent'] = msg.userAgent;
        try {
          const id = onAdd({ url: msg.url, filename: typeof msg.filename === 'string' ? msg.filename : undefined, headers });
          send(200, { ok: true, id });
        } catch (e) { send(500, { error: String(e && e.message || e) }); }
      });
      return;
    }
    send(404, { error: 'not found' });
  });
  server.on('error', () => { /* port busy: bridge disabled, app keeps working */ });
  server.listen(PORT, '127.0.0.1');
  return server;
}

module.exports = { startBridge, PORT };
