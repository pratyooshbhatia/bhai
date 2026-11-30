import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { Readable } from 'node:stream';
import worker from './worker.js';
import { LocalStore } from './local-store.js';
import { SupabaseStore } from './store.js';
import { dispatchDue } from './calls.js';
import { processCallTurn } from './calls.js';
import { processMessage } from './worker.js';

const port = Number(process.env.PORT || 8787);
const publicDirectory = resolve('public');
const contentTypes = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const env = {
  STT_PROVIDER: 'wispr', ...process.env,
  STORE: process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY ? undefined : new LocalStore(),
  ASSETS: {
    async fetch(request) {
      const pathname = decodeURIComponent(new URL(request.url).pathname);
      const file = resolve(publicDirectory, `.${pathname === '/' ? '/index.html' : pathname}`);
      if (!file.startsWith(`${publicDirectory}/`)) return new Response('Not found', { status: 404 });
      try { return new Response(await readFile(file), { headers: { 'Content-Type': contentTypes[extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' } }); }
      catch { return new Response('Not found', { status: 404 }); }
    },
  },
};
const ctx = { waitUntil(promise) { promise.catch(() => console.error('A background task failed. Check account status in the app.')); } };
env.CALL_TURNS = { async send(job) {
  const store = env.STORE || new SupabaseStore(env);
  ctx.waitUntil(processCallTurn(env, store, job, processMessage));
} };
createServer(async (req, res) => {
  try {
    const origin = `http://${req.headers.host || `localhost:${port}`}`;
    const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Readable.toWeb(req);
    const request = new Request(new URL(req.url, origin), { method: req.method, headers: req.headers, ...(body ? { body, duplex: 'half' } : {}) });
    const response = await worker.fetch(request, env, ctx);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) Readable.fromWeb(response.body).pipe(res); else res.end();
  } catch {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'The local server could not finish. Please retry.' }));
  }
}).listen(port, '0.0.0.0', () => console.log(`Bhai is running on port ${port}. Local mode uses private per-browser accounts. Provider setup is shown honestly in the app.`));
let ticking = false;
setInterval(async () => {
  if (ticking) return;
  ticking = true;
  try {
    const store = env.STORE || new SupabaseStore(env);
    await dispatchDue(env, store);
  } catch { console.error('Reminder dispatch could not finish.'); }
  finally { ticking = false; }
}, 5000).unref();
