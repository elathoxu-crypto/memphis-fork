/* global URL, Buffer */
// Assetto Corsa dashboard — lokalny serwer: statyczny HTML + proxy do runtime Memphis.
// Dlaczego proxy: demon Memphis ustawia CORS na `http://localhost:3000`, więc strona
// otwarta z file:// albo z innego portu dostanie blokadę przeglądarki. Proxy robi
// ten sam origin dla strony i dla API, więc fetch działa bez żadnych nagłówków.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
// Uwaga: nie czytamy generycznego PORT — środowisko operatora ma w nim 3000
// (używane przez demon Memphis), więc dziedziczenie tej zmiennej wywodziłoby serwer
// na cudzy port i kończyło się EADDRINUSE.
const PORT = Number(process.env.ASSETTO_PORT || 8099);
const HOST = process.env.HOST || '127.0.0.1';
const UPSTREAM = process.env.MEMPHIS_URL || 'http://127.0.0.1:3000';
const PROXY_PREFIXES = ['/api/', '/health', '/v1/providers/health', '/metrics'];

const server = createServer(async (req, res) => {
  const url = req.url || '/';
  try {
    if (PROXY_PREFIXES.some((p) => url === p || url.startsWith(p))) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const headers = {};
      if (req.headers.authorization) headers.authorization = req.headers.authorization;
      if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
      const up = await fetch(new URL(url, UPSTREAM), {
        method: req.method,
        headers,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      const buf = Buffer.from(await up.arrayBuffer());
      res.writeHead(up.status, {
        'content-type': up.headers.get('content-type') || 'application/json',
        'cache-control': 'no-store',
      });
      res.end(buf);
      return;
    }
    if (url === '/' || url === '/index.html') {
      const html = await readFile(path.join(here, 'index.html'));
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(html);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('404');
  } catch (err) {
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('proxy error: ' + err.message);
  }
});

server.listen(PORT, HOST, () => {
  console.log(
    'assetto-corsa dashboard → http://' + HOST + ':' + PORT + '/  (upstream ' + UPSTREAM + ')',
  );
});
