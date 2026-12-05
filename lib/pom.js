// "Convert to Page Object": moves a test's inline locators into page classes and rewrites the test to use them.
//   page.locator('[data-test="username"]').fill(…)  →  loginPage.usernameInput.fill(…)
// Pure functions (no VS Code API) so they can be tested on their own.

const path = require('path');
const { className: classNameFor } = require('./pageobject');

const CHAIN_METHODS = /^(getBy\w+|locator|filter|first|last|nth|frameLocator)$/;

// Read a balanced (...) starting at text[i] === '('. Returns index after ')'.
function readParens(text, i) {
  let depth = 0, q = null;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '\\') { i++; continue; } if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { q = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') { depth--; if (depth === 0) return i + 1; }
  }
  return -1;
}

// Every "page.<locator chain>" in the text (TODO dummies are skipped).
function findUses(text) {
  const uses = [];
  const re = /(?<![\w$.])page\.(getBy\w+|locator)\(/g;
  let m;
  while ((m = re.exec(text))) {
    const start = m.index;
    let end = readParens(text, m.index + m[0].length - 1);
    if (end < 0) continue;
    // chained .filter(...).first() etc.
    for (;;) {
      const mm = text.slice(end).match(/^\s*\.(\w+)\(/);
      if (!mm || !CHAIN_METHODS.test(mm[1])) break;
      const e2 = readParens(text, end + mm[0].length - 1);
      if (e2 < 0) break;
      end = e2;
    }
    const code = text.slice(start + 'page.'.length, end);
    re.lastIndex = end;
    if (/^locator\(\s*(['"`])TODO:/.test(code)) continue;
    const after = text.slice(end, end + 40).match(/^\s*\.(fill|type|pressSequentially|click|dblclick|check|uncheck|press|selectOption|hover|tap|setInputFiles)\(/);
    const before = text.slice(Math.max(0, start - 20), start);
    uses.push({ start, end, code, action: after ? after[1] : /expect(?:\.soft)?\(\s*$/.test(before) ? 'expect' : null });
  }
  return uses;
}

const lowerFirst = (s) => s.charAt(0).toLowerCase() + s.slice(1);

function camel(s) {
  const w = String(s || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[^A-Za-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean).slice(0, 4);
  if (!w.length) return 'element';
  const out = w.map((x, i) => (i === 0 ? x.toLowerCase() : x[0].toUpperCase() + x.slice(1).toLowerCase())).join('');
  return /^\d/.test(out) ? 'el' + out : out;
}

// What the locator points at, in a few words: test id, accessible name, label, text…
function baseOf(code) {
  let m;
  if ((m = code.match(/\[data-(?:test|testid|test-id|qa|cy)\s*=\s*["']([^"']+)["']\]/))) return { base: m[1], role: null };
  if ((m = code.match(/getByTestId\(\s*['"`]([^'"`]+)/))) return { base: m[1], role: null };
  if ((m = code.match(/getByRole\(\s*['"`](\w+)['"`]\s*,\s*\{\s*name:\s*['"`]([^'"`]+)/))) return { base: m[2], role: m[1] };
  if ((m = code.match(/getByRole\(\s*['"`](\w+)['"`]/))) return { base: m[1], role: m[1] };
  if ((m = code.match(/getBy(Label|Placeholder|Text|AltText|Title)\(\s*['"`]([^'"`]+)/))) return { base: m[2], role: m[1] === 'Text' ? 'text' : null };
  if ((m = code.match(/\[(?:name|id|aria-label|placeholder)\s*=\s*["']([^"']+)["']\]/))) return { base: m[1], role: null };
  if ((m = code.match(/#([\w-]+)/))) return { base: m[1], role: null };
  if ((m = code.match(/\.([a-zA-Z][\w-]+)/))) return { base: m[1], role: null };
  return { base: 'element', role: null };
}

function suffixFor(action, role, base) {
  const b = base.toLowerCase();
  if (/(button|btn|link|input|field|checkbox|select|dropdown|title|heading|message|badge|text|label)$/.test(b.replace(/[^a-z]/g, ''))) return '';
  if (/error|alert|warning|toast/.test(b)) return 'Message';
  if (role === 'link') return 'Link';
  if (role === 'button') return 'Button';
  if (role === 'checkbox') return 'Checkbox';
  if (role === 'heading') return 'Heading';
  if (action === 'fill' || action === 'type' || action === 'pressSequentially') return 'Input';
  if (action === 'check' || action === 'uncheck') return 'Checkbox';
  if (action === 'selectOption') return 'Select';
  if (action === 'click' || action === 'tap' || action === 'dblclick') return 'Button';
  if (role === 'text') return 'Text';
  return '';
}

function propName(code, action, used) {
  const { base, role } = baseOf(code);
  let n = camel(base);
  if (n.length > 28) n = camel(base.split(/\s+/).slice(0, 2).join(' '));
  n += suffixFor(action, role, base);
  let final = n, i = 2;
  while (used.has(final)) final = n + i++;
  used.add(final);
  return final;
}

// Existing page file: "readonly x: Locator" + "this.x = page.<code>;"
function parsePageFile(src) {
  const cls = (src.match(/export\s+class\s+(\w+)/) || [])[1] || null;
  const props = [];
  for (const m of src.matchAll(/this\.(\w+)\s*=\s*(?:this\.)?page\.([\s\S]+?);\s*$/gm)) props.push({ name: m[1], code: m[2].trim() });
  return { className: cls, props, hasGoto: /async\s+goto\s*\(/.test(src), ours: /GhostCoder/.test(src) };
}

function pageFileContent(className, url, props, loginMethod) {
  const L = [];
  L.push(`import { type Page, type Locator } from '@playwright/test';`, '');
  L.push('/**', ` * ${className} — page object generated by GhostCoder${url ? ' from ' + url : ''}.`,
    ' * Rename anything with F2 (Rename Symbol): VS Code updates the tests that use it.', ' */');
  L.push(`export class ${className} {`);
  for (const p of props) L.push(`  readonly ${p.name}: Locator;`);
  L.push('', '  constructor(readonly page: Page) {');
  for (const p of props) L.push(`    this.${p.name} = page.${p.code};`);
  L.push('  }');
  if (url) L.push('', '  async goto() {', `    await this.page.goto('${url.replace(/'/g, "\\'")}');`, '  }');
  if (loginMethod) {
    L.push('', '  /** Types the username and password and clicks the login button. */',
      '  async login(username: string, password: string) {',
      `    await this.${loginMethod.user}.fill(username);`,
      `    await this.${loginMethod.pass}.fill(password);`,
      `    await this.${loginMethod.submit}.click();`, '  }');
  }
  L.push('}', '');
  return L.join('\n');
}

// Add new props to an existing page file without touching anything else in it.
function addPropsToFile(src, newProps) {
  if (!newProps.length) return src;
  const lines = src.split('\n');
  let lastDecl = -1, lastAssign = -1, ctorLine = -1;
  lines.forEach((l, i) => {
    if (/^\s*readonly\s+\w+\s*:\s*Locator\s*;/.test(l)) lastDecl = i;
    if (/^\s*this\.\w+\s*=\s*(?:this\.)?page\./.test(l)) lastAssign = i;
    if (/constructor\s*\(/.test(l) && ctorLine < 0) ctorLine = i;
  });
  if (ctorLine < 0) return null; // unknown layout — caller creates a new file instead
  const declIndent = lastDecl >= 0 ? lines[lastDecl].match(/^\s*/)[0] : '  ';
  const assignIndent = lastAssign >= 0 ? lines[lastAssign].match(/^\s*/)[0] : '    ';
  const assigns = newProps.map((p) => `${assignIndent}this.${p.name} = page.${p.code};`);
  const decls = newProps.map((p) => `${declIndent}readonly ${p.name}: Locator;`);
  // insert assignments first (later in the file), then declarations
  const at = lastAssign >= 0 ? lastAssign + 1 : ctorLine + 1;
  lines.splice(at, 0, ...assigns);
  const declAt = lastDecl >= 0 ? lastDecl + 1 : ctorLine;
  lines.splice(declAt, 0, ...decls);
  return lines.join('\n');
}

function normPage(url) {
  try { const u = new URL(url); return u.origin + u.pathname; } catch { return url || ''; }
}

/**
 * Plan + apply the conversion.
 *   text        test file text (LF)
 *   testFile    absolute path of the test file
 *   pagesDir    absolute folder for page files
 *   pageOf      (code) => url where Resolve saw this locator (or null)
 *   defaultUrl  start URL of the test (or null)
 *   readFile    (absPath) => string|null
 * Returns { text, files: [{ file, content, className, created }], skipped }
 */
function convert({ text, testFile, pagesDir, pageOf, defaultUrl, readFile, ts = true, existingPages = [] }) {
  const uses = findUses(text);
  const todos = (text.match(/\.locator\(\s*(['"`])TODO:/g) || []).length;
  if (!uses.length) return { text, files: [], skipped: todos, nothing: true };

  // 1) group locators by the page they live on
  const groups = new Map(); // pageKey → { url, codes: Map(code → action) }
  for (const u of uses) {
    const url = pageOf(u.code) || defaultUrl || '';
    const key = normPage(url);
    if (!groups.has(key)) groups.set(key, { url, codes: new Map() });
    const g = groups.get(key);
    if (!g.codes.has(u.code) || (g.codes.get(u.code) === 'expect' && u.action !== 'expect')) g.codes.set(u.code, u.action);
  }

  // 2) one page class per group
  const files = [];
  const usedClassNames = new Set();
  const codeToRef = new Map(); // code → { varName, prop, className }
  const fileBase = path.basename(testFile).replace(/\.(spec|test)\.[cm]?[jt]sx?$/, '').replace(/[^A-Za-z0-9]+/g, ' ');
  for (const [, g] of groups) {
    const pseudo = [...g.codes].map(([code, action]) => {
      const { base } = baseOf(code);
      return { name: base, testId: base, type: /pass/i.test(base) && action === 'fill' ? 'password' : null };
    });
    // An existing page file that already holds some of these locators wins (keeps tests linked to one class).
    const codes = [...g.codes.keys()];
    const owner = existingPages
      .map((ep) => ({ ep, info: parsePageFile(ep.src) }))
      .filter((x) => x.info.className && x.info.props.some((p) => codes.includes(p.code)))
      .sort((a, b) => b.info.props.filter((p) => codes.includes(p.code)).length - a.info.props.filter((p) => codes.includes(p.code)).length)[0];
    let cls, file;
    if (owner && !usedClassNames.has(owner.info.className)) {
      cls = owner.info.className;
      file = owner.ep.file;
    } else {
      cls = classNameFor(g.url, camel(fileBase).replace(/^./, (c) => c.toUpperCase()) || 'Captured', pseudo);
      let n = 2;
      while (usedClassNames.has(cls)) cls = cls.replace(/\d*Page$/, '') + n++ + 'Page';
      file = path.join(pagesDir, lowerFirst(cls.replace(/Page$/, '')) + '.page.' + (ts ? 'ts' : 'js'));
    }
    usedClassNames.add(cls);
    const existingSrc = readFile(file);
    let existing = existingSrc ? parsePageFile(existingSrc) : null;
    if (existing && existing.className && existing.className !== cls) existing = null; // different class: don't mix
    const used = new Set(existing ? existing.props.map((p) => p.name) : []);
    const props = [];
    const newProps = [];
    for (const [code, action] of g.codes) {
      const have = existing && existing.props.find((p) => p.code === code);
      if (have) { codeToRef.set(code, { prop: have.name, className: cls }); continue; }
      const name = propName(code, action, used);
      const p = { name, code, action };
      props.push(p);
      newProps.push(p);
      codeToRef.set(code, { prop: name, className: cls });
    }
    const all = existing ? [...existing.props, ...props] : props;
    const find = (re, act) => all.find((p) => re.test(p.name) && (!act || !p.action || p.action === act));
    const user = find(/user|email|login(name|id)?input/i, 'fill');
    const pass = find(/pass/i, 'fill');
    const submit = find(/login|signin|submit/i, 'click') || all.find((p) => /(login|signin|submit).*(button|btn)/i.test(p.name));
    const loginMethod = user && pass && submit && user !== pass ? { user: user.name, pass: pass.name, submit: submit.name } : null;

    let content;
    let created = true;
    if (existingSrc) {
      const updated = addPropsToFile(existingSrc, newProps);
      if (updated === null) {
        // unknown layout: write our own file next to it
        file = file.replace(/\.page\.(ts|js)$/, '.gc.page.$1');
        content = pageFileContent(cls, g.url, all, loginMethod);
      } else {
        content = updated;
        created = false;
      }
    } else {
      content = pageFileContent(cls, g.url, props, loginMethod);
    }
    const hasGoto = created ? !!g.url : /async\s+goto\s*\(\s*\)/.test(content);
    files.push({ file, content, className: cls, created, url: g.url, count: g.codes.size, hasGoto });
  }

  // 3) rewrite the test: page.<code> → loginPage.prop  (bottom-up)
  let out = text;
  const varOf = (cls) => lowerFirst(cls);
  for (const u of [...uses].sort((a, b) => b.start - a.start)) {
    const ref = codeToRef.get(u.code);
    if (!ref) continue;
    out = out.slice(0, u.start) + `${varOf(ref.className)}.${ref.prop}` + out.slice(u.end);
  }
  // page.goto('<that page's url>') → loginPage.goto()
  for (const f of files) {
    if (!f.url || !f.hasGoto) continue; // only when the page class really has goto()
    const esc = f.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(String.raw`(?<![\w$.])page\.goto\(\s*(['"\x60])` + esc + String.raw`\1\s*\)`, 'g'), `${varOf(f.className)}.goto()`);
  }

  // 4) "const loginPage = new LoginPage(page);" in every test/hook body that uses it
  const bodyRe = /(test|it|test\.beforeEach|test\.afterEach|beforeEach|afterEach)(?:\.(?:only|skip|fixme))?\s*\([^)]*?async\s*\(\s*\{[^}]*\bpage\b[^}]*\}[^)]*\)\s*=>\s*\{/g;
  const bodies = [];
  let bm;
  while ((bm = bodyRe.exec(out))) {
    const open = bm.index + bm[0].length - 1;
    // find matching brace
    let depth = 0, q = null, close = -1;
    for (let i = open; i < out.length; i++) {
      const ch = out[i];
      if (q) { if (ch === '\\') { i++; continue; } if (ch === q) q = null; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { q = ch; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { close = i; break; } }
    }
    if (close > 0) bodies.push({ open, close });
  }
  for (const b of bodies.sort((x, y) => y.open - x.open)) {
    const body = out.slice(b.open, b.close);
    const need = files.filter((f) => new RegExp(String.raw`(?<![\w$])${varOf(f.className)}\.`).test(body) && !new RegExp(String.raw`(?:const|let)\s+${varOf(f.className)}\b`).test(body));
    if (!need.length) continue;
    const nextLine = out.slice(b.open + 1).match(/^[^\n]*\n([ \t]*)/);
    const indent = nextLine ? nextLine[1] || '  ' : '  ';
    const decl = need.map((f) => `${indent}const ${varOf(f.className)} = new ${f.className}(page);`).join('\n');
    out = out.slice(0, b.open + 1) + '\n' + decl + out.slice(b.open + 1);
  }

  // 5) imports
  const testDir = path.dirname(testFile);
  const importLines = [];
  for (const f of files) {
    let rel = path.relative(testDir, f.file).replace(/\\/g, '/').replace(/\.(ts|js)$/, ts ? '' : '.$1');
    if (!rel.startsWith('.')) rel = './' + rel;
    const already = new RegExp(String.raw`import\s*\{[^}]*\b${f.className}\b[^}]*\}\s*from`).test(out);
    if (!already) importLines.push(`import { ${f.className} } from '${rel}';`);
  }
  if (importLines.length) {
    const imps = [...out.matchAll(/^import[^\n]*\n/gm)];
    const at = imps.length ? imps[imps.length - 1].index + imps[imps.length - 1][0].length : 0;
    out = out.slice(0, at) + importLines.join('\n') + '\n' + out.slice(at);
  }
  return { text: out, files, skipped: todos };
}

module.exports = { convert, findUses, propName, parsePageFile, addPropsToFile, baseOf };
