// Local HTTP server for the hooks. Binds to 127.0.0.1 only.
//   POST /event            hooks/report.js  — fire-and-forget status events
//   POST /hook/<name>      hooks/remote.js  — the handler holds the response until it has an answer
const http = require('http');

function readJson(req, cb) {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (c) => {
    body += c;
    if (body.length > 10 * 1024 * 1024) req.destroy();
  });
  req.on('end', () => {
    let j = null;
    try { j = JSON.parse(body); } catch { /* malformed */ }
    cb(j);
  });
}

// hookRoutes: { name: (json, reply(obj), res) } — reply sends a JSON answer; res 'close' tells if the hook died
function startServer(port, onEvent, onError, hookRoutes = {}) {
  const srv = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/event') {
      readJson(req, (j) => {
        res.end('ok'); // respond first so the hook exits quickly
        if (j) try { onEvent(j.event, j.payload || {}, j.at || Date.now()); } catch (e) { console.error(e); }
      });
      return;
    }
    const m = req.method === 'POST' && /^\/hook\/([a-z-]+)$/.exec(req.url);
    if (m && hookRoutes[m[1]]) {
      readJson(req, (j) => {
        if (!j) { res.statusCode = 400; res.end(); return; }
        let done = false;
        const reply = (obj) => {
          if (done || res.writableEnded || res.destroyed) return false;
          done = true;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(obj || {}));
          return true;
        };
        try { hookRoutes[m[1]](j, reply, res); } catch (e) { console.error(e); reply({}); }
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/health') { res.end('ok'); return; }
    res.statusCode = 404;
    res.end();
  });
  srv.requestTimeout = 0; // held hook requests can stay open for hours
  srv.on('error', onError);
  srv.listen(port, '127.0.0.1');
  return srv;
}

module.exports = { startServer };
