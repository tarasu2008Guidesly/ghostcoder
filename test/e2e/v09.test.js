// v0.9: API tests, login once, exports, setup wizard — through the real commands, with real Playwright runs.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { installVscode } = require('../helpers/vscode-mock');
const { startSite, startFakeOllama, playwrightAvailable, makePwProject } = require('../helpers/servers');
const runner = require('../../lib/runner');
const { readSheets } = require('../../lib/xlsxread');

const skip = playwrightAvailable() ? false : 'Playwright is not installed';
let vs, site, ollama;

test.before(async () => {
  site = await startSite();
  ollama = await startFakeOllama(() => ({ response: '' }));
  vs = installVscode({ ollamaUrl: ollama.url });
  vs.root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-v09-'));
  require('../../extension.js').activate(vs.context);
});
test.after(async () => { await site.close(); await ollama.close(); });

const C = (n, ...a) => vs.registry[n](...a);
function project() {
  vs.root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-v09-'));
  fs.mkdirSync(path.join(vs.root, 'tests'));
  assert.ok(makePwProject(vs.root));
}
const count = (r, s) => r.results.filter((x) => x.status === s).length;

test('API tests from a selected curl: token from env, real run passes (and fails without the token)', { skip, timeout: 120000 }, async () => {
  project();
  const f = path.join(vs.root, 'tests', 'api.spec.ts');
  const text = "import { test, expect } from '@playwright/test';\n\n" +
    `curl -X POST '${site.url}api/private/users' -H 'Content-Type: application/json' -H 'Authorization: Bearer t0ken' -d '{"name":"Ravi"}'\n`;
  const d = vs.open(f, text);
  vs.window.activeTextEditor = { document: d, selection: new vs.Selection(2, 0, 2, d.lineAt(2).text.length) };
  await C('ghostcoder.apiTests');
  vs.window.activeTextEditor = null;
  assert.doesNotMatch(d.text, /t0ken/);
  assert.match(d.text, /process\.env\.API_TOKEN/);
  fs.writeFileSync(f, d.text);
  process.env.API_TOKEN = 't0ken';
  let r = await runner.run({ root: vs.root, targets: ['tests/api.spec.ts'] });
  assert.strictEqual(count(r, 'failed'), 0, JSON.stringify(r).slice(0, 600));
  assert.strictEqual(count(r, 'passed'), 1);
  delete process.env.API_TOKEN;
  r = await runner.run({ root: vs.root, targets: ['tests/api.spec.ts'] });
  assert.strictEqual(count(r, 'failed'), 1);
});

