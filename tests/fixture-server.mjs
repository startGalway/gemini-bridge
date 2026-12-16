// Local fixture server used only for automated tests of the bridge.
// Serves a Gemini-like page on 127.0.0.1:8788 (the port the extension's content script also matches).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST = '127.0.0.1';
const PORT = Number(process.env.GB_FIXTURE_PORT || 8788);

export function startFixtureServer({ port = PORT, host = HOST } = {}) {
  const html = fs.readFileSync(path.join(__dirname, 'fixture.html'));
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/' || url.pathname === '/fixture' || url.pathname === '/app') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': html.length });
      res.end(html);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve({ server, url: 'http://' + host + ':' + port + '/fixture', close: () => new Promise((r) => server.close(() => r())) }));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const started = await startFixtureServer();
  console.log('Fixture (Gemini-like page) listening at ' + started.url);
}
