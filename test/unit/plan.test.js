const test = require('node:test');
const assert = require('node:assert');
const P = require('../../lib/plan');

const TC = 'login PASS with correct username and password and click on two products and add to cart';
const WEAK = { title: 'login and add to cart', type: 'Negative', description: 'x', preconditions: [], steps: [
  { action: 'navigate', target: '', value: '/login' }, { action: 'check', target: 'error message', value: '' },
  { action: 'type', target: 'username input', value: 'standard_user' }, { action: 'type', target: 'password input', value: 'secret_sauce' },
  { action: 'click', target: 'login button' }, { action: 'click', target: 'product sort dropdown' },
  { action: 'click', target: 'product add to cart button' }, { action: 'click', target: 'close browser button' }] };

test('weak model plan is corrected: two products, no sort/error/close, badge check, start URL, title, type', () => {
  const p = P.normalize(WEAK, TC, { startUrl: 'https://www.saucedemo.com/' });
  const s = p.steps.map(P.sentence);
  assert.deepStrictEqual(s, [
    'Open https://www.saucedemo.com/', 'Enter "standard_user" in the username input', 'Enter "secret_sauce" in the password input',
    'Click the login button', 'Click the first product add to cart button', 'Click the second product add to cart button', 'Verify the cart badge shows "2"']);
  assert.strictEqual(p.title, TC);
  assert.strictEqual(p.type, 'Happy');
});

test('model that forgot the products entirely still gets two product steps', () => {
  const p = P.normalize({ steps: [{ action: 'open', value: '/' }, { action: 'click', target: 'login button' }] }, TC, { startUrl: 'https://x.com/' });
  assert.strictEqual(p.steps.filter((s) => /product add to cart/.test(s.target)).length, 2);
});

test('"three items" → three ordinal steps', () => {
  const p = P.normalize({ steps: [{ action: 'click', target: 'item add to cart button' }] }, 'add three items to the cart', { startUrl: 'https://x.com/' });
  assert.deepStrictEqual(p.steps.filter((s) => s.action === 'click').map((s) => s.target), ['first item add to cart button', 'second item add to cart button', 'third item add to cart button']);
  assert.ok(p.steps.some((s) => s.target === 'cart badge' && s.value === '3'));
});

test('not JSON → null', () => { assert.strictEqual(P.normalize('sorry, I cannot', TC, {}), null); });

test('code from a plan is one test.step per step and round-trips through the block', () => {
  const p = P.normalize(WEAK, TC, { startUrl: 'https://www.saucedemo.com/' });
  const code = P.toCode(p);
  assert.strictEqual((code.match(/test\.step\(/g) || []).length, p.steps.length);
  assert.match(code, /toHaveText\('2'\)/);
  const back = P.planFromBlock(P.planBlock(p, { id: 'TC-1', mark: 'GhostCoder TC' }), p.title);
  assert.deepStrictEqual(back.steps, p.steps);
  assert.deepStrictEqual(back.failed, []);
});

test('clearly written steps become a plan without the model; Gherkin does not', () => {
  const d = ['1. Open https://x.com/', '2. Enter "a" in the username input', '3. Click the login button', 'Expected: the cart badge shows "1"'];
  const p = P.planFromDetails('t', d, {});
  assert.ok(p);
  assert.strictEqual(p.steps.length, 4);
  assert.strictEqual(P.planFromDetails('t', ['Given the user is on the login page', 'When they log in', 'Then they see the dashboard']), null);
});

test('edited sentences parse in both wordings', () => {
  assert.deepStrictEqual(P.parseSentence('The cart badge shows "2".'), { action: 'expectText', target: 'cart badge', value: '2' });
  assert.deepStrictEqual(P.parseSentence('Verify the cart badge shows "2"'), { action: 'expectText', target: 'cart badge', value: '2' });
  assert.deepStrictEqual(P.parseSentence('Verify the page URL contains "inventory"'), { action: 'expectUrl', target: '', value: 'inventory' });
  assert.deepStrictEqual(P.parseSentence('6. Click the third product add to cart button.'), { action: 'click', target: 'third product add to cart button', value: '' });
});
