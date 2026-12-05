const test = require('node:test');
const assert = require('node:assert');
const pom = require('../../lib/pom');

const TEST = `import { test, expect } from '@playwright/test';
test('t', async ({ page }) => {
  await page.goto('https://s.com/');
  await page.locator('[data-test="username"]').fill('a');
  await page.locator('[data-test="password"]').fill('b');
  await page.locator('[data-test="login-button"]').click();
  await expect(page.locator('[data-test="title"]')).toHaveText('Products');
});
`;
const pages = { '[data-test="title"]': 'https://s.com/inventory.html' };

test('splits by page, adds imports, variables and goto/login', () => {
  const r = pom.convert({ text: TEST, testFile: '/p/tests/t.spec.ts', pagesDir: '/p/pages', pageOf: (c) => pages[c.match(/\[.*\]/)[0]] || 'https://s.com/', defaultUrl: 'https://s.com/', readFile: () => null });
  assert.deepStrictEqual(r.files.map((f) => f.className), ['LoginPage', 'InventoryPage']);
  assert.match(r.text, /import \{ LoginPage \} from '\.\.\/pages\/login\.page';/);
  assert.match(r.text, /const loginPage = new LoginPage\(page\);/);
  assert.match(r.text, /await loginPage\.goto\(\);/);
  assert.match(r.text, /expect\(inventoryPage\.title\)/);
  assert.match(r.files[0].content, /async login\(username: string, password: string\)/);
});

test('reuses an existing page file, keeps the user\'s code, no goto() if the class has none', () => {
  const existing = "import { type Page, type Locator } from '@playwright/test';\nexport class LoginPage {\n  readonly userName: Locator;\n  constructor(readonly page: Page) {\n    this.userName = page.locator('[data-test=\"username\"]');\n  }\n  async mine() { return 1; }\n}\n";
  const r = pom.convert({ text: TEST.replace(/\n  await expect[^\n]*/, ''), testFile: '/p/tests/t.spec.ts', pagesDir: '/p/pages', pageOf: () => 'https://s.com/', defaultUrl: 'https://s.com/', existingPages: [{ file: '/p/pages/LoginPage.ts', src: existing }], readFile: (f) => (f.endsWith('LoginPage.ts') ? existing : null) });
  assert.strictEqual(r.files[0].file, '/p/pages/LoginPage.ts');
  assert.match(r.files[0].content, /async mine\(\)/);
  assert.match(r.text, /loginPage\.userName\.fill/);
  assert.match(r.text, /page\.goto\('https:\/\/s\.com\/'\)/);
});
