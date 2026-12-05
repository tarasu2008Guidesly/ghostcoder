const test = require('node:test');
const assert = require('node:assert');
const P = require('../../lib/providers');
const { startFakeOllama } = require('../helpers/servers');

test('first test is complete only after its own closing bracket', () => {
  const t = "test('a', async ({ page }) => {\n  await test.step('x', async () => {\n    await page.goto('/');\n  });\n});\n\ntest('b'";
  const end = P.firstBlockComplete(t);
  assert.strictEqual(t.slice(0, end), "test('a', async ({ page }) => {\n  await test.step('x', async () => {\n    await page.goto('/');\n  });\n});");
  assert.strictEqual(P.firstBlockComplete("test('a', async ({ page }) => {\n  await page.goto('/');\n"), false);
});

test('streaming stops the model after the first test and trims the rest', async () => {
  const answer = "test('one', async ({ page }) => {\n  await page.goto('/');\n});\n\ntest('two', async () => {\n" + "  x();\n".repeat(50) + '});\n';
  const srv = await startFakeOllama(() => ({ stream: answer.match(/.{1,4}/gs), delayMs: 2 }));
  try {
    const text = await P.complete({ provider: 'ollama', ollamaUrl: srv.url, model: 'm', gpuMode: 'cpu', stopWhen: P.firstBlockComplete }, 'p', '').promise;
    assert.strictEqual(text, "test('one', async ({ page }) => {\n  await page.goto('/');\n});");
  } finally { await srv.close(); }
});

test('Stop settles a request that never finishes (no hang)', async () => {
  const srv = await startFakeOllama(() => ({ stream: ['x'], never: true, delayMs: 50 }));
  try {
    const r = P.complete({ provider: 'ollama', ollamaUrl: srv.url, model: 'm', gpuMode: 'cpu', stopWhen: () => false }, 'p', '');
    setTimeout(() => r.abort(), 150);
    await assert.rejects(r.promise, /aborted/);
  } finally { await srv.close(); }
});

test('GPU crash → retries on CPU', async () => {
  let n = 0;
  const srv = await startFakeOllama((body) => (body.options.num_gpu === 0 ? { response: 'ok' } : (n++, { status: 500, error: 'read tcp: wsarecv: An existing connection was forcibly closed by the remote host.' })));
  P.state.cpuFallback = false;
  try {
    const text = await P.complete({ provider: 'ollama', ollamaUrl: srv.url, model: 'm', gpuMode: 'auto' }, 'p', '').promise;
    assert.strictEqual(text, 'ok');
    assert.ok(n >= 1);
  } finally { await srv.close(); P.state.cpuFallback = false; }
});
