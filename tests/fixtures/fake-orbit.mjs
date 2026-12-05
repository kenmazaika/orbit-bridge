// Minimal local Orbit API for upgrade tests. It speaks only what the bridge's
// startup path uses: the action queue, the workflow sync, and the readiness POST.
// No token is logged; the point is to exercise the real HTTP + spawn path without
// touching a real workspace.
import http from 'node:http';
import { appendFileSync } from 'node:fs';

const log = process.env.FAKE_ORBIT_LOG || '';
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const path = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (log) appendFileSync(log, `${req.method} ${path} ${body.length}\n`);
    res.setHeader('content-type', 'application/json');
    if (path.endsWith('/agent/actions')) {
      res.end(JSON.stringify({ requests: [] }));
    } else if (path.endsWith('/workflows/sync')) {
      res.end(JSON.stringify({ ok: true, deactivated: 0 }));
    } else if (path.endsWith('/connections/readiness')) {
      res.end(JSON.stringify({ ok: true, state: 'ready' }));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
});
server.listen(Number(process.argv[2] || 0), '127.0.0.1', () => {
  process.stdout.write(`${server.address().port}\n`);
});
