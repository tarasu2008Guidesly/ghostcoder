// Local servers used by the tests: the saucedemo-like fixture site and a fake Ollama.

const http = require('http');
const fs = require('fs');
const path = require('path');

function startSite() {
  const dir = path.join(__dirname, '..', 'fixtures', 'site');
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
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
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'm' }] }));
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
    srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, state, close: () => new Promise((r) => srv.close(r)) }));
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

module.exports = { startSite, startFakeOllama, playwrightAvailable };
