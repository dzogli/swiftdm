'use strict';
// Local bridge: lets the SwiftDM Chrome extension hand downloads to the app.
//
// Security model (listens on 127.0.0.1 only):
//  - Host header must be 127.0.0.1/localhost (blocks DNS rebinding).
//  - Every request must carry the custom header X-SwiftDM. A web page cannot send a custom
//    header cross-origin without a CORS preflight, and the preflight is answered only for
//    chrome-extension:// origins, so web pages are locked out.
//  - If an Origin header is present it must be an extension. Chrome omits Origin on requests
//    from an extension that has host permission (Sec-Fetch-Site: none), so a missing Origin
//    is accepted, but a Sec-Fetch-Site that says "cross-site"/"same-site" (a web page) is not.
const http = require('http');

const PORT = 17891;
const EXT_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const LOCAL_HOST = /^(127\.0\.0\.1|localhost):\d+$/;

function startBridge({ onAdd, onLinks, version, port = PORT }) {
  const server = http.createServer((req, res) => {
    const origin = req.headers.origin || '';
    const fetchSite = req.headers['sec-fetch-site'];
    const isExtOrigin = EXT_ORIGIN.test(origin);

    const cors = isExtOrigin
      ? {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Headers': 'X-SwiftDM, Content-Type',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          Vary: 'Origin',
        }
      : {};
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json', ...cors });
      res.end(JSON.stringify(obj));
    };

    const hostOk = LOCAL_HOST.test(req.headers.host || '');
    const originOk = origin ? isExtOrigin : !fetchSite || fetchSite === 'none';
    if (!hostOk || !originOk) return send(403, { error: 'forbidden' });

    if (req.method === 'OPTIONS') {
      if (!isExtOrigin) return send(403, { error: 'forbidden' });
      res.writeHead(204, cors);
      return res.end();
    }
    if (req.headers['x-swiftdm'] !== '1') return send(403, { error: 'forbidden' });

    if (req.method === 'GET' && req.url === '/ping') return send(200, { app: 'SwiftDM', version });
    if (req.method === 'POST' && req.url === '/add') {
      let body = '';
      req.on('data', (c) => {
        body += c;
        if (body.length > 65536) req.destroy();
      });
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
        } catch (e) {
          send(500, { error: String((e && e.message) || e) });
        }
      });
      return;
    }
    if (req.method === 'POST' && req.url === '/links') {
      let body = '';
      req.on('data', (c) => {
        body += c;
        if (body.length > 1048576) req.destroy();
      });
      req.on('end', () => {
        let msg;
        try { msg = JSON.parse(body); } catch (_) { return send(400, { error: 'bad json' }); }
        const list = msg && Array.isArray(msg.urls) ? msg.urls : null;
        if (!list) return send(400, { error: 'bad urls' });
        const urls = [...new Set(list.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u) && u.length < 4096))].slice(0, 500);
        if (!urls.length) return send(400, { error: 'no urls' });
        try {
          if (onLinks) onLinks(urls);
          send(200, { ok: true, count: urls.length });
        } catch (e) {
          send(500, { error: String((e && e.message) || e) });
        }
      });
      return;
    }
    send(404, { error: 'not found' });
  });
  server.on('error', () => { /* port busy: bridge disabled, app keeps working */ });
  server.listen(port, '127.0.0.1');
  return server;
}

module.exports = { startBridge, PORT };
