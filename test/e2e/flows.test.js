// End-to-end flows through the real extension commands (simulated VS Code + fake Ollama + local fixture site).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { installVscode } = require('../helpers/vscode-mock');
const { startSite, startFakeOllama, playwrightAvailable } = require('../helpers/servers');

const browser = playwrightAvailable();
const skipNoBrowser = browser ? false : 'Playwright is not installed';

let vs, site, ollama, handler = () => ({ response: '' });

test.before(async () => {
  site = await startSite();
  ollama = await startFakeOllama((body, st) => handler(body, st));
  vs = installVscode({ ollamaUrl: ollama.url });
  vs.root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-'));
  require('../../extension.js').activate(vs.context);
  await vs.context.workspaceState.update('ghostcoder.lastUrl', site.url);
});
test.after(async () => { await site.close(); await ollama.close(); });

const C = (n, ...a) => vs.registry[n](...a);
const newProject = () => { vs.root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-')); fs.mkdirSync(path.join(vs.root, 'tests')); return vs.root; };
const openTest = (name, text) => vs.open(path.join(vs.root, 'tests', name), text);
const IMPORT = "import { test, expect } from '@playwright/test';\n\n";

test('clearly written multi-line test case → test without any model call', async () => {
  newProject();
  const calls = ollama.state.calls.length;
  const d = openTest('a.spec.ts', IMPORT + `// TC: add one product\n// 1. Open ${site.url}\n// 2. Enter "standard_user" in the username input\n// 3. Click the login button\n// Expected: the cart badge shows "1"\n`);
  await C('ghostcoder.writeTest', d.uri, 2);
  assert.strictEqual(ollama.state.calls.length, calls);
  assert.match(d.text, /test\('add one product'/);
  assert.match(d.text, /TODO: username input/);
  assert.match(d.text, /toHaveText\('1'\)/);
});

test('plan-first: weak model plan for "two products" → correct test, then Resolve fills every locator', { skip: skipNoBrowser }, async () => {
  newProject();
  handler = (body) => (body.format === 'json' ? { response: JSON.stringify({ steps: [
    { action: 'navigate', value: '/login' }, { action: 'check', target: 'error message' },
    { action: 'type', target: 'username input', value: 'standard_user' }, { action: 'type', target: 'password input', value: 'secret_sauce' },
    { action: 'click', target: 'login button' }, { action: 'click', target: 'product sort dropdown' }, { action: 'click', target: 'product add to cart button' }] }) } : { response: '' });
  const d = openTest('cart.spec.ts', IMPORT + '// TC-104: login PASS with correct username and password and click on two products and add to cart\n');
  await C('ghostcoder.writeTest', d.uri, 2);
  assert.match(d.text, /first product add to cart button/);
  assert.match(d.text, /second product add to cart button/);
  assert.doesNotMatch(d.text, /sort|error message/);
  await C('ghostcoder.resolveLocators');
  assert.doesNotMatch(d.text, /TODO:/);
  assert.match(d.text, /add-to-cart-sauce-labs-backpack/);
  assert.match(d.text, /add-to-cart-sauce-labs-bike-light/);
  assert.match(d.text, /shopping-cart-badge/);
  assert.match(d.text, new RegExp(`goto\\('${site.url.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}'\\)`));
  assert.strictEqual(vs.answers.quickPickAsked || 0, 0);

  // edit the plain-English steps → rebuild keeps resolved locators, adds the new check
  vs.docs.splice(vs.docs.indexOf(d), 1);
  const edited = d.text.replace(' *   6. Click the second product add to cart button.', ' *   6. Click the third product add to cart button.')
    .replace(' *   - The cart badge shows "2".', ' *   - The cart badge shows "2".\n *   - The page URL contains "inventory".');
  const d2 = openTest('cart.spec.ts', edited);
  const line = d2.text.split('\n').findIndex((l) => l.startsWith('test('));
  await C('ghostcoder.rebuildFromSteps', d2.uri, line);
  assert.match(d2.text, /TODO: third product add to cart button/);
  assert.match(d2.text, /add-to-cart-sauce-labs-backpack/);
  assert.match(d2.text, /toHaveURL\(\/inventory\/\)/);
  await C('ghostcoder.resolveLocators');
  assert.match(d2.text, /add-to-cart-sauce-labs-bolt-t-shirt/);
});

test('Check locators repairs fill() on a wrapper div', { skip: skipNoBrowser }, async () => {
  newProject();
  const d = openTest('broken.spec.ts', IMPORT + `test('t', async ({ page }) => {\n  await test.step('Open', async () => {\n    await page.goto('${site.url}');\n  });\n  await test.step('Enter the username', async () => {\n    await page.locator('[data-test="login-container"]').fill('x');\n  });\n});\n`);
  await C('ghostcoder.resolveLocators');
  assert.match(d.text, /locator\('\[data-test="username"\]'\)\.fill\('x'\)/);
});

test('vague assertion target is found by its expected text', { skip: skipNoBrowser }, async () => {
  newProject();
  const d = openTest('title.spec.ts', IMPORT + `test('t', async ({ page }) => {\n  await page.goto('${site.url}login2.html');\n  await page.locator('[data-test="username"]').fill('standard_user');\n  await page.locator('[data-test="password"]').fill('secret_sauce');\n  await page.locator('[data-test="login-button"]').click();\n  await expect(page.locator('TODO: div')).toHaveText('Products');\n});\n`);
  await C('ghostcoder.resolveLocators');
  assert.match(d.text, /getByText\('Products', \{ exact: true \}\)/);
});

test('Convert to Page Object: two page files, imports and variables', { skip: skipNoBrowser }, async () => {
  const root = newProject();
  const d = openTest('pom.spec.ts', IMPORT + `test('t', async ({ page }) => {\n  await page.goto('${site.url}');\n  await page.locator('[data-test="username"]').fill('standard_user');\n  await page.locator('[data-test="password"]').fill('secret_sauce');\n  await page.locator('[data-test="login-button"]').click();\n  await expect(page.locator('[data-test="title"]')).toHaveText('Products');\n});\n`);
  await C('ghostcoder.convertToPom');
  assert.ok(fs.existsSync(path.join(root, 'pages', 'login.page.ts')));
  assert.ok(fs.existsSync(path.join(root, 'pages', 'inventory.page.ts')));
  assert.match(d.text, /const loginPage = new LoginPage\(page\);/);
  assert.match(d.text, /expect\(inventoryPage\.title\)/);
});

test('Stop ends a stuck generation at once and leaves the file alone', async () => {
  newProject();
  vs.cfg.planFirst = false;
  handler = () => ({ stream: ['  x();\n'], never: true, delayMs: 50 });
  const d = openTest('stuck.spec.ts', IMPORT + '// TC-1: a very long flow\n');
  const before = d.text;
  const t0 = Date.now();
  const p = C('ghostcoder.writeTest', d.uri, 2);
  await new Promise((r) => setTimeout(r, 400));
  await C('ghostcoder.stop');
  await p;
  assert.ok(Date.now() - t0 < 3000, 'returned quickly');
  assert.strictEqual(d.text.replace(/\n+$/, ''), before.replace(/\n+$/, ''));
  vs.cfg.planFirst = true;
});

test('Import a CSV of manual test cases → one test per row', async () => {
  const root = newProject();
  handler = (body) => (body.format === 'json' ? { response: JSON.stringify({ steps: [{ action: 'open', value: '/' }, { action: 'fill', target: 'username input', value: 'locked_out_user' }, { action: 'click', target: 'login button' }, { action: 'expectContains', target: 'error message', value: 'locked out' }] }) } : { response: '' });
  const csv = path.join(root, 'manual.csv');
  fs.writeFileSync(csv, `TC ID,Title,Steps,Expected Result\n201,Login works,"1. Open ${site.url}\n2. Click the login button",The page URL contains "inventory"\n202,Locked user cannot log in,Log in as locked_out_user,An error says locked out\n`);
  vs.answers.buttons['Write all now'] = true;
  await C('ghostcoder.importTestCases', { fsPath: csv });
  const out = vs.docs.find((x) => /manual\.spec\.ts$/.test(x.fileName));
  assert.ok(out);
  assert.strictEqual((out.text.match(/^test\(/gm) || []).length, 2);
  assert.match(out.text, /TC-201: Login works/);
  assert.match(out.text, /TC-202: Locked user cannot log in/);
});

test('plain request comment "// create test case for login" is written as a test', async () => {
  newProject();
  const d = openTest('req.spec.ts', IMPORT + `// create test case for login\n// 1. Open ${site.url}\n// 2. Enter "standard_user" in the username input\n// 3. Click the login button\n// Expected: the page url contains inventory\n`);
  await C('ghostcoder.writeTest', d.uri, 2);
  assert.match(d.text, /test\('login'/);
  assert.match(d.text, /TC-001/);
  assert.match(d.text, /toHaveURL/);
});

test('🧪 More scenarios adds negative and boundary tests below the test', async () => {
  newProject();
  const d = openTest('sc.spec.ts', IMPORT + `// TC-5: login works\n// 1. Open ${site.url}\n// 2. Enter "standard_user" in the username input\n// 3. Enter "secret_sauce" in the password input\n// 4. Click the login button\n// Expected: the page url contains inventory\n`);
  await C('ghostcoder.writeTest', d.uri, 2);
  const line = d.text.split('\n').findIndex((l) => /^test\('login works'/.test(l));
  vs.answers.quickPick = (items) => items;
  await C('ghostcoder.expandScenarios', d.uri, line);
  vs.answers.quickPick = undefined;
  for (const t of ['wrong password', 'empty username', 'empty password', 'username too long']) assert.match(d.text, new RegExp(`test\\('login works — ${t}`));
  assert.strictEqual((d.text.match(/GhostCoder TC/g) || []).length, 5);
  assert.match(d.text, /fill\('wrong_secret_sauce'\)/);
});

test('an open question / notification does not keep the Stop spinner on', async () => {
  let release;
  vs.answers.quickPick = () => new Promise((r) => { release = r; });
  const { busy } = require('../../extension.js')._test;
  const p = busy(() => vs.window.showQuickPick([{ label: 'x' }]));
  await new Promise((r) => setTimeout(r, 20));
  assert.doesNotMatch(vs.statusItem.text, /Stop/);
  release(undefined);
  await p;
  vs.answers.quickPick = undefined;
  assert.doesNotMatch(vs.statusItem.text, /Stop/);
});
