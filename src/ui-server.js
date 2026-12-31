import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileWorkspace, diffSettings } from './engine.js';
import { parseJsonc } from './jsonc.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLAYGROUND_HTML = path.resolve(__dirname, '../docs/index.html');

export function startInspectorServer(workspaceDir, options = {}) {
  const port = Number(options.port ?? 4780);
  const host = '127.0.0.1';

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${host}:${port}`);

    if (url.pathname === '/api/inspect') {
      try {
        const osOverride = url.searchParams.get('os') || undefined;
        const hostOverride = url.searchParams.get('host') || undefined;
        const compiled = compileWorkspace(workspaceDir, {
          context: { os: osOverride, host: hostOverride },
        });
        const live = fs.existsSync(compiled.outputPath)
          ? parseJsonc(fs.readFileSync(compiled.outputPath, 'utf8'), compiled.outputPath)
          : {};
        const changes = diffSettings(live, compiled.settings);
        const provenanceObj = {};
        for (const [k, v] of compiled.provenance.entries()) provenanceObj[k] = v;

        const payload = {
          workspace: path.basename(workspaceDir),
          context: { os: compiled.context.os, host: compiled.context.host },
          layers: compiled.layers,
          settings: compiled.settings,
          provenance: provenanceObj,
          driftCount: changes.length,
          changes,
        };
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = fs.readFileSync(PLAYGROUND_HTML, 'utf8');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      resolve({ server, url: `http://${host}:${port}` });
    });
  });
}
