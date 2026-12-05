// ▶ Run and 🩺 Heal through the real commands, with a real Playwright run.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { installVscode } = require('../helpers/vscode-mock');
const { startSite, startFakeOllama, playwrightAvailable, makePwProject } = require('../helpers/servers');

const skip = playwrightAvailable() ? false : 'Playwright is not installed';
let vs, site, ollama;

test.before(async () => {
  site = await startSite();
  ollama = await startFakeOllama(() => ({ response: '' }));
  vs = installVscode({ ollamaUrl: ollama.url });
  vs.root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-run-'));
  require('../../extension.js').activate(vs.context);
});
test.after(async () => { await site.close(); await ollama.close(); });

const C = (n, ...a) => vs.registry[n](...a);
function project() {
  vs.root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-run-'));
  fs.mkdirSync(path.join(vs.root, 'tests'));
  assert.ok(makePwProject(vs.root));
}
function write(name, text) {
  const f = path.join(vs.root, 'tests', name);
  fs.writeFileSync(f, text);
  return vs.open(f, text);
}
const HEAD = "import { test, expect } from '@playwright/test';\n\n";
const login = (u) => `  await page.goto('${u}');\n  await page.locator('[data-test="username"]').fill('standard_user');\n  await page.locator('[data-test="password"]').fill('secret_sauce');\n`;

test('▶ Run shows ✅ for a passing test', { skip, timeout: 120000 }, async () => {
  project();
  const d = write('ok.spec.ts', HEAD + `test('passes', async ({ page }) => {\n${login(site.url)}  await page.locator('[data-test="login-button"]').click();\n  await expect(page.locator('[data-test="title"]')).toHaveText('Products');\n});\n`);
  await C('ghostcoder.runTest', d.uri, 2);
  assert.ok(vs.lensTitles(d).some((t) => /^✅ passed/.test(t)), vs.lensTitles(d).join(' | '));
});

test('🩺 Heal: TODO + broken locator → resolved/repaired → passes', { skip, timeout: 180000 }, async () => {
  project();
  const d = write('heal.spec.ts', HEAD + `test('heals', async ({ page }) => {\n  await test.step('Open', async () => {\n    await page.goto('${site.url}');\n  });\n  await test.step('Enter the username', async () => {\n    await page.locator('[data-test="login-container"]').fill('standard_user');\n  });\n  await test.step('Enter the password', async () => {\n    await page.locator('TODO: password input').fill('secret_sauce');\n  });\n  await test.step('Click the login button', async () => {\n    await page.locator('[data-test="login-button"]').click();\n  });\n  await expect(page.locator('[data-test="title"]')).toHaveText('Products');\n});\n`);
  await C('ghostcoder.runTest', d.uri, 2);
  assert.ok(vs.lensTitles(d).includes('🩺 Heal'));
  await C('ghostcoder.healTest', d.uri, d.text.split('\n').findIndex((l) => l.startsWith('test(')));
  assert.doesNotMatch(d.text, /TODO:|login-container/);
  assert.ok(vs.lensTitles(d).some((t) => /^✅ passed/.test(t)), vs.lensTitles(d).join(' | '));
});

test('🩺 Heal on a wrong expected text: explains, updates only when asked, then passes', { skip, timeout: 180000 }, async () => {
  project();
  const d = write('assert.spec.ts', HEAD + `test('title', async ({ page }) => {\n${login(site.url)}  await page.locator('[data-test="login-button"]').click();\n  await expect(page.locator('[data-test="title"]')).toHaveText('Productz');\n});\n`);
  await C('ghostcoder.runTest', d.uri, 2);
  vs.answers.buttons['Update expected value'] = true;
  await C('ghostcoder.healTest', d.uri, 2);
  assert.ok(vs.messages.some((m) => /shows "Products" but the test expects "Productz"/.test(m)), 'explained');
  assert.match(d.text, /toHaveText\('Products'\)/);
  assert.ok(vs.lensTitles(d).some((t) => /^✅ passed/.test(t)));
  delete vs.answers.buttons['Update expected value'];
});
