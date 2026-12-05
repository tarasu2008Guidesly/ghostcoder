const test = require('node:test');
const assert = require('node:assert');
const tc = require('../../lib/tc');

const SRC = `import { test, expect } from '@playwright/test';

// TC-104: login fails with wrong password
test('login fails with wrong password', async ({ page }) => {
  await page.goto('https://x.com/');
  await page.locator('#user').fill('wronguser');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toContainText('Invalid');
});
`;

test('adds one TC block, takes the id from the comment, and is stable on rerun', () => {
  const a = tc.upsertBlocks(SRC).text;
  assert.strictEqual((a.match(/\/\*\*/g) || []).length, 1);
  assert.match(a, /TC-104: login fails with wrong password/);
  assert.match(a, /Type: Negative/);
  assert.strictEqual(tc.upsertBlocks(a).text, a);
});

test('Windows line endings: no duplicate blocks, CRLF kept', () => {
  const crlf = SRC.replace(/\n/g, '\r\n');
  const a = tc.upsertBlocks(crlf).text;
  const b = tc.upsertBlocks(a).text;
  assert.strictEqual(a, b);
  assert.strictEqual((b.match(/\/\*\*/g) || []).length, 1);
  assert.ok(!/[^\r]\n/.test(b));
});

test('stacked duplicate blocks from old versions collapse into one', () => {
  const block = tc.upsertBlocks(SRC).text.match(/\/\*\*[\s\S]*?\*\/\n/)[0];
  const stacked = tc.upsertBlocks(SRC).text.replace(block, block + block + block);
  assert.strictEqual((tc.upsertBlocks(stacked).text.match(/\/\*\*/g) || []).length, 1);
});

test('"PASS" titles are Happy even with .not. and error words in the body', () => {
  const s = "test('login PASS with correct user', async ({ page }) => {\n  await expect(page.locator('#error')).not.toBeVisible();\n});\n";
  assert.match(tc.upsertBlocks(s).text, /Type: Happy/);
});

test('Verify-steps keep their wording as expected results', () => {
  const s = "test('t', async ({ page }) => {\n  await test.step('Click the login button', async () => {\n    await page.locator('#b').click();\n  });\n  await test.step('Verify the cart badge shows \"2\"', async () => {\n    await expect(page.locator('#x')).toHaveText('2');\n  });\n});\n";
  const out = tc.upsertBlocks(s).text;
  assert.match(out, /Expected result:\n \*   - The cart badge shows "2"\./);
  assert.match(out, /Steps:\n \*   1\. Click the login button\./);
});
