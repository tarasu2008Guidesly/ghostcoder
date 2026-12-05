// Local servers used by the tests: the saucedemo-like fixture site and a fake Ollama.

const http = require('http');
const fs = require('fs');
const path = require('path');

function startSite() {
  const dir = path.join(__dirname, '..', 'fixtures', 'site');
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (req.url.startsWith('/api/')) {
        let b = '';
        req.on('data', (c) => (b += c));
        return req.on('end', () => {
          if (req.url.startsWith('/api/private') && req.headers.authorization !== 'Bearer t0ken') { res.statusCode = 401; return res.end('{"error":"no token"}'); }
          res.setHeader('Content-Type', 'application/json');
          res.statusCode = req.method === 'POST' ? 201 : 200;
          res.end(JSON.stringify({ method: req.method, path: req.url, body: b ? JSON.parse(b) : null }));
        });
      }
      const name = (req.url.split('?')[0] === '/' ? '/index.html' : req.url.split('?')[0]).replace(/\.\./g, '');
      const f = path.join(dir, name);
      if (!fs.existsSync(f)) { res.statusCode = 404; return res.end('not found'); }
      res.setHeader('Content-Type', 'text/html');
      res.end(fs.readFileSync(f));
    });
    srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}/`, close: () => new Promise((r) => srv.close(r)) }));
  });
}

// handler(body) → { response } | { status, error } | { stream: [chunks], delayMs }
function startFakeOllama(handler) {
  const state = { calls: [], disconnects: 0 };
  const api = { state };
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        if (req.url === '/api/tags') return res.end(JSON.stringify({ models: (api.models || ['m']).map((name) => ({ name })) }));
        const body = b ? JSON.parse(b) : {};
        state.calls.push(body);
        const out = handler(body, state) || { response: '' };
        if (out.status) { res.statusCode = out.status; return res.end(JSON.stringify({ error: out.error || 'boom' })); }
        if (body.stream && out.stream) {
          let i = 0;
          const t = setInterval(() => {
            if (res.destroyed) { clearInterval(t); return; }
            if (i < out.stream.length) res.write(JSON.stringify({ response: out.stream[i++], done: false }) + '\n');
            else if (!out.never) { res.end(JSON.stringify({ response: '', done: true }) + '\n'); clearInterval(t); }
          }, out.delayMs || 5);
          res.on('close', () => { clearInterval(t); if (i < out.stream.length || out.never) state.disconnects++; });
          return;
        }
        const text = out.response !== undefined ? out.response : (out.stream || []).join('');
        setTimeout(() => res.end(JSON.stringify({ response: text, done: true })), out.delayMs || 0);
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(Object.assign(api, { url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => srv.close(r)) })));
  });
}

let pw = null;
function playwrightAvailable() {
  if (pw !== null) return pw;
  try {
    const { loadPlaywright } = require('../../lib/capture');
    pw = !!loadPlaywright(path.join(__dirname, '..', '..'));
  } catch { pw = false; }
  return pw;
}

// A throw-away Playwright project that uses the Playwright installed for the tests.
function makePwProject(root) {
  const { loadPlaywright } = require('../../lib/capture');
  const pwInfo = loadPlaywright(path.join(__dirname, '..', '..'));
  if (!pwInfo) return false;
  let pwDir = pwInfo.from;
  while (pwDir !== path.dirname(pwDir) && !fs.existsSync(path.join(pwDir, 'package.json'))) pwDir = path.dirname(pwDir);
  if (path.basename(pwDir) === 'playwright-core') pwDir = path.join(path.dirname(pwDir), 'playwright');
  const coreDir = path.join(path.dirname(pwDir), 'playwright-core');
  const nm = path.join(root, 'node_modules');
  fs.mkdirSync(path.join(nm, '@playwright', 'test'), { recursive: true });
  try { fs.symlinkSync(pwDir, path.join(nm, 'playwright'), 'junction'); } catch { /* exists */ }
  try { fs.symlinkSync(coreDir, path.join(nm, 'playwright-core'), 'junction'); } catch { /* exists */ }
  fs.writeFileSync(path.join(nm, '@playwright', 'test', 'package.json'), JSON.stringify({ name: '@playwright/test', version: '0.0.0', main: 'index.js' }));
  fs.writeFileSync(path.join(nm, '@playwright', 'test', 'index.js'), "module.exports = require('playwright/test');");
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'pw', private: true }));
  fs.writeFileSync(path.join(root, 'playwright.config.js'), "module.exports = { testDir: './tests', use: { headless: true } };");
  return true;
}

module.exports = { startSite, startFakeOllama, playwrightAvailable, makePwProject };
