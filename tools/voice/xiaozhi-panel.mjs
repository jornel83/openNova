import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';

// Never expose controls on the board's LAN listener. Enforce the loopback
// authority and same-origin requests, including against DNS rebinding.
export async function startPanel(service, {port = 0, station = false} = {}) {
  const page = readFileSync(new URL(station ? './xiaozhi-station.html' : './xiaozhi-panel.html', import.meta.url));
  const server = createServer({headersTimeout:5000, requestTimeout:5000}, (req, res) => {
    const reply = (code, data = '', type = 'application/json') => {
      res.writeHead(code, {'Content-Type':type + '; charset=utf-8', 'Cache-Control':'no-store',
        'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'no-referrer',
        'Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});
      res.end(data);
    };
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) return reply(403);
    if (req.method === 'GET' && req.url === '/') return reply(200, page, 'text/html');
    if (req.method === 'GET' && req.url === '/status') return reply(200, JSON.stringify(service.status()));
    const setup = station && req.url === '/setup';
    if (req.method !== 'POST' || (!setup && !['/mute', '/unmute', '/end'].includes(req.url))) return reply(404);
    if (req.headers.origin !== origin || req.headers['x-voice-control'] !== '1') return reply(403);
    if (setup) {
      const url = service.setup();
      return url ? reply(200, JSON.stringify({url})) : reply(409);
    }
    return reply(200, JSON.stringify(service.control(req.url.slice(1))));
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const host = '127.0.0.1:' + server.address().port;
  const origin = 'http://' + host;
  function close() {
    server.close();
    server.closeAllConnections();
  }
  if (service.signal.aborted) close();
  else service.signal.addEventListener('abort', close, {once:true});
  return origin + '/';
}
