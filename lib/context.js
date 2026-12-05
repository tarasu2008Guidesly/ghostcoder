// Context engine: works out what kind of file is being edited, gives the model rules for that
// file type, and indexes the project's existing page objects (their names AND locator expressions).

const path = require('path');

// ---------- file roles ----------

function fileRole(fileName, languageId) {
  const f = fileName.replace(/\\/g, '/').toLowerCase();
  const base = path.basename(f);
  if (/^\.env(\..*)?$/.test(base)) return 'env';
  if (/playwright\.config\.[jt]s$/.test(base) || /cypress\.config\.[jt]s$/.test(base)) return 'pw-config';
  if (/\/\.github\/workflows\/.+\.ya?ml$/.test(f) || /\.gitlab-ci\.ya?ml$/.test(base) || /azure-pipelines\.ya?ml$/.test(base) || base === 'jenkinsfile') return 'ci';
  if (['package.json', 'tsconfig.json', 'jsconfig.json', '.eslintrc.json', '.prettierrc', '.prettierrc.json'].includes(base)) return 'config';
  if (/\.(spec|test)\.[cm]?[jt]sx?$/.test(base) || /\/(e2e|tests?|specs?)\/.+\.[cm]?[jt]sx?$/.test(f) && !/\/(pages?|page-objects?|pageobjects|pom|utils?|helpers?|fixtures?|support)\//.test(f)) return 'test';
  if (/\/(pages?|page-objects?|pageobjects|pom)\//.test(f) || /\.page\.[jt]s$/.test(base) || /page\.[jt]s$/.test(base) && /[a-z]page\.[jt]s$/.test(base)) return 'page-object';
  if (languageId === 'json' || languageId === 'jsonc' || base.endsWith('.json')) {
    if (/\/(data|test-?data|fixtures?|mocks?|payloads?)\//.test(f)) return 'test-data';
    return 'json';
  }
  if (/\/(utils?|helpers?|support|lib|common)\//.test(f)) return 'utils';
  if (/\/fixtures?\//.test(f)) return 'fixtures';
  return 'code';
}

const RULES = {
  test: [
    'Playwright + TypeScript test file.',
    'Each test: test(\'<title>\', async ({ page }) => { ... }) with one test.step per user action.',
    'Prefer locators from the existing page objects listed below.',
    "If a locator is unknown, write page.locator('TODO: <short description>') e.g. page.locator('TODO: email input'). Never invent CSS ids or XPath.",
    'Read credentials and secrets from process.env, never hardcode them.',
    'Every test must assert with expect(). No waitForTimeout.',
  ],
  'page-object': [
    'Page Object Model class for Playwright.',
    'Constructor takes page: Page. Expose locators as readonly properties and user actions as async methods.',
    'No expect() assertions inside page objects.',
    "Prefer getByRole / getByLabel / getByTestId. Unknown locators: this.page.locator('TODO: <short description>').",
  ],
  utils: [
    'Reusable helper/utility module for a test automation project.',
    'For Excel test data reuse readExcel(file, sheet) if it exists; for CSV/JSON data use fs + JSON.parse, no extra packages.',
    'Small, pure, typed functions with a one-line JSDoc each. Export every function.',
    'No hardcoded URLs, credentials or test data; take them as parameters or read process.env.',
  ],
  fixtures: [
    'Playwright fixtures file: use test.extend<...>() to provide page objects and logged-in state.',
  ],
  'test-data': [
    'JSON test data file. Output must be valid JSON only, no comments, no trailing commas.',
    'Use realistic but fake values. Include valid, invalid (negative) and boundary records when the structure allows.',
    'Never include real passwords, tokens or personal data.',
  ],
  json: ['Valid JSON only. No comments. No trailing commas.'],
  config: ['Configuration file. Follow the official schema for this file. Valid syntax only. Keep existing keys.'],
  'pw-config': [
    'Playwright config (defineConfig). Use baseURL from process.env.BASE_URL, retries on CI, html + list reporters,',
    'trace: on-first-retry, screenshot: only-on-failure, and projects for chromium/firefox/webkit or mobile when relevant.',
  ],
  ci: ['CI pipeline file for running Playwright tests: install deps, npx playwright install --with-deps, run tests, upload the HTML report as an artifact. Secrets via the CI secret store.'],
  env: ['.env file: KEY=value lines only. Use obvious placeholders (e.g. TEST_USER=your-test-user). Never real secrets.'],
  code: [],
};

const COMMENTLESS = new Set(['test-data', 'json', 'config']);

function commentPrefix(languageId, role) {
  if (role === 'env') return '# ';
  const hash = ['python', 'shellscript', 'ruby', 'perl', 'r', 'yaml', 'dockerfile', 'makefile', 'powershell',
    'coffeescript', 'elixir', 'julia', 'toml', 'nim', 'properties', 'dotenv', 'ini'];
  const dash = ['sql', 'lua', 'haskell', 'ada', 'elm'];
  if (hash.includes(languageId)) return '# ';
  if (dash.includes(languageId)) return '-- ';
  if (['latex', 'tex', 'matlab', 'erlang'].includes(languageId)) return '% ';
  if (['html', 'xml', 'vue', 'svelte', 'markdown'].includes(languageId)) return null;
  return '// ';
}

// ---------- page object index ----------

const LOC_EXPR = /(getBy(?:Role|Label|TestId|Placeholder|Text|AltText|Title)\((?:[^()]|\([^()]*\))*\)|locator\((?:[^()]|\([^()]*\))*\)|frameLocator\((?:[^()]|\([^()]*\))*\)(?:\.\w+\((?:[^()]|\([^()]*\))*\))*)/;

function parsePageObject(text, relPath) {
  const classes = [];
  const classRe = /class\s+(\w+)[^{]*\{/g;
  let m;
  while ((m = classRe.exec(text))) {
    const name = m[1];
    const props = [];
    const methods = [];
    const locators = [];
    const body = text.slice(m.index);
    // property = page.getBy...(...)  |  this.prop = page.locator(...)  |  get prop() { return this.page.getBy...(...) }
    const propRe = new RegExp(String.raw`(?:this\.)?(\w+)\s*(?::\s*Locator\s*)?=\s*(?:\(\)\s*=>\s*)?(?:this\.)?page\.` + LOC_EXPR.source, 'g');
    let p;
    while ((p = propRe.exec(body))) {
      if (!props.includes(p[1])) { props.push(p[1]); locators.push({ prop: p[1], expr: p[2] }); }
    }
    const getRe = new RegExp(String.raw`get\s+(\w+)\s*\(\)\s*(?::\s*\w+\s*)?\{\s*return\s+(?:this\.)?page\.` + LOC_EXPR.source, 'g');
    while ((p = getRe.exec(body))) {
      if (!props.includes(p[1])) { props.push(p[1]); locators.push({ prop: p[1], expr: p[2] }); }
    }
    // readonly emailInput: Locator;  (assigned in constructor, maybe already captured)
    const declRe = /readonly\s+(\w+)\s*:\s*Locator/g;
    while ((p = declRe.exec(body))) if (!props.includes(p[1])) props.push(p[1]);
    const methRe = /async\s+(\w+)\s*\(([^)]*)\)/g;
    while ((p = methRe.exec(body))) {
      if (p[1] === 'constructor') continue;
      const args = p[2].split(',').map((a) => a.split(':')[0].replace(/[?=].*$/, '').trim()).filter(Boolean);
      methods.push(`${p[1]}(${args.join(', ')})`);
    }
    classes.push({ name, file: relPath, props, methods, locators });
  }
  return classes;
}

function summary(classes, maxChars = 1500) {
  const lines = classes.map((c) => {
    const parts = [];
    if (c.props.length) parts.push(c.props.join(', '));
    if (c.methods.length) parts.push(c.methods.join(', '));
    return `${c.name} (${c.file}): ${parts.join('; ')}`;
  });
  let out = '';
  for (const l of lines) {
    if (out.length + l.length > maxChars) break;
    out += l + '\n';
  }
  return out.trim();
}

// Turn page-object locators into the same element shape used by the capture flow.
function poElements(classes) {
  const out = [];
  for (const c of classes) {
    for (const l of c.locators) {
      out.push({
        source: 'pageobject',
        name: l.prop,
        testId: null, label: null, placeholder: null, nameAttr: null, id: null, text: null, type: null,
        role: /Button|Btn$/i.test(l.prop) ? 'button' : /Link$/i.test(l.prop) ? 'link' : /(Input|Field|Box)$/i.test(l.prop) ? 'textbox' : /(Error|Alert|Message|Toast)$/i.test(l.prop) ? 'alert' : null,
        locator: { code: l.expr, strategy: 'pageobject', verified: true },
        confidence: 'existing',
        codeRef: `${c.file} → ${c.name}.${l.prop}`,
      });
    }
  }
  return out;
}

// Build the rules header that goes in front of the prompt.
function header({ fileName, languageId, role, rulesFile, poSummary, task, dataDriven = false, startUrl = '' }) {
  const cp = commentPrefix(languageId, role) || '// ';
  const lines = [`File: ${path.basename(fileName)} (${role})`];
  (RULES[role] || []).forEach((r) => lines.push(r));
  if (role === 'test' && dataDriven) {
    lines.push("Data-driven: loop over readExcel rows: for (const row of readExcel('test-data/<name>.xlsx', '<Sheet>')) { test(`${row.tcId}: ${row.scenario}`, async ({ page }) => { ... row.<column> ... }); }");
  }
  if (task) {
    lines.push(`TASK: below the comment "${task}", write the COMPLETE test: test('${task.replace(/^[^:]+:\s*/, '').replace(/'/g, "\\'")}', async ({ page }) => { ... });`);
    lines.push('Use test(...) — not describe(...). Every action in its own "await test.step(\'…\', async () => { … });". page.goto first, TODO locators for unknown elements, at least two expect() checks, close every bracket.');
    lines.push('Do not repeat the TC comment and do not add comments to code lines.');
    const go = startUrl || '/';
    if (startUrl) lines.push(`Start page: ${startUrl}`);
    lines.push('Write only the steps this TC describes, in order. Check for an error message only if the TC is about an error. No step to close the browser.');
    lines.push(`Shape: test('title', async ({ page }) => { await test.step('Open the page', async () => { await page.goto('${go}'); }); /* one test.step per action in the TC */ });`);
  }
  if (poSummary && ['test', 'fixtures', 'page-object'].includes(role)) {
    lines.push('Existing page objects:');
    poSummary.split('\n').forEach((l) => lines.push('  ' + l));
  }
  if (rulesFile) {
    lines.push('Project rules:');
    rulesFile.split(/\r?\n/).slice(0, 40).forEach((l) => lines.push('  ' + l));
  }
  return lines.map((l) => cp + l).join('\n') + '\n';
}

// Lines the model must never copy into the file (our own instructions).
const HEADER_LINE = /^\s*(?:\/\/|#|--|%|;)\s*(?:File: .+\(\w[\w-]*\)|Playwright \+ TypeScript test file\.|Each test: |Prefer locators from|If a locator is unknown|Read credentials and secrets|Every test must assert|Use test\(\.\.\.\)|Do not repeat the TC comment|Shape: |Start page: |Existing page objects:|TASK: |Include page\.goto|Project rules:|Data-driven: |Page Object Model class|Constructor takes page|No expect\(\) assertions|Prefer getByRole|Reusable helper|Small, pure, typed|No hardcoded URLs|For Excel test data|JSON test data file|Use realistic but fake|Never include real|Valid JSON only|Configuration file\.|Playwright config \(defineConfig\)|trace: on-first-retry|CI pipeline file|\.env file: |Playwright fixtures file|\s{2}\w+Page \([^)]*\): )/;

function stripHeaderEcho(text, header = '') {
  const own = new Set(header.split('\n').map((l) => l.trim()).filter(Boolean));
  return text.split('\n').filter((l) => !own.has(l.trim()) && !HEADER_LINE.test(l)).join('\n');
}

module.exports = { fileRole, RULES, COMMENTLESS, commentPrefix, parsePageObject, summary, poElements, header, stripHeaderEcho };
