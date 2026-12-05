// v1.0: other frameworks, side panel — through the real commands; translated selectors checked in a real browser.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { installVscode } = require('../helpers/vscode-mock');
const { startSite, startFakeOllama, playwrightAvailable } = require('../helpers/servers');
const F = require('../../lib/frameworks');

const skip = playwrightAvailable() ? false : 'Playwright is not installed';
let vs, site, ollama;

test.before(async () => {
  site = await startSite();
  ollama = await startFakeOllama(() => ({ response: '' }));
  vs = installVscode({ ollamaUrl: ollama.url });
  vs.root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-v10-'));
  require('../../extension.js').activate(vs.context);
  await vs.context.workspaceState.update('ghostcoder.lastUrl', site.url);
});
test.after(async () => { await site.close(); await ollama.close(); });
const C = (n, ...a) => vs.registry[n](...a);

test('translated CSS / XPath find the same single element Playwright finds', { skip, timeout: 60000 }, async () => {
  const { loadPlaywright } = require('../../lib/capture');
  const { chromium } = loadPlaywright(path.join(__dirname, '..', '..'));
  const browser = await chromium.launch();
  const page = await browser.newPage();
  try {
    const checks = async (url, locs) => {
      await page.goto(site.url + url);
      for (const code of locs) {
        const t = F.translateLocator(code);
        const pwEl = await eval(`page.${code}`).elementHandle();
        const same = await page.evaluate(([t, el]) => {
          let list;
          if (t.css && !t.xpath) list = [...document.querySelectorAll(t.css)];
          else { const r = document.evaluate(t.xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); list = []; for (let i = 0; i < r.snapshotLength; i++) list.push(r.snapshotItem(i)); }
          const pick = t.nth == null ? (list.length === 1 ? list[0] : null) : t.nth === -1 ? list[list.length - 1] : list[t.nth];
          return pick === el ? 'same' : `found ${list.length}`;
        }, [t, pwEl]);
        assert.strictEqual(same, 'same', `${code} → ${JSON.stringify(t)}`);
      }
    };
    await checks('', ["locator('[data-test=\"username\"]')", "getByPlaceholder('Password')", "getByRole('button', { name: 'Login' })", "locator('#user-name')"]);
    await checks('inventory.html', ["locator('.inventory_item button').nth(1)", "locator('.inventory_item button').first()", "locator('.inventory_item button').last()", "getByText('Products')", "locator('[data-test=\"title\"]')"]);
  } finally { await browser.close(); }
});

test('🔁 export a GhostCoder test to Cypress, Selenium and WebdriverIO (resolved locators carried over)', async () => {
  vs.root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-v10-'));
  fs.mkdirSync(path.join(vs.root, 'tests'));
  const d = vs.open(path.join(vs.root, 'tests', 'login.spec.ts'), "import { test, expect } from '@playwright/test';\n\n// TC-1: login works\n// 1. Open https://s.com/\n// 2. Enter \"standard_user\" in the username input\n// 3. Click the login button\n// Expected: the page url contains inventory\n");
  await C('ghostcoder.writeTest', d.uri, 2);
  d.text = d.text.replace("locator('TODO: username input')", "locator('[data-test=\"username\"]')");
  assert.ok(vs.lensTitles(d).includes('🔁 Cypress / Selenium / WDIO'));
  const cy = await C('ghostcoder.exportFramework', d.uri, 'cypress');
  assert.match(fs.readFileSync(cy.file, 'utf8'), /cy\.get\('\[data-test="username"\]'\)\.clear\(\)\.type\('standard_user'\)/);
  assert.strictEqual(cy.todos, 1);
  const se = await C('ghostcoder.exportFramework', d.uri, 'selenium');
  assert.strictEqual(path.basename(se.file), 'LoginTest.java');
  const wd = await C('ghostcoder.exportFramework', d.uri, 'wdio');
  assert.match(path.relative(vs.root, wd.file).replace(/\\/g, '/'), /^exports\/webdriverio\/login\.e2e\.js$/);
});

test('side panel lists test files and tests with status', async () => {
  vs.root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-v10-'));
  fs.mkdirSync(path.join(vs.root, 'tests'));
  fs.writeFileSync(path.join(vs.root, 'tests', 'a.spec.ts'), "import { test } from '@playwright/test';\n\ntest('one', async ({ page }) => {\n  await page.locator('TODO: x').click();\n});\n\ntest('two', async ({ page }) => {});\n");
  const tree = vs.trees.ghostcoderTests;
  tree.refresh();
  const files = await tree.getChildren();
  assert.strictEqual(files.length, 1);
  const fi = tree.getTreeItem(files[0]);
  assert.strictEqual(fi.label, 'a.spec.ts');
  assert.match(fi.description, /2 test\(s\) · ⚠️ 1 TODO/);
  const tests = await tree.getChildren(files[0]);
  const items = tests.map((t) => tree.getTreeItem(t));
  assert.deepStrictEqual(items.map((i) => [i.label, i.iconPath.id]), [['one', 'warning'], ['two', 'circle-large-outline']]);
  assert.deepStrictEqual(items[1].command.arguments, [path.join(vs.root, 'tests', 'a.spec.ts'), 6]);
});
