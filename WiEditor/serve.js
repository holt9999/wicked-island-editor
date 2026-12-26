#!/usr/bin/env node
/*
 * serve.js - tiny local server for WiEditor (optional for normal editing, required for the Prompt tab).
 *
 *   node serve.js [port]     (default 8787) -> http://localhost:8787
 *
 * Static files only (read-only) + one helper endpoint:
 *   POST /api/prompt  { prompt }  ->  { ok, plan, model, seconds } or { ok:false, error }
 * The endpoint forwards the sentence to the local Bionic / LM Studio server (prompt/llm.js).
 * It never writes files and never talks to the game folder. Editing/exporting stays in the browser.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const root = __dirname;
const port = Number(process.argv[2]) || 8787;
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8' };

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handlePromptApi(req, res) {
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'Use POST.' }); return; }
  let raw;
  try { raw = await readBody(req, 20000); }
  catch (e) { sendJson(res, 413, { ok: false, error: 'Request is too large.' }); return; }
  let data;
  try { data = JSON.parse(raw || '{}'); }
  catch (e) { sendJson(res, 400, { ok: false, error: 'Invalid JSON body.' }); return; }
  const prompt = String((data && data.prompt) || '').trim();
  if (!prompt) { sendJson(res, 400, { ok: false, error: 'Type what you want to change first.' }); return; }
  if (prompt.length > 4000) { sendJson(res, 400, { ok: false, error: 'Request is too long (max 4000 characters).' }); return; }

  let llm;
  try { llm = require('./prompt/llm.js'); }
  catch (e) { sendJson(res, 500, { ok: false, error: 'prompt/llm.js is missing or broken: ' + e.message }); return; }

  const t0 = Date.now();
  console.log('[prompt] ' + prompt.slice(0, 140) + (prompt.length > 140 ? '...' : ''));
  try {
    const r = await llm.promptToPlan(prompt, { timeoutMs: 120000 });
    const seconds = Number(((Date.now() - t0) / 1000).toFixed(1));
    console.log('[prompt] plan ready in ' + seconds + 's (' + r.model + '): ' + JSON.stringify(r.plan).slice(0, 300));
    sendJson(res, 200, { ok: true, plan: r.plan, model: r.model, seconds });
  } catch (err) {
    const msg = (err && err.message) ? err.message : String(err);
    console.log('[prompt] failed: ' + msg);
    sendJson(res, 502, { ok: false, error: msg });
  }
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://localhost');
  if (u.pathname === '/api/prompt') {
    handlePromptApi(req, res).catch((err) => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: (err && err.message) || String(err) });
      else res.end();
    });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end('method not allowed'); return; }

  let p;
  try { p = decodeURIComponent(u.pathname); } catch (e) { res.writeHead(400); res.end('bad path'); return; }
  if (p === '/') p = '/index.html';
  const file = path.resolve(root, '.' + (p.startsWith('/') ? p : '/' + p));
  const inside = file === root || file.startsWith(root + path.sep);
  if (!inside) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': mime[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') console.log('Port ' + port + ' is already in use - WiEditor may already be running. Open http://localhost:' + port);
  else console.error('Server error: ' + ((err && err.message) || err));
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => console.log('Wicked Island Editor running at http://localhost:' + port + '  (Prompt tab available; Ctrl+C to stop)'));