test('API tests from an OpenAPI file: written under tests/api and pass against the server', { skip, timeout: 120000 }, async () => {
  project();
  const spec = { openapi: '3.0.0', info: { title: 'Echo API' }, servers: [{ url: site.url + 'api' }], paths: {
    '/items': { get: { summary: 'List', responses: { 200: { description: 'ok', content: { 'application/json': {} } } } },
      post: { requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string' } } } } } }, responses: { 201: { description: 'made' } } } },
  } };
  const sf = path.join(vs.root, 'openapi.json');
  fs.writeFileSync(sf, JSON.stringify(spec));
  vs.answers.quickPick = (items) => items;
  const file = await C('ghostcoder.apiTests', vs.Uri.file(sf));
  vs.answers.quickPick = undefined;
  assert.strictEqual(path.relative(vs.root, file).replace(/\\/g, '/'), 'tests/api/echo-api.api.spec.ts');
  const r = await runner.run({ root: vs.root, targets: ['tests/api/echo-api.api.spec.ts'] });
  assert.strictEqual(count(r, 'passed'), 2, JSON.stringify(r).slice(0, 600));
});

test('Login once: setup file + config, locators resolved, tests reuse the session (password only from env)', { skip, timeout: 180000 }, async () => {
  project();
  fs.writeFileSync(path.join(vs.root, 'playwright.config.js'), [
    "const { devices } = require('@playwright/test');",
    'module.exports = {',
    "  testDir: './tests',",
    '  use: {',
    `    baseURL: '${site.url}',`,
    '    headless: true,',
    '  },',
    '  projects: [',
    '    {',
    "      name: 'chromium',",
    "      use: { ...devices['Desktop Chrome'] },",
    '    },',
    '  ],',
    '};',
  ].join('\n'));
  fs.writeFileSync(path.join(vs.root, 'tests', 'login.spec.ts'), "import { test, expect } from '@playwright/test';\n\ntest('login', async ({ page }) => {\n  await page.goto('/');\n  await page.locator('#password').fill('x');\n});\n");
  vs.answers.inputBox = 'inventory';
  const res = await C('ghostcoder.setupLogin');
  vs.answers.inputBox = undefined;
  assert.ok(!res.manual, res.changes.join('; '));
  const cfg = fs.readFileSync(path.join(vs.root, 'playwright.config.js'), 'utf8');
  assert.match(cfg, /name: 'setup'/);
  assert.match(fs.readFileSync(path.join(vs.root, '.gitignore'), 'utf8'), /playwright\/\.auth\//);
  assert.strictEqual(fs.readFileSync(path.join(vs.root, '.env.example'), 'utf8'), 'APP_USERNAME=\nAPP_PASSWORD=\n');
  assert.match(fs.readFileSync(path.join(vs.root, 'tests', 'login.spec.ts'), 'utf8'), /test\.use\(\{ storageState: \{ cookies: \[\], origins: \[\] \} \}\)/);
  // resolve the TODO locators in auth.setup.ts on the live page
  const setupPath = path.join(vs.root, 'tests', 'auth.setup.ts');
  const d = vs.window.activeTextEditor.document;
  assert.strictEqual(d.fileName, setupPath);
  await C('ghostcoder.resolveLocators');
  vs.window.activeTextEditor = null;
  assert.doesNotMatch(d.text, /TODO:/, vs.messages ? vs.messages.slice(-25).join('\n') : d.text);
  assert.doesNotMatch(d.text, /secret_sauce/);
  fs.writeFileSync(setupPath, d.text);
  fs.writeFileSync(path.join(vs.root, 'tests', 'cart.spec.ts'), "import { test, expect } from '@playwright/test';\n\ntest('products page', async ({ page }) => {\n  await page.goto('/inventory.html');\n  await expect(page.locator('[data-test=\"title\"]')).toHaveText('Products');\n});\n");
  process.env.APP_USERNAME = 'standard_user';
  process.env.APP_PASSWORD = 'secret_sauce';
  const r = await runner.run({ root: vs.root, targets: ['tests/cart.spec.ts'] });
  delete process.env.APP_USERNAME; delete process.env.APP_PASSWORD;
  assert.strictEqual(count(r, 'failed'), 0, JSON.stringify(r).slice(0, 800));
  assert.strictEqual(count(r, 'passed'), 2, 'setup + the test');
  assert.ok(fs.existsSync(path.join(vs.root, 'playwright', '.auth', 'user.json')));
});

test('Export as Excel / TestRail / Xray', async () => {
  vs.root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-v09-'));
  fs.mkdirSync(path.join(vs.root, 'tests'));
  const f = path.join(vs.root, 'tests', 'e.spec.ts');
  const d = vs.open(f, "import { test, expect } from '@playwright/test';\n\ntest('login works', async ({ page }) => {\n  await page.goto('https://s.com/');\n  await page.getByPlaceholder('Username').fill('standard_user');\n  await page.getByRole('button', { name: 'Login' }).click();\n  await expect(page).toHaveURL(/inventory/);\n});\n");
  vs.window.activeTextEditor = { document: d, selection: new vs.Selection(0, 0, 0, 0) };
  for (const [fmt, ext] of [['xlsx', '.xlsx'], ['testrail', '.testrail.csv'], ['xray', '.xray.csv']]) {
    let n = 0;
    vs.answers.quickPick = (items) => (n++ === 0 ? items[0] : items.find((i) => i.v === fmt));
    const out = await C('ghostcoder.exportTestCases');
    assert.ok(out && out[0].endsWith('e' + ext), String(out));
    if (fmt === 'xlsx') assert.strictEqual(readSheets(fs.readFileSync(out[0]))[0].rows[1][1], 'login works');
    else assert.match(fs.readFileSync(out[0], 'utf8'), /login works/);
  }
  vs.answers.quickPick = undefined;
  vs.window.activeTextEditor = null;
});

test('Setup wizard: finds Ollama models, sets the model, recommends a bigger planner', async () => {
  const fake = await startFakeOllama(() => ({ response: '' }));
  const old = vs.config.ollamaUrl;
  vs.config.ollamaUrl = fake.url;
  fake.models = ['qwen2.5-coder:1.5b', 'qwen2.5-coder:7b'];
  let n = 0;
  vs.answers.quickPick = (items) => (n++ === 0 ? items.find((i) => i.label === 'qwen2.5-coder:1.5b') : items[0]);
  const r = await C('ghostcoder.setup');
  vs.answers.quickPick = undefined;
  vs.config.ollamaUrl = old;
  await fake.close();
  assert.ok(r.ok, r.steps.join(' · '));
  assert.strictEqual(vs.config.model, 'qwen2.5-coder:1.5b');
  assert.strictEqual(vs.config.planModel, 'qwen2.5-coder:7b');
});
