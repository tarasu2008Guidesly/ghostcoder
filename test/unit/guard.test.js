const test = require('node:test');
const assert = require('node:assert');
const { guardTestCode } = require('../../lib/guard');
const ctx = require('../../lib/context');

test('repairs the small-model output seen in practice', () => {
  const raw = `import { readExcel } from '../../utils';
describe('login fails', async ({ page }) => { // TC-104: login fails
  test.step('navigate', async () => { // TC-104: login fails
    await page.goto('https://example.com/login'); // TC-104: login fails
  });
  test.step('enter', async () => {
    await page.locator('input[name="username"]').fill('a');
  });
  test.step('close the browser', async () => {
    await page.close();
  });
});`;
  const out = guardTestCode(raw);
  assert.doesNotMatch(out, /describe\(|TC-104|readExcel|page\.close|close the browser/);
  assert.match(out, /^test\('login fails', async \(\{ page \}\) =>/m);
  assert.match(out, /await test\.step\('navigate'/);
  assert.match(out, /goto\('\/login'\)/);
  assert.match(out, /locator\('TODO: username input'\)/);
});

test('known selectors stay; good code is untouched', () => {
  const g = "test('ok', async ({ page }) => {\n  await test.step('Open', async () => {\n    await page.goto('/login');\n  });\n});";
  assert.strictEqual(guardTestCode(g), g);
  const out = guardTestCode("test('x', async ({ page }) => {\n  await page.locator('[data-test=\"login-button\"]').click();\n});", { known: '[data-test="login-button"]' });
  assert.match(out, /\[data-test="login-button"\]/);
});

test('copied instruction lines are removed', () => {
  const header = ctx.header({ fileName: 'a.spec.ts', languageId: 'typescript', role: 'test', task: 'TC-1: x', startUrl: 'https://x.com/' });
  const echoed = header + "test('x', async ({ page }) => {});";
  assert.strictEqual(ctx.stripHeaderEcho(echoed, header).trim(), "test('x', async ({ page }) => {});");
  assert.doesNotMatch(header, /TODO: error message/);
});
