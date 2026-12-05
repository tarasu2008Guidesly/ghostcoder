'use strict';
const test = require('node:test');
const assert = require('node:assert');
const A = require('../../lib/api');
const Au = require('../../lib/auth');
const E = require('../../lib/exporters');
const P = require('../../lib/plan');
const { readSheets } = require('../../lib/xlsxread');

test('curl: method, headers, JSON body; token goes to process.env', () => {
  const r = A.parseCurl(`curl -X POST 'https://api.x.com/v1/users' \\\n  -H 'Content-Type: application/json' -H "Authorization: Bearer abc.def" \\\n  --data-raw '{"name":"Ravi"}'`);
  assert.strictEqual(r.method, 'POST');
  assert.strictEqual(r.url, 'https://api.x.com/v1/users');
  const t = A.curlToTest(r);
  assert.match(t.code, /request\.post\('https:\/\/api\.x\.com\/v1\/users'/);
  assert.match(t.code, /Bearer \$\{process\.env\.API_TOKEN \?\? ''\}/);
  assert.doesNotMatch(t.code, /abc\.def/);
  assert.deepStrictEqual(t.env, ['API_TOKEN']);
  assert.match(t.code, /"name": "Ravi"/);
  assert.strictEqual(A.parseCurl('curl https://x.com/a -d "a=1&b=2"').method, 'POST');
  assert.match(A.curlToTest(A.parseCurl('curl https://x.com/a -d "a=1&b=2"')).code, /form: \{/);
  assert.match(A.curlToTest(A.parseCurl('curl -u qa:secret https://x.com/a')).code, /API_USER/);
  assert.doesNotMatch(A.curlToTest(A.parseCurl('curl -u qa:secret https://x.com/a')).code, /secret/);
  assert.strictEqual(A.parseCurl('not a curl'), null);
});

const YAML = `openapi: 3.0.0
info:
  title: Pet API
servers:
  - url: https://pets.example.com/v1
components:
  securitySchemes:
    bearer:
      type: http
      scheme: bearer
  schemas:
    Pet:
      type: object
      required: [name]
      properties:
        id:
          type: integer
          readOnly: true
        name:
          type: string
          example: Rex
security:
  - bearer: []
paths:
  /pets:
    get:
      summary: List pets
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema:
                type: array
                items:
                  $ref: '#/components/schemas/Pet'
    post:
      requestBody:
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/Pet'
      responses:
        '201':
          description: created
  /pets/{petId}:
    delete:
      parameters:
        - name: petId
          in: path
          required: true
          schema:
            type: integer
      responses:
        '204':
          description: gone
`;

test('OpenAPI (YAML and JSON) → one test per operation with sample bodies and expected status', () => {
  const spec = A.parseSpec(YAML);
  assert.ok(spec);
  const out = A.openApiToTests(spec);
  assert.deepStrictEqual(out.tests.map((t) => t.id), ['GET /pets', 'POST /pets', 'DELETE /pets/{petId}']);
  assert.match(out.tests[1].code, /"name": "Rex"/);
  assert.doesNotMatch(out.tests[1].code, /"id"/);
  assert.match(out.tests[1].code, /toBe\(201\)/);
  assert.match(out.tests[2].code, /\/pets\/1`/);
  assert.match(out.file, /const BASE = process\.env\.API_BASE_URL \?\? 'https:\/\/pets\.example\.com\/v1'/);
  assert.deepStrictEqual(out.env, ['API_BASE_URL', 'API_TOKEN']);
  const json = A.parseSpec(JSON.stringify(spec));
  assert.strictEqual(A.openApiToTests(json, { only: ['GET /pets'] }).tests.length, 1);
  assert.strictEqual(A.parseSpec('name: not a spec'), null);
});

test('login once: setup file reads env, config gets a setup project', () => {
  const f = Au.setupFile({ known: { 'username input': "getByPlaceholder('Username')" }, afterLoginUrl: 'inventory' });
  assert.match(f, /process\.env\.APP_PASSWORD/);
  assert.match(f, /getByPlaceholder\('Username'\)\.fill\(username\)/);
  assert.match(f, /TODO: password input/);
  assert.match(f, /storageState\(\{ path: authFile \}\)/);
  const cfg = "export default defineConfig({\n  projects: [\n    {\n      name: 'chromium',\n      use: { ...devices['Desktop Chrome'] },\n    },\n    // {\n    //   use: { ...devices['Desktop Firefox'] },\n    // },\n  ],\n});\n";
  const r = Au.patchConfig(cfg);
  assert.ok(r.changed);
  assert.match(r.text, /name: 'setup'/);
  assert.match(r.text, /storageState: 'playwright\/\.auth\/user\.json' \},\n\s+dependencies: \['setup'\],/);
  assert.match(r.text, /\/\/   use: \{ \.\.\.devices\['Desktop Firefox'\] \},/);
  assert.strictEqual(Au.patchConfig(r.text).changed, false);
  assert.strictEqual(Au.patchConfig('module.exports = {}').changed, false);
  assert.strictEqual(Au.addLines('node_modules\n', ['node_modules', '.env']), 'node_modules\n.env\n');
  assert.match(Au.markLoggedOut("import { test } from '@playwright/test';\ntest('a', async () => {});"), /^import[^\n]*\n\n[^\n]*\ntest\.use\(\{ storageState/);
});

test('exports: xlsx has both sheets, TestRail and Xray CSV have one row per step', () => {
  const c = [{ id: 'TC-1', title: 'login', type: 'Happy', priority: 'L0', automated: 'Yes', description: 'd', preconditions: ['p'], testData: ['user: a'], steps: ['Open x', 'Click y'], expected: ['url has inventory'], file: 'tests/login.spec.ts' }];
  const sheets = readSheets(E.toXlsx(c));
  assert.deepStrictEqual(sheets.map((s) => s.name), ['Test Cases', 'Steps']);
  assert.strictEqual(sheets[1].rows.length, 3);
  const tr = E.toTestRailCsv(c).trim().split('\r\n');
  assert.strictEqual(tr.length, 3);
  assert.match(tr[1], /"TC-1","login","tests > login","Test Case \(Steps\)","Functional","Critical"/);
  const x = E.toXrayCsv(c).trim().split(/\r\n(?=")/);
  assert.match(x[0], /Test ID","Summary/);
  assert.match(E.toXrayCsv(c), /"1","","","","","","Click y","","url has inventory"/);
});

test('"$APP_PASSWORD" in a step is read from the environment', () => {
  const plan = P.normalize({ steps: [{ action: 'open', value: 'https://s.com/' }, { action: 'fill', target: 'password input', value: '$APP_PASSWORD' }, { action: 'click', target: 'login button' }] }, 'login', { startUrl: 'https://s.com/' });
  assert.match(P.toCode(plan), /\.fill\(process\.env\.APP_PASSWORD \?\? ''\)/);
});
