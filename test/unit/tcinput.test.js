const test = require('node:test');
const assert = require('node:assert');
const T = require('../../lib/tcinput');

const DOC = `import { test, expect } from '@playwright/test';

// TC-104: login PASS and add two products to cart

// TC: add one product
// 1. Open https://x.com/
// Expected: the cart badge shows "1"

// Scenario: locked user
// Given the login page
// Then an error is shown

/* SPRIN-2046: checkout with empty cart
 * 1. Open the cart
 */

// TODO: refactor
// Step 1: not a test case
/**
 * TC-009: an existing GhostCoder block
 * (GhostCoder TC — edit)
 */
test('x', async () => {});
`;

test('finds every test-case shape and ignores TODO/Step/GhostCoder blocks', () => {
  const c = T.findCases(DOC.split('\n'));
  assert.deepStrictEqual(c.map((x) => [x.id, x.title, x.details.length]), [
    ['TC-104', 'login PASS and add two products to cart', 0],
    [null, 'add one product', 2],
    [null, 'locked user', 2],
    ['SPRIN-2046', 'checkout with empty cart', 1],
  ]);
});

test('next free id', () => { assert.strictEqual(T.nextId(DOC), 'TC-105'); });

test('CSV / sheet rows → test cases with steps and expected results', () => {
  const csv = 'TC ID,Title,Preconditions,Steps,Test Data,Expected Result\n101,Login works,User exists,"1. Open https://x.com/\n2. Click the login button",user=a,Dashboard is visible\n,Skipped row has no title,,,,\n';
  const cases = T.casesFromSheet(T.parseCsv(csv));
  assert.strictEqual(cases.length, 2);
  assert.strictEqual(cases[0].id, 'TC-101');
  assert.ok(cases[0].details.includes('2. Click the login button'));
  assert.ok(cases[0].details.includes('Expected: Dashboard is visible'));
});
