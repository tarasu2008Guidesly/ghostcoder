const path = require('path');
// Plain-English test cases from Playwright code.
// Reads each test() block, translates actions/assertions into Steps and Expected results,
// and writes a /** TC ... */ comment block above the test. Works offline (no model needed).

const MARK = 'GhostCoder TC';

// ---------- parsing ----------

function findMatching(text, openIdx) {
  // openIdx points at '{' ; returns index of matching '}' (skips strings/comments/template literals roughly)
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    const two = text.slice(i, i + 2);
    if (two === '//') { const n = text.indexOf('\n', i); i = n < 0 ? text.length : n; continue; }
    if (two === '/*') { const n = text.indexOf('*/', i + 2); i = n < 0 ? text.length : n + 1; continue; }
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) { if (text[j] === '\\') j++; j++; }
      i = j; continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

// Find the '{' that opens the function body (after '=>' or 'function(...)'), not the '{ page }' params.
function bodyBrace(text, from) {
  const arrow = text.indexOf('=>', from);
  const fn = text.slice(from).search(/function\s*\w*\s*\(/);
  let start = arrow;
  if (fn >= 0 && (arrow < 0 || from + fn < arrow)) {
    const close = text.indexOf(')', from + fn);
    start = close;
  }
  if (start < 0) return -1;
  return text.indexOf('{', start);
}

const TEST_RE = /(^|\n)([ \t]*)(test|it)(?:\.(?:only|skip|fixme|fail))?\(\s*(['"`])((?:\\.|(?!\4).)*)\4\s*,/g;

function parseTests(text) {
  text = text.replace(/\r\n/g, '\n');
  const tests = [];
  let m;
  TEST_RE.lastIndex = 0;
  while ((m = TEST_RE.exec(text))) {
    const lineStart = m.index + m[1].length;
    const indent = m[2];
    const title = m[5];
    const brace = bodyBrace(text, TEST_RE.lastIndex);
    if (brace < 0) continue;
    const end = findMatching(text, brace);
    if (end < 0) continue;
    const body = text.slice(brace + 1, end);
    // Existing comment block directly above?
    const before = text.slice(0, lineStart);
    const blockMatch = before.match(/\/\*\*((?:(?!\*\/)[\s\S])*)\*\/[ \t]*\n[ \t]*$/);
    let existing = null;
    if (blockMatch && /TC[-\s]?\w*/.test(blockMatch[1])) {
      let start = lineStart - blockMatch[0].length + blockMatch[0].indexOf('/**');
      while (start > 0 && (text[start - 1] === ' ' || text[start - 1] === '\t')) start--;
      // Earlier versions could stack several GhostCoder blocks — swallow them all.
      for (;;) {
        const more = text.slice(0, start).match(/\/\*\*((?:(?!\*\/)[\s\S])*)\*\/[ \t]*\n[ \t]*$/);
        if (!more || !more[1].includes(MARK)) break;
        start = start - more[0].length + more[0].indexOf('/**');
        while (start > 0 && (text[start - 1] === ' ' || text[start - 1] === '\t')) start--;
      }
      // A "// TC-104: title" trigger comment right above the block (blank lines allowed).
      const trig = text.slice(0, start).match(/(^|\n)[ \t]*\/\/\s*((?:TC|[A-Z][A-Z0-9]+)[-_ ]?\d*)\s*[:\-–]\s*([^\n]+)\n(?:[ \t]*\n)*$/);
      let trigger = null;
      if (trig) {
        trigger = { id: trig[2].replace(/\s/g, '-'), title: trig[3].trim() };
        start = trig.index + trig[1].length;
      }
      existing = { start, end: lineStart, raw: blockMatch[0], trigger };
    }
    tests.push({ title, indent, lineStart, bodyStart: brace + 1, bodyEnd: end, body, existing });
  }
  return tests;
}

// Preconditions from beforeEach (e.g. goto)
function beforeEachText(text) {
  const m = text.match(/test\.beforeEach\(/);
  if (!m) return '';
  const open = bodyBrace(text, m.index);
  if (open < 0) return '';
  const end = findMatching(text, open);
  return end > 0 ? text.slice(open + 1, end) : '';
}

// ---------- translation helpers ----------

const unq = (s) => String(s || '').trim().replace(/^['"`]|['"`]$/g, '');

function humanize(id) {
  return String(id || '')
    .replace(/^(this\.|page\.)/, '')
    .replace(/\(\)$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase()
    .trim();
}

let CONSTS = {};
function valueText(v) {
  v = String(v || '').trim();
  if (/^\w+$/.test(v) && CONSTS[v] !== undefined) return `"${CONSTS[v]}"`;
  const env = v.match(/process\.env\.(\w+)/);
  if (env) return `<${env[1]}>`;
  if (/^['"`]/.test(v)) return `"${unq(v)}"`;
  if (/^\d+(\.\d+)?$/.test(v)) return v;
  if (/^\/.+\/[gimsuy]*$/.test(v)) return `matching ${v}`;
  const rowRef = v.match(/^(?:row|data|r|item|rec|record|testData|td|tc)(?:\.(\w+)|\[\s*['"`]([^'"`]+)['"`]\s*\])$/);
  if (rowRef) return `<${humanize(rowRef[1] || rowRef[2])} from Excel row>`;
  return `<${humanize(v)}>`;
}

// Describe a locator expression in plain words.
function target(expr) {
  expr = String(expr || '').trim();
  let m;
  if ((m = expr.match(/locator\(\s*['"`]TODO:\s*([^'"`]+)['"`]/))) return `the ${m[1].trim()}`;
  if ((m = expr.match(/getByRole\(\s*['"`](\w+)['"`]\s*,\s*\{\s*name:\s*(['"`])(.*?)\2/))) return `the "${m[3]}" ${m[1] === 'textbox' ? 'field' : m[1]}`;
  if ((m = expr.match(/getByRole\(\s*['"`](\w+)['"`]/))) return `the ${m[1] === 'alert' ? 'error/alert message' : m[1]}`;
  if ((m = expr.match(/getByLabel\(\s*(['"`])(.*?)\1/))) return `the "${m[2]}" field`;
  if ((m = expr.match(/getByPlaceholder\(\s*(['"`])(.*?)\1/))) return `the field with placeholder "${m[2]}"`;
  if ((m = expr.match(/getByTestId\(\s*(['"`])(.*?)\1/))) return `the "${humanize(m[2])}" element`;
  if ((m = expr.match(/getByText\(\s*(['"`])(.*?)\1/))) return `the text "${m[2]}"`;
  if ((m = expr.match(/getByAltText\(\s*(['"`])(.*?)\1/))) return `the image "${m[2]}"`;
  if ((m = expr.match(/getByTitle\(\s*(['"`])(.*?)\1/))) return `the element titled "${m[2]}"`;
  if ((m = expr.match(/locator\(\s*(['"`])(.*?)\1/))) {
    const sel = m[2];
    const nm = sel.match(/\[(?:name|data-\w+)=["']?([^"'\]]+)/);
    if (nm) return `the "${humanize(nm[1])}" element`;
    if (sel.startsWith('#')) return `the "${humanize(sel.slice(1))}" element`;
    return `the element "${sel}"`;
  }
  // Page-object property: loginPage.emailInput / this.signInButton() / loginPage.email()
  const last = expr.replace(/\(\)\s*$/, '').split('.').pop();
  return `the ${humanize(last)}`;
}

// Split "a, b" at top-level commas
function splitArgs(s) {
  const out = []; let depth = 0, cur = '', q = null;
  for (const ch of s) {
    if (q) { cur += ch; if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { q = ch; cur += ch; continue; }
    if ('([{'.includes(ch)) depth++;
    if (')]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// Remove // and /* */ comments but leave strings (like 'https://...') untouched.
function stripComments(src) {
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i], two = src.slice(i, i + 2);
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== ch && !(ch !== '`' && src[j] === '\n')) { if (src[j] === '\\') j++; j++; }
      out += src.slice(i, j + 1); i = j; continue;
    }
    if (two === '//') { const n = src.indexOf('\n', i); if (n < 0) break; i = n - 1; continue; }
    if (two === '/*') { const n = src.indexOf('*/', i + 2); if (n < 0) break; i = n + 1; continue; }
    out += ch;
  }
  return out;
}

// Statements: join lines until ';' or a line that doesn't continue (simple but works for typical tests)
function statements(body) {
  const clean = stripComments(body).split('\n');
  const out = []; let cur = '';
  for (const l of clean) {
    cur += ' ' + l.trim();
    const t = cur.trim();
    const opens = (t.match(/[([{]/g) || []).length;
    const closes = (t.match(/[)\]}]/g) || []).length;
    if (t && opens <= closes) { out.push(t.replace(/;$/, '').trim()); cur = ''; }
  }
  if (cur.trim()) out.push(cur.trim());
  // A statement string may hold several statements ("a(); b();") — split on top-level semicolons.
  return out.flatMap(splitSemis).filter(Boolean);
}

function splitSemis(s) {
  const parts = []; let depth = 0, cur = '', q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { cur += ch; if (ch === '\\') { cur += s[++i] || ''; continue; } if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { q = ch; cur += ch; continue; }
    if ('([{'.includes(ch)) depth++;
    if (')]}'.includes(ch)) depth--;
    if (ch === ';' && depth === 0) { if (cur.trim()) parts.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function translate(stmt, data) {
  let s = stmt.replace(/^await\s+/, '').trim();
  let m;
  // goto
  if ((m = s.match(/\.goto\(\s*(.+?)\s*(?:,\s*\{.*\})?\)$/))) return { step: `Open ${valueText(m[1]).replace(/^"|"$/g, '')}.` };
  // expect(...)
  if ((m = s.match(/^expect(?:\.soft)?\(\s*([\s\S]+?)\s*\)\s*(\.not)?\.(\w+)\(([\s\S]*)\)$/))) {
    const [, subj, not, matcher, argsRaw] = m;
    const args = splitArgs(argsRaw);
    const isPage = /^(this\.)?page$/.test(subj.trim());
    const t = isPage ? 'the page' : target(subj);
    const n = not ? ' not' : '';
    const a0 = args[0] ? valueText(args[0]) : '';
    const map = {
      toBeVisible: `${cap(t)} is${n} visible.`,
      toBeHidden: `${cap(t)} is${not ? '' : ' not'} visible.`,
      toHaveText: `${cap(t)} shows${n} ${a0}.`,
      toContainText: `${cap(t)}${n ? ' does not contain' : ' contains'} ${a0}.`,
      toHaveURL: /^matching /.test(a0) ? `The page URL${n ? ' does not match' : ' matches'} ${a0.slice(9)}.` : `The page URL is${n} ${a0.replace(/^"|"$/g, '')}.`,
      toHaveTitle: `The page title is${n} ${a0}.`,
      toHaveValue: `${cap(t)} has${n ? ' no' : ''} value ${a0}.`,
      toBeEnabled: `${cap(t)} is${n} enabled.`,
      toBeDisabled: `${cap(t)} is${n} disabled.`,
      toBeChecked: `${cap(t)} is${n} checked.`,
      toHaveCount: `${cap(t)} appears${n} ${a0} time(s).`,
      toHaveAttribute: `${cap(t)}${n ? ' does not have' : ' has'} attribute ${args.map(valueText).join(' = ')}.`,
      toBeFocused: `${cap(t)} is${n} focused.`,
      toBeEditable: `${cap(t)} is${n} editable.`,
      toBeEmpty: `${cap(t)} is${n} empty.`,
      toBeTruthy: `The check passes.`,
    };
    return { expect: map[matcher] || `${cap(t)}: ${matcher}${n ? ' (not)' : ''} ${a0}`.trim() + '.' };
  }
  // actions: X.fill(v) / page.fill(sel, v)
  if ((m = s.match(/^([\s\S]+)\.(fill|type|pressSequentially)\(([\s\S]*)\)$/))) {
    const args = splitArgs(m[3]);
    const isPage = /^(this\.)?page$/.test(m[1].trim());
    const t = isPage ? target(`locator(${args[0]})`) : target(m[1]);
    const v = isPage ? args[1] : args[0];
    if (v && (/^['"`]/.test(v.trim()) || CONSTS[v.trim()] !== undefined)) data.add(`${t.replace(/^the /, '')}: ${valueText(v)}`);
    if (v && /process\.env/.test(v)) data.add(`${t.replace(/^the /, '')}: ${valueText(v)} (from environment)`);
    return { step: `Enter ${valueText(v)} in ${t}.` };
  }
  if ((m = s.match(/^([\s\S]+)\.(click|dblclick|tap)\(([\s\S]*)\)$/))) {
    const isPage = /^(this\.)?page$/.test(m[1].trim());
    const t = isPage ? target(`locator(${splitArgs(m[3])[0]})`) : target(m[1]);
    return { step: `${m[2] === 'dblclick' ? 'Double-click' : 'Click'} ${t}.` };
  }
  if ((m = s.match(/^([\s\S]+)\.(check|uncheck)\(\s*\)$/))) return { step: `${m[2] === 'check' ? 'Tick' : 'Untick'} ${target(m[1])}.` };
  if ((m = s.match(/^([\s\S]+)\.selectOption\(([\s\S]*)\)$/))) return { step: `Choose ${valueText(splitArgs(m[2])[0])} in ${target(m[1])}.` };
  if ((m = s.match(/^([\s\S]+)\.press\(([\s\S]*)\)$/))) return { step: `Press ${unq(splitArgs(m[2]).pop())}${/^(this\.)?page(\.keyboard)?$/.test(m[1]) ? '' : ' in ' + target(m[1])}.` };
  if ((m = s.match(/^([\s\S]+)\.hover\(\s*\)$/))) return { step: `Hover over ${target(m[1])}.` };
  if ((m = s.match(/^([\s\S]+)\.setInputFiles\(([\s\S]*)\)$/))) return { step: `Upload file ${valueText(splitArgs(m[2])[0])} using ${target(m[1])}.` };
  if (/waitForTimeout|waitForLoadState|waitForURL|waitForResponse|^const |^let |^var |console\./.test(s)) return null;
  // page-object method call: loginPage.login(a, b)
  if ((m = s.match(/^(?:this\.)?(\w+)\.(\w+)\(([\s\S]*)\)$/)) && !/^(page|expect|test)$/.test(m[1])) {
    const args = splitArgs(m[3]).filter(Boolean);
    const dv = args.filter((a) => /^['"`]/.test(a) || /process\.env/.test(a)).map(valueText);
    if (dv.length) data.add(`${humanize(m[2])}: ${dv.join(', ')}`);
    return { step: `${cap(humanize(m[2]))}${args.length ? ' with ' + args.map(valueText).join(', ') : ''}.` };
  }
  return null;
}

const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

function classify(title, body) {
  const t = (title + ' ' + body).toLowerCase();
  if (/\b(max|min|maximum|minimum|limit|length|boundary|characters?|exceed)\b/.test(title.toLowerCase())) return 'Boundary';
  const tl = title.toLowerCase();
  if (/\b(pass|passes|success|successful|successfully|valid|correct)\b/.test(tl) && !/\b(invalid|incorrect|wrong)\b/.test(tl)) return 'Happy';
  if (/\b(fail|fails|invalid|wrong|incorrect|error|empty|without|missing|denied|reject|expired|locked|not allowed|cannot|blank)\b/.test(tl)) return 'Negative';
  return 'Happy';
}

// ---------- building a test case ----------

function describeText(title, type) {
  return `Verifies that ${title.charAt(0).toLowerCase() + title.slice(1)}. ` +
    (type === 'Negative'
      ? 'The system must block the action and show a clear message without side effects.'
      : type === 'Boundary'
      ? 'Checks the behaviour exactly at the allowed limit and just beyond it.'
      : 'Covers the main successful path a real user would follow.');
}

function describeTest(test, fileText, index) {
  let title = test.title.trim();
  let id = null;
  const idm = title.match(/^((?:TC|[A-Z][A-Z0-9]+)[-_ ]?\d+)\s*[:\-–]\s*(.+)$/);
  if (idm) { id = idm[1].replace(/\s/g, '-'); title = idm[2].trim(); }
  if (!id) id = `TC-${String(index + 1).padStart(3, '0')}`;
  let dataDriven = null;
  if (/\$\{/.test(title)) {
    const call = fileText.slice(0, test.lineStart).match(/readExcel\(\s*['"`]([^'"`]+)['"`]\s*(?:,\s*['"`]([^'"`]+)['"`])?[^\n]*\n?[^\n]*$/) ||
      fileText.match(/readExcel\(\s*['"`]([^'"`]+)['"`]\s*(?:,\s*['"`]([^'"`]+)['"`])?/);
    dataDriven = call ? { file: call[1], sheet: call[2] || 'first sheet' } : { file: 'the data file', sheet: '' };
    title = `Data-driven test — one run per row of ${path.basename(dataDriven.file)}${dataDriven.sheet ? ' (' + dataDriven.sheet + ')' : ''}`;
  }

  const data = new Set();
  const steps = [];
  CONSTS = {};
  for (const m of test.body.matchAll(/(?:const|let)\s+(\w+)\s*(?::\s*\w+\s*)?=\s*(['"`])((?:\\.|(?!\2).)*)\2/g)) CONSTS[m[1]] = m[3];
  const expected = [];

  // Preconditions from beforeEach
  const pre = [];
  const be = beforeEachText(fileText);
  for (const st of statements(be)) {
    const r = translate(st, new Set());
    if (r && r.step) pre.push(r.step.replace(/^Open /, 'User is on ').replace(/\.$/, '.'));
  }

  // Prefer human-written test.step names
  const allStepNames = [...test.body.matchAll(/test\.step\(\s*(['"`])(.*?)\1/g)].map((m) => m[2]);
  const isCheck = (n) => /^(verify|assert|expect|ensure|check that|confirm)\b/i.test(n.trim());
  const stepNames = allStepNames.filter((n) => !isCheck(n));
  // Plan-written tests name their checks "Verify …" — keep that wording as the expected results.
  const checkNames = allStepNames.filter(isCheck).map((n) => cap(n.trim().replace(/^(verify|assert|expect|ensure|check that|confirm)\s+(that\s+)?/i, '').replace(/\.$/, '')) + '.');
  for (const st of statements(test.body)) {
    if (/^await\s+test\.step\(/.test(st) || /^test\.step\(/.test(st)) {
      // still translate inside for expected results and data
      const inner = st.slice(st.indexOf('{') + 1, st.lastIndexOf('}'));
      for (const s2 of statements(inner)) {
        const r = translate(s2, data);
        if (r && r.step && r.step.startsWith('Open ') && !pre.length) pre.push(r.step.replace(/^Open /, 'User can open '));
        if (r && r.expect) expected.push(r.expect);
        if (r && r.step && !stepNames.length) steps.push(r.step);
      }
      continue;
    }
    const r = translate(st, data);
    if (!r) continue;
    if (r.step) steps.push(r.step);
    if (r.expect) expected.push(r.expect);
  }
  if (stepNames.length) {
    // Keep a leading "Open ..." from the body if present
    const open = steps.find((s) => s.startsWith('Open '));
    steps.length = 0;
    if (open) steps.push(open);
    stepNames.forEach((n) => steps.push(cap(n.replace(/\.$/, '')) + '.'));
  }
  if (steps.length && steps[0].startsWith('Open ') && !pre.length) {
    pre.push(steps.shift().replace(/^Open /, 'User can open ').replace(/\.$/, '.'));
  }
  if (checkNames.length) { expected.length = 0; expected.push(...checkNames); }
  const type = dataDriven ? 'Data-driven (Happy + Negative + Boundary rows)' : classify(title, test.body);
  if (dataDriven) {
    data.clear();
    const cols = [...new Set([...test.body.matchAll(/\b(?:row|data|r|item|rec|record|testData|td|tc)\.(\w+)/g)].map((m) => m[1]))];
    data.add(`Every row of ${dataDriven.file}${dataDriven.sheet ? ', sheet "' + dataDriven.sheet + '"' : ''} — columns used: ${cols.join(', ') || 'see file'}`);
  }
  const priority = type === 'Happy' || dataDriven ? 'L0' : 'L1';
  const description = dataDriven
    ? `Runs the same flow once for every row in ${dataDriven.file}. Each row carries its own input values and expected result, so new scenarios are added in Excel without changing code.`
    : describeText(title, type);

  return {
    id, title, type, priority, automated: 'Yes',
    description,
    preconditions: pre.length ? pre : ['User has access to the application under test.'],
    testData: [...data],
    steps: steps.length ? steps : ['(No actions found in the test yet.)'],
    expected: expected.length ? expected : ['(No assertions found — add expect() checks.)'],
  };
}

function renderBlock(tc, indent = '') {
  const L = (s = '') => `${indent} * ${s}`.replace(/\s+$/, '');
  const lines = [
    `${indent}/**`,
    L(`${tc.id}: ${tc.title}`),
    L(`Type: ${tc.type} | Priority: ${tc.priority} | Automated: ${tc.automated}`),
    L(`Description: ${tc.description}`),
    L('Preconditions:'),
    ...tc.preconditions.map((p) => L(`  - ${p}`)),
    L('Test data:'),
    ...(tc.testData.length ? tc.testData.map((d) => L(`  - ${d}`)) : [L('  - None')]),
    L('Steps:'),
    ...tc.steps.map((s, i) => L(`  ${i + 1}. ${s}`)),
    L('Expected result:'),
    ...tc.expected.map((e) => L(`  - ${e}`)),
    L(`(${MARK} — edit the Steps/Expected lines, then click "↻ Rebuild from steps" to update the code)`),
    `${indent} */`,
  ];
  return lines.join('\n') + '\n';
}

// Parse an existing block back into a tc (to keep the user's edited header fields).
function parseBlock(raw) {
  const lines = raw.split('\n').map((l) => l.replace(/^\s*\/?\*+\/?\s?/, '').replace(/\s*\*\/\s*$/, ''));
  const tc = {};
  const head = lines.find((l) => /^\S.*:\s/.test(l) && /^(TC|[A-Z][A-Z0-9]+)[-_ ]?\d+/.test(l));
  if (head) { const m = head.match(/^(\S+):\s*(.*)$/); tc.id = m[1]; tc.title = m[2]; }
  const meta = lines.find((l) => /^Type:/.test(l));
  if (meta) {
    const g = (k) => (meta.match(new RegExp(k + ':\\s*([^|]+)')) || [])[1];
    tc.type = (g('Type') || '').trim(); tc.priority = (g('Priority') || '').trim(); tc.automated = (g('Automated') || '').trim();
  }
  const desc = lines.find((l) => /^Description:/.test(l));
  if (desc) tc.description = desc.replace(/^Description:\s*/, '');
  const section = (name) => {
    const i = lines.findIndex((l) => l.trim() === name + ':');
    if (i < 0) return null;
    const out = [];
    for (let j = i + 1; j < lines.length; j++) {
      const t = lines[j].trim();
      if (/^[A-Z][\w ]+:$/.test(t) || t.startsWith('(') || t === '') break;
      out.push(t.replace(/^(-|\d+\.)\s*/, ''));
    }
    return out;
  };
  tc.preconditions = section('Preconditions');
  return tc;
}

// Insert or refresh TC blocks for every test in the file. Returns { text, added, refreshed }.
function upsertBlocks(text, { refresh = true } = {}) {
  // Windows files use CRLF; work on LF and convert back so existing blocks are recognised.
  const crlf = /\r\n/.test(text);
  if (crlf) text = text.replace(/\r\n/g, '\n');
  const r = upsertLF(text, { refresh });
  if (crlf) r.text = r.text.replace(/\n/g, '\r\n');
  return r;
}

function upsertLF(text, { refresh = true } = {}) {
  const tests = parseTests(text);
  let added = 0, refreshed = 0;
  // Work from bottom to top so offsets stay valid.
  for (let i = tests.length - 1; i >= 0; i--) {
    const t = tests[i];
    const fresh = describeTest(t, text, i);
    if (t.existing) {
      if (!refresh || !t.existing.raw.includes(MARK)) continue;
      const old = parseBlock(t.existing.raw);
      const trg = t.existing.trigger;
      if (trg) {
        if (/\d/.test(trg.id)) old.id = trg.id;
        old.title = trg.title;
      }
      const merged = {
        ...fresh,
        id: old.id || fresh.id,
        title: old.title || fresh.title,
        type: old.type || fresh.type,
        priority: old.priority || fresh.priority,
        automated: old.automated || fresh.automated,
        description: old.description || fresh.description,
        preconditions: old.preconditions && old.preconditions.length ? old.preconditions : fresh.preconditions,
      };
      text = text.slice(0, t.existing.start) + renderBlock(merged, t.indent).replace(/\n$/, '') + '\n' + t.indent + text.slice(t.lineStart).replace(/^[ \t]*/, '');
      refreshed++;
    } else {
      // A "// TC-12: title" trigger comment right above the test becomes the block header.
      let start = t.lineStart;
      const before = text.slice(0, t.lineStart);
      const trig = before.match(/(^|\n)([ \t]*)\/\/\s*((?:TC|[A-Z][A-Z0-9]+)[-_ ]?\d*)\s*[:\-–]\s*([^\n]+)\n(?:[ \t]*\n)*[ \t]*$/);
      if (trig) {
        start = trig.index + trig[1].length;
        const tid = trig[3].replace(/\s/g, '-');
        if (/\d/.test(tid)) fresh.id = tid;
        fresh.title = trig[4].trim();
        fresh.type = classify(fresh.title, t.body);
        fresh.priority = fresh.type === 'Happy' ? 'L0' : 'L1';
        fresh.description = describeText(fresh.title, fresh.type);
      }
      text = text.slice(0, start) + renderBlock(fresh, t.indent) + t.indent + text.slice(t.lineStart).replace(/^[ \t]*/, '');
      added++;
    }
  }
  return { text, added, refreshed };
}

// Collect test cases (from blocks if present, else from code) for export.
function collect(text, file) {
  text = text.replace(/\r\n/g, '\n');
  return parseTests(text).map((t, i) => {
    const fresh = describeTest(t, text, i);
    if (t.existing) {
      const old = parseBlock(t.existing.raw);
      Object.keys(old).forEach((k) => { if (old[k] && (!Array.isArray(old[k]) || old[k].length)) fresh[k] = old[k]; });
    }
    return { ...fresh, file };
  });
}

function csvCell(v) {
  const s = Array.isArray(v) ? v.map((x, i) => (Array.isArray(v) && v === v ? x : x)).join('\n') : String(v ?? '');
  return '"' + s.replace(/"/g, '""') + '"';
}

function toCsv(cases) {
  const head = ['TC ID', 'Title', 'Type', 'Priority', 'Automated', 'Description', 'Preconditions', 'Test Data', 'Steps', 'Expected Result', 'Source File'];
  const rows = cases.map((c) => [
    c.id, c.title, c.type, c.priority, c.automated, c.description,
    c.preconditions.join('\n'), c.testData.join('\n') || 'None',
    c.steps.map((s, i) => `${i + 1}. ${s}`).join('\n'), c.expected.map((e) => `- ${e}`).join('\n'), c.file,
  ]);
  return '﻿' + [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function toMarkdown(cases, title) {
  const out = [`# ${title}`, '', `${cases.length} test case(s).`, ''];
  for (const c of cases) {
    out.push(`## ${c.id}: ${c.title}`, '',
      `**Type:** ${c.type} · **Priority:** ${c.priority} · **Automated:** ${c.automated} · **Source:** \`${c.file}\``, '',
      `**Description:** ${c.description}`, '',
      '**Preconditions**', ...c.preconditions.map((p) => `- ${p}`), '',
      '**Test data**', ...(c.testData.length ? c.testData.map((d) => `- ${d}`) : ['- None']), '',
      '**Steps**', ...c.steps.map((s, i) => `${i + 1}. ${s}`), '',
      '**Expected result**', ...c.expected.map((e) => `- ${e}`), '');
  }
  return out.join('\n');
}

module.exports = { parseTests, describeTest, renderBlock, upsertBlocks, collect, toCsv, toMarkdown, MARK };
