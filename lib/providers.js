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
  return { promise, abort: () => req && req.destroy(new Error('aborted')) };
}

function stripFences(s) {
  return String(s || '').replace(/^\s*```[\w-]*\s*\n?/, '').replace(/\n?```\s*$/, '');
}

// opts: { provider, ollamaUrl, model, apiBaseUrl, apiKey, apiModel, temperature, maxTokens }
function complete(opts, prompt, suffix) {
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
    current = requestJson(opts.ollamaUrl.replace(/\/$/, '') + '/api/generate', 'POST', {
      model: opts.model,
      prompt,
      suffix,
      stream: false,
      keep_alive: opts.keepAlive || '30m', // keep the model in memory so the next suggestion doesn't reload it
      options: {
        temperature: opts.temperature,
        num_predict: opts.maxTokens,
        top_p: 0.9,
        num_ctx: opts.numCtx || 4096,
        ...(cpu ? { num_gpu: 0 } : {}),
      },
    });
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

module.exports = { complete, check, requestJson, stripFences, state, isRunnerCrash, warmUp };
