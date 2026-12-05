// Model providers: local Ollama (fill-in-the-middle) or any OpenAI-compatible API
// (LM Studio, OpenAI, Groq, OpenRouter, etc.). No dependencies.

const http = require('http');
const https = require('https');

function requestJson(urlStr, method, body, { headers = {}, timeoutMs = 60000 } = {}) {
  let req;
  const promise = new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const lib = url.protocol === 'https:' ? https : http;
    const data = body ? JSON.stringify(body) : null;
    req = lib.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: {
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        let chunks = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (chunks += c));
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`HTTP ${res.statusCode}: ${chunks.slice(0, 300)}`));
          }
          try { resolve(JSON.parse(chunks)); } catch { reject(new Error('Bad JSON from model server')); }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
  return { promise, abort: () => { if (req && !req.destroyed) req.destroy(new Error('aborted')); } };
}

// Streaming Ollama request: reads the answer as it is written and can stop the model early.
function streamGenerate(urlStr, body, stopWhen, timeoutMs = 120000, onChunk = null) {
  let req;
  let finished = false;
  let rejectOuter = null;
  const promise = new Promise((resolve, reject) => {
    rejectOuter = reject;
    const url = new URL(urlStr);
    const lib = url.protocol === 'https:' ? https : http;
    const data = JSON.stringify({ ...body, stream: true });
    let acc = '';
    let buf = '';
    req = lib.request(
      { hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST', timeout: timeoutMs,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } },
      (res) => {
        res.setEncoding('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          let errBody = '';
          res.on('data', (c) => (errBody += c));
          res.on('end', () => reject(new Error(`HTTP ${res.statusCode}: ${errBody.slice(0, 300)}`)));
          return;
        }
        res.on('data', (chunk) => {
          if (finished) return;
          buf += chunk;
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            let j;
            try { j = JSON.parse(line); } catch { continue; }
            if (j.error) { finished = true; req.destroy(); return reject(new Error('HTTP 500: ' + JSON.stringify({ error: j.error }))); }
            acc += j.response || '';
            if (onChunk) { try { onChunk(acc); } catch { /* ignore */ } }
            if (j.done) { finished = true; return resolve({ text: acc, stoppedEarly: false }); }
            const end = stopWhen ? stopWhen(acc) : false;
            if (end) {
              finished = true;
              req.destroy(); // closing the connection makes Ollama stop generating
              return resolve({ text: typeof end === 'number' ? acc.slice(0, end) : acc, stoppedEarly: true });
            }
          }
        });
        res.on('end', () => {
          if (finished) return;
          // last line without a trailing newline (or a server that ignored stream:true and sent one JSON object)
          try { const j = JSON.parse(buf.trim()); if (j && typeof j.response === 'string') acc += j.response; } catch { /* nothing left */ }
          finished = true;
          const end = stopWhen ? stopWhen(acc + '\n') : false;
          resolve({ text: typeof end === 'number' ? acc.slice(0, end) : acc, stoppedEarly: false });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', (e) => { if (!finished) { finished = true; reject(e); } });
    req.write(data);
    req.end();
  });
  // Stop: close the connection (Ollama stops generating) AND settle the promise, so nothing waits forever.
  return { promise, abort: () => { if (!finished) { finished = true; try { req && req.destroy(); } catch { /* closed */ } rejectOuter(new Error('aborted')); } } };
}

// True once the first test(...) call (or function/class) in the text is complete.
// For test(...) we follow the call's own parentheses, so "async ({ page }) =>" doesn't count as the end.
function firstBlockComplete(text) {
  const m = text.match(/(^|\n)[ \t]*(?:(test|it)(?:\.\w+)?\s*\(|(?:export\s+)?(?:async\s+)?function\b[^(]*\(|(?:export\s+)?class\b[^{]*\{)/);
  if (!m) return false;
  const isCall = !!m[2];
  const isClass = /class\b/.test(m[0]);
  let i = m.index + m[0].length; // just after "(" (call/function) or "{" (class)
  let paren = isClass ? 0 : 1, brace = isClass ? 1 : 0, seenBody = isClass, q = null;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '\\') { i++; continue; } if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { q = ch; continue; }
    if (ch === '/' && text[i + 1] === '/') { const n = text.indexOf('\n', i); if (n < 0) return false; i = n; continue; }
    if (ch === '(') paren++;
    else if (ch === ')') paren--;
    else if (ch === '{') { brace++; if (paren <= 1) seenBody = true; }
    else if (ch === '}') brace--;
    const done = isCall ? paren === 0 && brace === 0 && seenBody
      : isClass ? brace === 0
      : seenBody && brace === 0 && paren <= 0;
    if (done) {
      const nl = text.indexOf('\n', i);
      return nl < 0 ? false : nl; // end of that line, e.g. after ");" — a number counts as "complete"
    }
  }
  return false;
}

function stripFences(s) {
  return String(s || '').replace(/^\s*```[\w-]*\s*\n?/, '').replace(/\n?```\s*$/, '');
}

// opts: { provider, ollamaUrl, model, apiBaseUrl, apiKey, apiModel, temperature, maxTokens }
function complete(opts, prompt, suffix) {
  if (opts.json && opts.provider === 'openai') {
    const r = requestJson(opts.apiBaseUrl.replace(/\/$/, '') + '/chat/completions', 'POST', {
      model: opts.apiModel, temperature: 0.1, max_tokens: 900, response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: 'Reply with JSON only.' }, { role: 'user', content: prompt }],
    }, { headers: opts.apiKey ? { Authorization: 'Bearer ' + opts.apiKey } : {} });
    return { abort: r.abort, promise: r.promise.then((res) => res.choices?.[0]?.message?.content || '') };
  }
  if (opts.provider === 'openai') {
    const body = {
      model: opts.apiModel,
      temperature: opts.temperature,
      max_tokens: opts.maxTokens,
      messages: [
        {
          role: 'system',
          content:
            'You are a code completion engine inside an editor. The user message is a file with the cursor marked <CURSOR>. ' +
            'Reply with ONLY the exact text to insert at <CURSOR> so the file is correct and complete. ' +
            'No explanations, no markdown fences, do not repeat code that is before or after the cursor.',
        },
        { role: 'user', content: prompt + '<CURSOR>' + suffix },
      ],
    };
    const r = requestJson(opts.apiBaseUrl.replace(/\/$/, '') + '/chat/completions', 'POST', body, {
      headers: opts.apiKey ? { Authorization: 'Bearer ' + opts.apiKey } : {},
    });
    return {
      abort: r.abort,
      promise: r.promise.then((res) => stripFences(res.choices?.[0]?.message?.content || '')),
    };
  }
  // Ollama. If the model runner crashes (common on Windows with GPU driver / VRAM problems),
  // retry once on CPU only and remember that for the rest of the session.
  let current = null;
  let aborted = false;
  const run = (cpu) => {
    const body = {
      model: opts.model,
      prompt,
      ...(opts.json ? { format: 'json' } : { suffix }),
      stream: false,
      keep_alive: opts.keepAlive || '30m', // keep the model in memory so the next suggestion doesn't reload it
      options: {
        temperature: opts.json ? 0.1 : opts.temperature,
        num_predict: opts.json ? 900 : opts.maxTokens,
        top_p: 0.9,
        num_ctx: opts.numCtx || 4096,
        ...(cpu ? { num_gpu: 0 } : {}),
      },
    };
    const url = opts.ollamaUrl.replace(/\/$/, '') + '/api/generate';
    if (opts.stopWhen) {
      // Stream, and stop the model as soon as the requested block is complete (saves a lot of time on CPU).
      current = streamGenerate(url, body, opts.stopWhen, 300000, opts.onChunk);
      return current.promise.then((r) => { if (opts.onStream) opts.onStream(r); return stripFences(r.text); });
    }
    current = requestJson(url, 'POST', body);
    return current.promise.then((res) => stripFences(res.response || ''));
  };
  const wantCpu = opts.gpuMode === 'cpu' || (opts.gpuMode !== 'gpu' && state.cpuFallback);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // Retry on CPU after a crash. Ollama needs a moment to restart its model process, so wait and try twice.
  const retryCpu = async (e) => {
    if (aborted || opts.gpuMode === 'gpu' || !isRunnerCrash(e)) throw e;
    if (!state.cpuFallback) {
      state.cpuFallback = true;
      if (opts.onFallback) opts.onFallback(e);
    }
    let last = e;
    for (const delay of [2500, 5000]) {
      await wait(delay);
      if (aborted) throw new Error('aborted');
      try { return await run(true); } catch (e2) { last = e2; if (!isRunnerCrash(e2)) throw e2; }
    }
    throw last;
  };
  const promise = run(wantCpu).catch(retryCpu);
  return { abort: () => { aborted = true; if (current) current.abort(); }, promise };
}

const state = { cpuFallback: false };

// Load the model into memory in the background (an empty prompt only loads it).
function warmUp(opts) {
  if (opts.provider === 'openai') return Promise.resolve();
  const cpu = opts.gpuMode === 'cpu' || (opts.gpuMode !== 'gpu' && state.cpuFallback);
  return requestJson(opts.ollamaUrl.replace(/\/$/, '') + '/api/generate', 'POST', {
    model: opts.model, prompt: '', keep_alive: opts.keepAlive || '30m', stream: false,
    options: { num_ctx: opts.numCtx || 4096, ...(cpu ? { num_gpu: 0 } : {}) },
  }, { timeoutMs: 120000 }).promise;
}

function isRunnerCrash(e) {
  return /HTTP 50\d/.test(e.message) && /(forcibly closed|connection reset|exit status|runner|wsarecv|EOF|terminated|out of memory|CUDA|vulkan|rocm|health resp|connectex|actively refused|llama runner)/i.test(e.message);
}

async function check(opts) {
  if (opts.provider === 'openai') {
    const res = await requestJson(opts.apiBaseUrl.replace(/\/$/, '') + '/models', 'GET', null, {
      headers: opts.apiKey ? { Authorization: 'Bearer ' + opts.apiKey } : {},
      timeoutMs: 8000,
    }).promise;
    const ids = (res.data || []).map((m) => m.id);
    return { ok: true, hasModel: !ids.length || ids.includes(opts.apiModel), detail: `${ids.length} models available` };
  }
  const res = await requestJson(opts.ollamaUrl.replace(/\/$/, '') + '/api/tags', 'GET', null, { timeoutMs: 5000 }).promise;
  const names = (res.models || []).map((m) => m.name);
  const hasModel = names.some((n) => n === opts.model || n === opts.model + ':latest' || n.split(':')[0] === opts.model);
  return { ok: true, hasModel, detail: names.join(', ') };
}

module.exports = { complete, check, requestJson, stripFences, state, isRunnerCrash, warmUp, streamGenerate, firstBlockComplete };
