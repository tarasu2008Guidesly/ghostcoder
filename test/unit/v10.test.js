'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const F = require('../../lib/frameworks');
const P = require('../../lib/plan');
const S = require('../../lib/sidepanel');

const plan = P.normalize({ steps: [
  { action: 'open', value: 'https://www.saucedemo.com/' }, { action: 'fill', target: 'username input', value: 'standard_user' },
  { action: 'fill', target: 'password input', value: '$APP_PASSWORD' }, { action: 'click', target: 'login button' },
  { action: 'click', target: 'second product add to cart button' }, { action: 'expectText', target: 'cart badge', value: '1' },
  { action: 'expectUrl', value: 'inventory' }, { action: 'expectVisible', target: 'menu button' }] }, 'login and add a product', { startUrl: 'https://www.saucedemo.com/' });
const known = {
  'username input': "locator('[data-test=\"username\"]')", 'password input': "getByPlaceholder('Password')",
  'login button': "getByRole('button', { name: 'Login' })", 'second product add to cart button': "locator('.inventory_item button').nth(1)",
  'cart badge': "getByTestId('shopping-cart-badge')",
};

test('Playwright locators translate to CSS / XPath', () => {
  assert.deepStrictEqual(F.translateLocator("locator('#a')"), { css: '#a' });
  assert.deepStrictEqual(F.translateLocator("getByTestId('cart')"), { css: '[data-testid="cart"]' });
  assert.deepStrictEqual(F.translateLocator("getByTestId('cart')", { testIdAttr: 'data-test' }), { css: '[data-test="cart"]' });
  assert.deepStrictEqual(F.translateLocator("locator('.x').first()"), { css: '.x', nth: 0 });
  assert.match(F.translateLocator("getByRole('button', { name: 'Login' })").xpath, /\/\/input\[@type='submit'/);
  assert.match(F.translateLocator("getByText(\"It's here\")").xpath, /concat\('It', "'", 's here'\)/);
  assert.deepStrictEqual(F.translateLocator("locator('TODO: menu button')"), { todo: 'menu button' });
});

test('Cypress and WebdriverIO output is valid JavaScript; env values never inlined', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-fw-'));
  const cy = F.toCypress([plan], { known, title: 'cart' });
  const wd = F.toWdio([plan], { known, title: 'cart' });
  fs.writeFileSync(path.join(dir, 'a.cy.js'), cy);
  fs.writeFileSync(path.join(dir, 'a.e2e.mjs'), wd);
  execFileSync(process.execPath, ['--check', path.join(dir, 'a.cy.js')]);
  execFileSync(process.execPath, ['--check', path.join(dir, 'a.e2e.mjs')]);
  assert.match(cy, /Cypress\.env\('APP_PASSWORD'\), \{ log: false \}/);
  assert.match(cy, /cy\.get\('\.inventory_item button'\)\.eq\(1\)\.click\(\)/);
  assert.match(cy, /cy\.get\('TODO: menu button'\)/);
  assert.match(wd, /\(await \$\$\('\.inventory_item button'\)\)\[1\]\.click\(\)/);
  assert.match(wd, /setValue\(process\.env\.APP_PASSWORD \?\? ''\)/);
});

test('Selenium Java compiles (against API stubs)', { skip: spawnSync('javac', ['-version']).status === 0 ? false : 'no javac' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-java-'));
  const r = F.toSeleniumJava([plan, { ...plan, title: 'login and add a product' }], { known, title: 'cart flow' });
  assert.strictEqual(r.className, 'CartFlowTest');
  assert.match(r.code, /void loginAndAddAProduct\(\)[\s\S]*void loginAndAddAProduct2\(\)/);
  assert.match(r.code, /sendKeys\(env\("APP_PASSWORD"\)\)/);
  const f = path.join(dir, r.className + '.java');
  fs.writeFileSync(f, r.code);
  const out = spawnSync('javac', ['-d', path.join(dir, 'out'), '-sourcepath', path.join(__dirname, '..', 'fixtures', 'java-stubs'), f], { encoding: 'utf8' });
  assert.strictEqual(out.status, 0, out.stderr);
});

test('side panel: tests with status, TODO count and last-run results', () => {
  const text = "import { test } from '@playwright/test';\n\ntest('a', async ({ page }) => {\n  await page.locator('TODO: x').click();\n});\n\ntest('b', async ({ page }) => {\n  await page.goto('/');\n});\n";
  const t = S.testsIn(text, new Map([[6, { status: 'failed', error: { short: 'boom' } }]]));
  assert.deepStrictEqual(t.map((x) => [x.title, x.line, x.status, x.todos]), [['a', 2, 'todo', 1], ['b', 6, 'failed', 0]]);
  assert.strictEqual(t[1].error, 'boom');
});

test('CLI: write → check (exit 1 on TODO) → export → convert → api', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-cli-'));
  fs.mkdirSync(path.join(dir, 'tests'));
  fs.writeFileSync(path.join(dir, 'tests', 'login.spec.ts'), "import { test, expect } from '@playwright/test';\n\n// create test case for login\n// 1. Open https://s.com/\n// 2. Enter \"$APP_PASSWORD\" in the password input\n// 3. Click the login button\n// Expected: the page url contains inventory\n");
  const cli = (...a) => spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'bin', 'ghostcoder.js'), ...a], { cwd: dir, encoding: 'utf8' });
  let r = cli('write', 'tests/login.spec.ts');
  assert.strictEqual(r.status, 0, r.stderr);
  const t = fs.readFileSync(path.join(dir, 'tests', 'login.spec.ts'), 'utf8');
  assert.match(t, /TC-001: login/);
  assert.match(t, /fill\(process\.env\.APP_PASSWORD \?\? ''\)/);
  r = cli('write', 'tests/login.spec.ts');
  assert.match(r.stdout, /0 test\(s\) written/);
  r = cli('check', 'tests');
  assert.strictEqual(r.status, 1);
  assert.match(r.stdout, /2 TODO locator\(s\)/);
  r = cli('check', 'tests', '--json');
  assert.strictEqual(JSON.parse(r.stdout).tests, 1);
  for (const fmt of ['xlsx', 'testrail', 'xray', 'md']) assert.strictEqual(cli('export', 'tests', '--format', fmt).status, 0);
  assert.ok(fs.existsSync(path.join(dir, 'test-cases', 'test-cases.xlsx')));
  for (const to of ['cypress', 'selenium', 'wdio']) assert.strictEqual(cli('convert', 'tests', '--to', to).status, 0);
  assert.ok(fs.existsSync(path.join(dir, 'exports', 'selenium', 'LoginTest.java')));
  fs.writeFileSync(path.join(dir, 'me.curl'), "curl -H 'Authorization: Bearer xyz' https://api.x.com/me");
  r = cli('api', 'me.curl');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'tests', 'api', 'me.api.spec.ts'), 'utf8'), /xyz/);
  assert.strictEqual(cli('nonsense').status, 2);
});
