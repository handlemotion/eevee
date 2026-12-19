import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Lightweight static server for previewing the Granola macOS menu-bar popover
 * renderer across all states (?preview=setup|listening|live|settings&theme=dark|light).
 */

const here = dirname(fileURLToPath(import.meta.url));
const distRendererDir = join(dirname(here), 'dist', 'renderer');
const port = Number(process.env.PORT ?? 4173);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wav': 'audio/wav',
};

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
  const relPath = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
  const safePath = join(distRendererDir, relPath);
  if (!safePath.startsWith(distRendererDir)) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  try {
    const data = readFileSync(safePath);
    const mime = MIME[extname(safePath)] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': mime });
    res.end(data);
  } catch {
    res.writeHead(404).end('Not found');
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[granola-preview] Listening on http://127.0.0.1:${port}`);
});
