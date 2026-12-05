'use strict';
const test = require('node:test');
const assert = require('node:assert');
const T = require('../../lib/tcinput');
const P = require('../../lib/plan');
const I = require('../../lib/imports');

test('plain request comments are test cases', () => {
  assert.deepStrictEqual(T.parseHead('create test case for login'), { id: null, title: 'login', request: true });
  assert.strictEqual(T.parseHead('Write a playwright test to add two products to cart').title, 'add two products to cart');
  assert.strictEqual(T.parseHead('automate the login flow').title, 'login flow');
  assert.strictEqual(T.parseHead('test that login fails with a wrong password').title, 'login fails with a wrong password');
  for (const s of ['helper to format dates', 'add two products', 'create a new user object', 'TODO: create test for x']) assert.strictEqual(T.parseHead(s), null, s);
  const c = T.findCases(['// create test case for login', '// enter standard_user', '// verify products page', '', 'const x = 1;']);
  assert.strictEqual(c.length, 1);
  assert.deepStrictEqual(c[0].details, ['enter standard_user', 'verify products page']);
});

test('scenario variants: wrong password, empty fields, long input', () => {
  const plan = P.normalize({ steps: [
    { action: 'open', value: 'https://s.com/' }, { action: 'fill', target: 'username input', value: 'standard_user' },
    { action: 'fill', target: 'password input', value: 'secret_sauce' }, { action: 'click', target: 'login button' }, { action: 'expectUrl', value: 'inventory' }] },
  'login works', { startUrl: 'https://s.com/' });
  const v = P.variants(plan);
  assert.deepStrictEqual(v.map((x) => x.type), ['Negative', 'Negative', 'Negative', 'Boundary']);
  for (const x of v) {
    assert.strictEqual(x.steps.at(-1).target, 'error message');
    assert.ok(!x.steps.some((s) => s.action === 'expectUrl'));
    assert.ok(P.toCode(x).includes("test('"));
  }
  assert.strictEqual(v[1].steps[1].value, '');
});

test('accessibility and screenshot steps round-trip', () => {
  const plan = P.normalize({ steps: [{ action: 'open', value: '/' }, { action: 'a11y' }, { action: 'screenshot' }] }, 'home page is accessible', { startUrl: 'https://s.com/' });
  const code = P.toCode(plan);
  assert.match(code, /new AxeBuilder\(\{ page \}\)\.analyze\(\)/);
  assert.match(code, /toHaveScreenshot\(\)/);
  for (const st of plan.steps.slice(1)) assert.strictEqual(P.parseSentence(P.sentence(st)).action, st.action);
  assert.deepStrictEqual(I.missing(code, 'esm'), ["import AxeBuilder from '@axe-core/playwright';"]);
  assert.deepStrictEqual(I.missing("import AxeBuilder from '@axe-core/playwright';\n" + code, 'esm'), []);
});
