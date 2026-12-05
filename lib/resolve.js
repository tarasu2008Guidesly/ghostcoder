// Automatic "Resolve locators":
//   1. reuse existing page objects
//   2. (one permission, rememberable) open a browser at the right URL, capture the page,
//      scan the source code, then RUN THE TEST'S OWN STEPS so error messages / next pages appear,
//      capturing after each step
//   3. fill in every matched locator, fix the goto URL, save a page object — no questions in between.
//   Pasted HTML stays available as a fallback.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { findTodos, rank, score: matchScore } = require('./match');
const { loadPlaywright, CaptureSession, makeLocator, parseValue, splitTopLevel } = require('./capture');
const { scanText, merge } = require('./source-scan');
const { generate, BADGE } = require('./pageobject');

const ICON = { 'live+code': '✅', live: '✅', existing: '🔵', code: '🟠', unverified: '⚠️' };
const cfg = () => vscode.workspace.getConfiguration('ghostcoder');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let log = () => {};

// What is running right now, so "Stop" can end it.
const active = { session: null, stopped: false };
async function stopAll() {
  active.stopped = true;
  if (active.session) { try { await active.session.close(); } catch { /* already closed */ } }
}

function wsRoot(doc) {
  const f = doc && vscode.workspace.getWorkspaceFolder(doc.uri);
  return f ? f.uri.fsPath : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function readBaseUrl(root) {
  try {
    for (const n of ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs']) {
      const p = root && path.join(root, n);
      if (p && fs.existsSync(p)) {
        const m = fs.readFileSync(p, 'utf8').match(/^\s*baseURL\s*:\s*(?:process\.env\.\w+\s*(?:\|\||\?\?)\s*)?['"`]([^'"`]+)['"`]/m);
        if (m) return m[1];
      }
    }
  } catch { /* ignore */ }
  return '';
}

function firstGoto(text) {
  const g = text.match(/\.goto\(\s*(['"`])([^'"`]+)\1/);
  return g ? { path: g[2], index: g.index, raw: g[0] } : null;
}

// Accept "saucedemo.com", " https://www.saucedemo.com/ " etc. — trim and add https:// when missing.
function normalizeUrl(v) {
  v = String(v || '').trim().replace(/^['"<]+|['">]+$/g, '');
  if (!v) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = 'https://' + v.replace(/^\/+/, '');
  try { const u = new URL(v); return /^https?:$/.test(u.protocol) && u.hostname.includes('.') || u.hostname === 'localhost' ? u.toString() : null; } catch { return null; }
}

// Work out the URL without asking when we can.
async function pickUrl(context, doc, root) {
  const key = 'ghostcoder.url:' + doc.uri.toString();
  const remembered = context.workspaceState.get(key);
  if (remembered) return { url: remembered, asked: false };
  const base = readBaseUrl(root);
  const g = firstGoto(doc.getText());
  if (g && /^https?:/.test(g.path)) return { url: g.path, asked: false };
  if (g && base) return { url: base.replace(/\/$/, '') + '/' + g.path.replace(/^\//, ''), asked: false };
  const last = context.workspaceState.get('ghostcoder.lastUrl');
  const typed = await vscode.window.showInputBox({
    title: 'GhostCoder: which page should I open? (asked once per test file)',
    prompt: 'URL of the page this test starts on, e.g. https://www.saucedemo.com/ (Stage/QA environment recommended)',
    value: last || base || '',
    placeHolder: 'https://www.saucedemo.com/',
    ignoreFocusOut: true,
    validateInput: (v) => (normalizeUrl(v) ? null : 'Enter a web address, e.g. https://www.saucedemo.com/'),
  });
  const url = normalizeUrl(typed);
  return url ? { url, asked: true } : null;
}

async function askPermission(context, reason) {
  if (context.workspaceState.get('ghostcoder.browserAllowed')) return 'Open browser';
  const choice = await vscode.window.showInformationMessage(
    reason + '\n\nGhostCoder will open a browser window, run this test\'s steps in it and read the real locators.',
    { modal: true },
    'Open browser',
    'Always allow for this project',
    'Paste HTML instead'
  );
  if (choice === 'Always allow for this project') {
    await context.workspaceState.update('ghostcoder.browserAllowed', true);
    return 'Open browser';
  }
  return choice;
}

function loadPw(root) {
  const pw = loadPlaywright(root);
  if (!pw) {
    vscode.window.showErrorMessage(
      'GhostCoder: Playwright is not installed in this project. Run "npm i -D @playwright/test" and "npx playwright install chromium", then try again.',
      'Copy commands'
    ).then((a) => { if (a) vscode.env.clipboard.writeText('npm i -D @playwright/test && npx playwright install chromium'); });
  }
  return pw;
}

// Source scan without questions: keyword from the URL path or the test file name.
async function scanCode(root, url, doc) {
  if (!root || !cfg().get('autoScanCode')) return null;
  const exclude = '**/{node_modules,dist,build,.next,coverage,playwright-report,test-results}/**';
  const files = await vscode.workspace.findFiles('**/*.{tsx,jsx,vue,svelte,html}', exclude, 2000);
  if (!files.length) return null;
  let kw = '';
  try { kw = new URL(url).pathname.split('/').filter(Boolean).pop() || ''; } catch { /* html */ }
  if (!kw && doc) kw = path.basename(doc.fileName).split('.')[0].replace(/[^a-z]/gi, ' ').trim().split(' ')[0];
  const k = (kw || '').toLowerCase();
  const scan = { elements: [], messages: [] };
  let used = 0;
  for (const uri of files) {
    if (used >= 300) break;
    const rel = path.relative(root, uri.fsPath).replace(/\\/g, '/');
    let text;
    try { text = fs.readFileSync(uri.fsPath, 'utf8'); } catch { continue; }
    if (k && !rel.toLowerCase().includes(k) && !text.toLowerCase().includes(k)) continue;
    const r = scanText(text, rel);
    scan.elements.push(...r.elements);
    scan.messages.push(...r.messages);
    used++;
  }
  log(`  scanned ${used} source file(s)${k ? ` matching "${k}"` : ''}`);
  return used ? scan : null;
}

// ---------- reading the test's own steps ----------

const LOC = String.raw`((?:getBy\w+|locator|frameLocator)\((?:[^()'"\x60]|'(?:\\.|[^'])*'|"(?:\\.|[^"])*"|\x60(?:\\.|[^\x60])*\x60|\((?:[^()]|\([^()]*\))*\))*\)(?:\.(?:filter|first|last|nth|getBy\w+|locator)\((?:[^()'"\x60]|'(?:\\.|[^'])*'|"(?:\\.|[^"])*"|\((?:[^()]|\([^()]*\))*\))*\))*)`;
const ACTION_RE = new RegExp(String.raw`(?:this\.)?page\.` + LOC + String.raw`\.(fill|type|pressSequentially|click|dblclick|check|uncheck|press|selectOption|hover|tap)\(((?:[^()]|\([^()]*\))*)\)`, 'g');
const EXPECT_RE = new RegExp(String.raw`expect(?:\.soft)?\(\s*(?:this\.)?page\.` + LOC + String.raw`\s*\)`, 'g');
const GOTO_RE = /\.goto\(\s*(['"`])([^'"`]+)\1/g;

function testConsts(text) {
  const c = {};
  for (const m of text.matchAll(/(?:const|let)\s+(\w+)\s*(?::\s*\w+\s*)?=\s*(['"`])((?:\\.|(?!\2).)*)\2/g)) c[m[1]] = m[3];
  return c;
}

function readSteps(text) {
  const steps = [];
  for (const m of text.matchAll(GOTO_RE)) steps.push({ at: m.index, kind: 'goto', path: m[2] });
  for (const m of text.matchAll(ACTION_RE)) {
    const todo = m[1].match(/^locator\(\s*(['"`])TODO:\s*(.+?)\1\s*\)$/);
    steps.push({ at: m.index, kind: 'action', code: m[1], todo: todo ? todo[2].trim() : null, action: m[2], args: m[3] });
  }
  for (const m of text.matchAll(EXPECT_RE)) {
    const todo = m[1].match(/^locator\(\s*(['"`])TODO:\s*(.+?)\1\s*\)$/);
    // what the assertion expects, e.g. .toHaveText('Products')
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 400);
    const a = after.match(/^\s*(\.not\s*)?\.(toHaveText|toContainText|toHaveValue|toBeVisible|toBeHidden|toHaveCount|toBeEnabled|toBeDisabled|toBeChecked)\(\s*(?:(['"`])((?:\\.|(?!\3).)*)\3)?/);
    steps.push({
      at: m.index, kind: 'expect', code: m[1], todo: todo ? todo[2].trim() : null,
      matcher: a ? a[2] : null, negated: !!(a && a[1]), expectText: a && a[4] && /toHaveText|toContainText/.test(a[2]) ? a[4].replace(/\\(['"`\\])/g, '$1') : null,
    });
  }
  return steps.sort((a, b) => a.at - b.at);
}

// The test.step('…') title that a statement sits in — the best plain-English hint for what it targets.
function stepTitleAt(text, at) {
  const before = text.slice(0, at);
  const all = [...before.matchAll(/test\.step\(\s*(['"`])(.*?)\1/g)];
  return all.length ? all[all.length - 1][2] : '';
}

function describeCode(code) {
  const m = code.match(/['"`]([^'"`]+)['"`]/);
  return m ? m[1].replace(/^TODO:\s*/, '').replace(/[\[\]#.="'-]+/g, ' ').replace(/\bdata test(id)?\b/g, ' ').trim() : '';
}

const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();

const ORDINALS = { first: 1, '1st': 1, second: 2, '2nd': 2, third: 3, '3rd': 3, fourth: 4, '4th': 4, fifth: 5, '5th': 5, sixth: 6, '6th': 6, last: -1 };
function ordinalOf(desc) {
  const m = String(desc).toLowerCase().match(/\b(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th|sixth|6th|last)\b/);
  return m ? ORDINALS[m[1]] : 0;
}

// The assertion says what the element shows — find that element on the live page.
async function findByExpectedText(page, pool, step) {
  const want = norm(step.expectText);
  if (!want) return null;
  const exact = step.matcher === 'toHaveText';
  const shows = (el) => {
    const t = norm(el.text || el.name);
    return exact ? t === want : t.includes(want) && t.split(' ').length <= want.split(' ').length + 8;
  };
  const hits = pool.filter((el) => el.confidence !== 'code' && shows(el));
  if (hits.length) {
    // several elements show the text (cart link and badge both show "2"): the description's words decide
    const d = step.todo || '';
    hits.sort((a, b) => matchScore(d, b, {}) - matchScore(d, a, {}) || (b.testId ? 1 : 0) - (a.testId ? 1 : 0) || (a.text || a.name || '').length - (b.text || b.name || '').length);
    for (const h of hits) {
      try { if ((await makeLocatorSafe(page, h.locator.code)) === 1) return h; } catch { /* next */ }
    }
  }
  // Not in the captured list (plain <div>/<span> without role or test id): use the text itself.
  const q = (v) => "'" + String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
  const options = exact
    ? [[`getByText(${q(step.expectText)}, { exact: true })`, () => page.getByText(step.expectText, { exact: true })]]
    : [[`getByText(${q(step.expectText)})`, () => page.getByText(step.expectText)]];
  for (const [code, make] of options) {
    try {
      const n = await make().count();
      if (n === 1) return { source: 'live', role: null, name: step.expectText, text: step.expectText, locator: { code, strategy: 'text', verified: true }, confidence: 'live' };
      if (n > 1) {
        // Prefer a heading/title-like match when the same text appears several times.
        const firstCode = code + '.first()';
        return { source: 'live', role: null, name: step.expectText, text: step.expectText, locator: { code: firstCode, strategy: 'text', verified: false }, confidence: 'unverified' };
      }
    } catch { /* ignore */ }
  }
  return null;
}

async function makeLocatorSafe(page, code) {
  return makeLocator(page, code).count();
}

async function perform(page, step, code, consts) {
  const loc = makeLocator(page, code, consts);
  const args = step.args ? splitTopLevel(step.args, ',').map((a) => a.trim()).filter(Boolean).map((a) => parseValue(a, consts)) : [];
  const vals = args.map((v) => (v === undefined ? 'test' : v));
  const t = { timeout: 6000 };
  switch (step.action) {
    case 'fill': case 'type': case 'pressSequentially': return loc.fill(String(vals[0] ?? ''), t);
    case 'click': case 'tap': return loc.click(t);
    case 'dblclick': return loc.dblclick(t);
    case 'check': return loc.check(t);
    case 'uncheck': return loc.uncheck(t);
    case 'press': return loc.press(String(vals[0] ?? 'Enter'), t);
    case 'selectOption': return loc.selectOption(vals[0], t);
    case 'hover': return loc.hover(t);
    default: return null;
  }
}

// ---------- the automatic flow ----------

async function autoCapture(context, doc, { todos, po, progress, token }) {
  const root = wsRoot(doc);
  const pw = loadPw(root);
  if (!pw) return null;
  const pick = await pickUrl(context, doc, root);
  if (!pick) return null;
  let url = pick.url;
  context.workspaceState.update('ghostcoder.lastUrl', url);
  const session = new CaptureSession(pw);
  const assigned = new Map();
  const text = doc.getText().replace(/\r\n/g, '\n');
  const consts = testConsts(text);
  let scan = null;
  let pool = [];
  const descs = [...new Set(todos.map((t) => t.desc))];
  const threshold = 3;
  const steps = readSteps(text);
  // What each dummy is used for (fill → must be an input, click → not a wrapper, …)
  const actionOf = new Map();
  for (const st of steps) if (st.todo && st.kind === 'action' && !actionOf.has(st.todo)) actionOf.set(st.todo, st.action);
  const bad = new Map(); // desc → Set of locator codes that failed in the browser
  const repairs = new Map(); // old real locator → working locator
  const pageOf = new Map(); // final locator code → URL of the page it was used on (for Convert to Page Object)
  const usedInTest = new Set(steps.filter((st) => !st.todo && st.code).map((st) => st.code));
  active.session = session;

  const matchAll = () => {
    pool = [...(scan ? merge(session.elements, scan) : session.elements.map((e) => ({ ...e, confidence: e.locator.verified ? 'live' : 'unverified' }))), ...po];
    for (const d of descs) {
      if (assigned.has(d) && assigned.get(d).confidence !== 'code') continue; // keep live / text matches
      // "first / second / third …": pick that one, in page order, among the equally good candidates
      const ord = ordinalOf(d);
      if (ord) {
        const r0 = rank(d, pool, { action: actionOf.get(d), exclude: bad.get(d) });
        if (r0.best && r0.ranked[0].s >= threshold) {
          const top = r0.ranked[0].s;
          const peers = r0.ranked.filter((x) => x.s >= top - 0.6).map((x) => x.el).sort((a, b) => pool.indexOf(a) - pool.indexOf(b));
          const pick = ord === -1 ? peers[peers.length - 1] : peers[ord - 1];
          if (pick) {
            const prev = assigned.get(d);
            assigned.set(d, pick);
            if (!prev || prev.locator.code !== pick.locator.code) log(`  ${ICON[pick.confidence] || ''} "${d}" → ${pick.locator.code} (${ord === -1 ? 'last' : '#' + ord} of ${peers.length})`);
            continue;
          }
        }
      }
      // different dummies → different elements; locators the test already uses are not candidates either
      const taken = new Set([...assigned].filter(([k]) => k !== d).map(([, el]) => el && el.locator.code));
      for (const c of usedInTest) taken.add(c);
      const exclude = new Set([...(bad.get(d) || []), ...taken]);
      const r = rank(d, pool, { action: actionOf.get(d), exclude });
      if (r.best && r.ranked[0].s >= threshold) {
        const prev = assigned.get(d);
        assigned.set(d, r.best);
        if (!prev || prev.locator.code !== r.best.locator.code) log(`  ${ICON[r.best.confidence] || ''} "${d}" → ${r.best.locator.code}`);
      }
    }
  };
  const snap = async (label) => {
    const r = await session.capture();
    log(`  captured ${label}: +${r.added} element(s), ${r.total} total`);
    matchAll();
  };

  try {
    progress.report({ message: 'opening the page…' });
    log(`  opening ${url}`);
    await session.open(url, { headless: cfg().get('captureHeadless'), storageState: root && ['playwright/.auth/user.json', '.auth/user.json', 'auth.json', 'storageState.json'].map((p) => path.join(root, p)).find((p) => fs.existsSync(p)) });
    if (session.page.url() !== url && /^https?:/.test(session.page.url())) { log(`  page is at ${session.page.url()}`); url = session.page.url(); }
    scan = await scanCode(root, url, doc);
    await snap('start page');

    // Replay the test's own steps so later states (error messages, next pages) appear.
    let firstGotoSkipped = false;
    let n = 0;
    for (const step of steps) {
      if (token.isCancellationRequested || active.stopped || !session.isOpen()) break;
      if (step.kind === 'goto') {
        if (!firstGotoSkipped) { firstGotoSkipped = true; continue; } // we already opened the start page
        const target = /^https?:/.test(step.path) ? step.path : new URL(step.path, url).toString();
        progress.report({ message: `opening ${step.path}` });
        await session.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((e) => log('  goto failed: ' + e.message.split('\n')[0]));
        await snap(step.path);
        continue;
      }
      if (step.kind === 'expect') {
        // Assertions with an expected text: the element is the one showing that text.
        if (step.todo && step.expectText && !step.negated) {
          const cur = assigned.get(step.todo);
          const curOk = cur && cur.confidence !== 'code' && norm(cur.text || cur.name).includes(norm(step.expectText));
          if (!curOk) {
            await session.page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
            const el = await findByExpectedText(session.page, pool, step);
            if (el) {
              assigned.set(step.todo, el);
              log(`  📝 "${step.todo}" → ${el.locator.code} (the element showing "${step.expectText}")`);
            }
          }
        }
        const ec = step.todo ? assigned.get(step.todo)?.locator.code : (repairs.get(step.code) || step.code);
        if (ec) pageOf.set(ec, session.page.url());
        continue;
      }
      n++;
      let done = false;
      if (step.todo) {
        // Try the best match; if the browser rejects it, try the next one (up to 3).
        for (let attempt = 0; attempt < 3 && !done; attempt++) {
          const el = assigned.get(step.todo);
          if (!el) { log(`  no locator yet for "${step.todo}"`); break; }
          if (el.confidence === 'code') { log(`  "${step.todo}" only found in code — can't run it`); break; }
          const code = el.locator.code;
          pageOf.set(code, session.page.url());
          progress.report({ message: `step ${n}: ${step.action} ${step.todo}`.slice(0, 80) });
          try {
            await perform(session.page, step, code, consts);
            log(`  ran: ${step.action} ${code}`);
            done = true;
          } catch (e) {
            log(`  ✖ ${step.action} ${code} failed (${e.message.split('\n')[0].slice(0, 90)}) — trying the next candidate`);
            if (!bad.has(step.todo)) bad.set(step.todo, new Set());
            bad.get(step.todo).add(code);
            assigned.delete(step.todo);
            matchAll();
          }
        }
      } else {
        const code = repairs.get(step.code) || step.code;
        const urlBefore = session.page.url();
        pageOf.set(code, urlBefore);
        progress.report({ message: `step ${n}: ${step.action} ${code}`.slice(0, 80) });
        try {
          await perform(session.page, step, code, consts);
          log(`  ran: ${step.action} ${code}`);
          done = true;
        } catch (e) {
          // A real locator in the test is wrong (e.g. fill() on a wrapper div). Find the right element and repair it.
          log(`  ✖ existing locator failed: ${step.action} ${code} (${e.message.split('\n')[0].slice(0, 90)})`);
          const desc = [stepTitleAt(text, step.at), describeCode(code)].filter(Boolean).join(' ');
          const tried = new Set([code]);
          for (let attempt = 0; attempt < 3 && !done; attempt++) {
            const r = rank(desc, pool, { action: step.action, exclude: tried });
            if (!r.best || r.ranked[0].s < threshold) break;
            const cand = r.best.locator.code;
            tried.add(cand);
            try {
              await perform(session.page, step, cand, consts);
              repairs.set(step.code, cand);
              pageOf.set(cand, urlBefore);
              log(`  🔧 repaired: ${step.code} → ${cand}`);
              done = true;
            } catch { /* try next */ }
          }
        }
      }
      if (!done) { log('  stopped replay here'); break; }
      if (/click|press|tap|check|selectOption/.test(step.action)) {
        await session.page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
        await sleep(900); // let error messages / toasts render
        await snap(`after ${step.action}`);
      }
    }
    if (session.isOpen()) await snap('end');
    context.workspaceState.update('ghostcoder.url:' + doc.uri.toString(), url);
    // dummies matched but never used in a step: page where they were captured
    for (const el of assigned.values()) if (el && el.url && !pageOf.has(el.locator.code)) pageOf.set(el.locator.code, el.url);
    return { assigned, pool, url, liveElements: session.elements, repairs, pageOf };
  } catch (e) {
    log('  ✖ capture failed: ' + e.message.split('\n')[0]);
    const a = await vscode.window.showErrorMessage('GhostCoder: could not open or read the page. ' + e.message.split('\n')[0], 'Paste HTML instead', 'Try another URL');
    if (a === 'Try another URL') context.workspaceState.update('ghostcoder.url:' + doc.uri.toString(), undefined);
    if (a === 'Paste HTML instead') return pastedHtml(doc, { todos, po });
    return null;
  } finally {
    active.session = null;
    await session.close();
  }
}

async function pastedHtml(doc, { todos, po }) {
  const pw = loadPw(wsRoot(doc));
  if (!pw) return null;
  let html = await vscode.env.clipboard.readText();
  if (!/<(form|input|button|div|html|body)\b/i.test(html || '')) {
    await vscode.window.showInformationMessage(
      'Copy the page HTML first: in the browser press F12 → right-click <html> → Copy → Copy outerHTML. Then click OK.',
      { modal: true }, 'OK'
    );
    html = await vscode.env.clipboard.readText();
  }
  if (!/<\w+/.test(html || '')) { vscode.window.showWarningMessage('GhostCoder: no HTML found on the clipboard.'); return null; }
  const session = new CaptureSession(pw);
  try {
    await session.open(null, { headless: true });
    await session.setHtml(html);
    await session.capture();
    const pool = [...session.elements.map((e) => ({ ...e, confidence: e.locator.verified ? 'live' : 'unverified' })), ...po];
    const assigned = new Map();
    for (const d of new Set(todos.map((t) => t.desc))) {
      const r = rank(d, pool);
      if (r.best && r.ranked[0].s >= 3) assigned.set(d, r.best);
    }
    return { assigned, pool, url: null, liveElements: session.elements };
  } finally {
    await session.close();
  }
}

async function choose(desc, elements) {
  const { ranked } = rank(desc, elements);
  const rankedEls = ranked.map((r) => r.el);
  const items = [...rankedEls, ...elements.filter((e) => !rankedEls.includes(e))].map((el) => ({
    label: `${ICON[el.confidence] || ''} ${el.locator.code}`,
    description: BADGE[el.confidence] || '',
    detail: [el.role, el.name && `"${el.name}"`, el.codeRef].filter(Boolean).join(' · '),
    el,
  }));
  items.push({ label: '$(close) Skip — keep the TODO locator', el: null });
  const pick = await vscode.window.showQuickPick(items, { title: `GhostCoder: which element is "${desc}"?`, placeHolder: 'Best matches first' });
  return pick ? pick.el : null;
}

function pageObjectFile(root, className) {
  const dirs = ['pages', 'page-objects', 'pageobjects', 'tests/pages', 'e2e/pages', 'src/pages'];
  const dir = dirs.map((d) => path.join(root, d)).find((d) => fs.existsSync(d)) || path.join(root, 'pages');
  return { dir, file: path.join(dir, className.replace(/Page$/, '').replace(/^./, (c) => c.toLowerCase()) + '.page.ts') };
}

function savePageObjectAuto(elements, url, root) {
  if (!root || !elements.length || !cfg().get('autoSavePageObject')) return null;
  const { className, code } = generate(elements.filter((e) => e.confidence !== 'existing'), url);
  const { dir, file } = pageObjectFile(root, className);
  if (fs.existsSync(file)) { log(`  page object ${path.relative(root, file)} already exists — left unchanged`); return null; }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, code, 'utf8');
  log(`  saved page object ${path.relative(root, file)}`);
  return file;
}

// Main command.
async function resolveLocators(context, getPageObjectElements, afterResolve, logger, opts = {}) {
  if (logger) log = logger;
  active.stopped = false;
  const editor = vscode.window.activeTextEditor;
  if (!editor) return;
  const doc = editor.document;
  const root = wsRoot(doc);
  const todos = findTodos(doc.getText());
  const hasSteps = readSteps(doc.getText()).some((st) => st.kind === 'action');
  if (!todos.length && !hasSteps) {
    const a = await vscode.window.showInformationMessage("No locators to check in this file. Capture a page into a Page Object instead?", 'Capture page');
    if (a) await capturePageObject(context, logger);
    return;
  }
  log(todos.length ? `Resolve: ${todos.length} dummy locator(s) in ${path.basename(doc.fileName)}` : `Check: running the steps of ${path.basename(doc.fileName)} to verify its locators`);

  const assigned = new Map();
  const po = await getPageObjectElements();
  const stepsNow = readSteps(doc.getText().replace(/\r\n/g, '\n'));
  const actionOf = (d) => (stepsNow.find((st) => st.todo === d && st.kind === 'action') || {}).action;
  for (const t of todos) {
    const r = rank(t.desc, po, { action: actionOf(t.desc) });
    if (r.confident) { assigned.set(t.desc, r.best); log(`  🔵 "${t.desc}" → ${r.best.locator.code} (page object)`); }
  }
  const remaining = todos.filter((t) => !assigned.has(t.desc));
  let result = null;
  if (remaining.length || (!todos.length && hasSteps)) {
    const descs = [...new Set(remaining.map((t) => t.desc))];
    const choice = await askPermission(context, descs.length ? `GhostCoder needs real locators for: ${descs.slice(0, 6).join(', ')}${descs.length > 6 ? '…' : ''}.` : 'GhostCoder will run this test\'s steps in a browser to check its locators.');
    if (!choice) return;
    result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'GhostCoder: finding real locators', cancellable: true },
      (progress, token) => (choice === 'Paste HTML instead' ? pastedHtml(doc, { todos: remaining, po }) : autoCapture(context, doc, { todos: remaining, po, progress, token }))
    );
    if (result) {
      for (const [d, el] of result.assigned) assigned.set(d, el);
      if (cfg().get('askWhenUnsure')) {
        for (const d of descs) if (!assigned.has(d) && result.pool.length) { const el = await choose(d, result.pool); if (el) assigned.set(d, el); }
      }
    }
  }

  // Apply all replacements in one edit (bottom-up so offsets stay valid).
  const text = doc.getText();
  const live = findTodos(text);
  const edit = new vscode.WorkspaceEdit();
  const counts = { live: 0, existing: 0, code: 0, unverified: 0, skipped: 0 };
  const missing = [];
  for (const t of live) {
    const el = assigned.get(t.desc);
    if (!el) { counts.skipped++; missing.push(t.desc); continue; }
    const c = el.confidence;
    if (c === 'live' || c === 'live+code') counts.live++; else counts[c] = (counts[c] || 0) + 1;
    const note = c === 'code' ? ' /* GhostCoder: from code only — verify */' : c === 'unverified' ? ' /* GhostCoder: not unique on page — verify */' : '';
    edit.replace(doc.uri, new vscode.Range(doc.positionAt(t.start), doc.positionAt(t.end)), `.${el.locator.code}${note}`);
  }
  // Repair real locators that failed in the browser (every occurrence in the file).
  let repaired = 0;
  if (result && result.repairs && result.repairs.size) {
    const taken = [];
    for (const [oldCode, newCode] of result.repairs) {
      let from = 0, i;
      const needle = '.' + oldCode;
      while ((i = text.indexOf(needle, from)) >= 0) {
        if (!taken.some(([a, b]) => i < b && i + needle.length > a)) {
          edit.replace(doc.uri, new vscode.Range(doc.positionAt(i), doc.positionAt(i + needle.length)), '.' + newCode);
          taken.push([i, i + needle.length]);
          repaired++;
        }
        from = i + needle.length;
      }
    }
  }
  // Fix the first goto: relative path with no baseURL can't run, and a wrong guessed path (e.g. /login) shows a 404.
  if (result && result.url) {
    const g = firstGoto(text);
    const base = readBaseUrl(root);
    if (g && !/^https?:/.test(g.path)) {
      let replacement = null;
      if (!base) replacement = result.url;
      else {
        try { const u = new URL(result.url); if (u.origin === new URL(base).origin && u.pathname !== new URL(g.path, base).pathname) replacement = u.pathname + u.search; } catch { /* ignore */ }
      }
      if (replacement) {
        const start = g.index + g.raw.indexOf(g.path);
        edit.replace(doc.uri, new vscode.Range(doc.positionAt(start), doc.positionAt(start + g.path.length)), replacement);
        log(`  goto('${g.path}') → goto('${replacement}') (the page that was actually captured)`);
      }
    }
  }
  await vscode.workspace.applyEdit(edit);
  if (result && result.pageOf) {
    const key = 'ghostcoder.locPages:' + doc.uri.toString();
    const prev = context.workspaceState.get(key) || {};
    for (const [code, url] of result.pageOf) prev[code] = url;
    // repaired locators: forget the old code
    if (result.repairs) for (const oldCode of result.repairs.keys()) delete prev[oldCode];
    await context.workspaceState.update(key, prev);
  }
  {
    const tkey = 'ghostcoder.targets';
    const targets = context.workspaceState.get(tkey) || {};
    for (const [d, el] of assigned) if (el && el.locator && el.confidence !== 'code' && el.confidence !== 'unverified') targets[d] = el.locator.code;
    await context.workspaceState.update(tkey, targets);
  }
  if (active.stopped) { log('Resolve stopped by you.'); return; }
  if (opts.quiet) { if (afterResolve) await afterResolve(doc); return { counts, missing }; }

  const poFile = result && result.url ? savePageObjectAuto(result.liveElements.map((e) => ({ ...e, confidence: e.locator.verified ? 'live' : 'unverified' })), result.url, root) : null;
  if (afterResolve) await afterResolve(doc);

  const summary = `✅ ${counts.live} verified live · 🔵 ${counts.existing} from page objects · 🟠 ${counts.code} code only · ⚠️ ${counts.unverified} to check` + (repaired ? ` · 🔧 ${repaired} wrong locator(s) repaired` : '');
  log(`Resolve done: ${summary}${missing.length ? ' · not found: ' + missing.join(', ') : ''}`);
  const buttons = [];
  if (!missing.length) buttons.push('▶ Run test');
  if (missing.length) buttons.push('Pick manually');
  if (poFile) buttons.push('Open page object');
  const a = await vscode.window.showInformationMessage(
    `GhostCoder: ${summary}.` + (missing.length ? ` Not found on the page: ${missing.join(', ')}.` : ' All locators filled in.'),
    ...buttons
  );
  if (a === '▶ Run test') { await vscode.commands.executeCommand('ghostcoder.runFile', doc.uri); return; }
  if (a === 'Open page object') vscode.window.showTextDocument(await vscode.workspace.openTextDocument(poFile), { preview: false, viewColumn: vscode.ViewColumn.Beside });
  if (a === 'Pick manually' && result) {
    const edit2 = new vscode.WorkspaceEdit();
    const now = findTodos(doc.getText());
    for (const d of missing) {
      const el = await choose(d, result.pool);
      if (!el) continue;
      for (const t of now.filter((x) => x.desc === d)) edit2.replace(doc.uri, new vscode.Range(doc.positionAt(t.start), doc.positionAt(t.end)), `.${el.locator.code}`);
    }
    await vscode.workspace.applyEdit(edit2);
    if (afterResolve) await afterResolve(doc);
  }
}

async function capturePageObject(context, logger) {
  if (logger) log = logger;
  const doc = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document;
  const root = wsRoot(doc);
  const choice = await askPermission(context, 'Capture a page and generate a Page Object from it.');
  if (!choice) return;
  const pw = loadPw(root);
  if (!pw) return;
  let result;
  if (choice === 'Paste HTML instead') result = await pastedHtml(doc, { todos: [], po: [] });
  else {
    const url = normalizeUrl(await vscode.window.showInputBox({ title: 'GhostCoder: page to capture', value: context.workspaceState.get('ghostcoder.lastUrl') || '', placeHolder: 'https://www.saucedemo.com/', ignoreFocusOut: true, validateInput: (v) => (normalizeUrl(v) ? null : 'Enter a web address, e.g. https://www.saucedemo.com/') }));
    if (!url) return;
    context.workspaceState.update('ghostcoder.lastUrl', url);
    const session = new CaptureSession(pw);
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'GhostCoder: capturing page…' }, async () => {
        await session.open(url, { headless: cfg().get('captureHeadless') });
        await session.capture();
      });
      const scan = await scanCode(root, url, doc);
      const els = scan ? merge(session.elements, scan) : session.elements.map((e) => ({ ...e, confidence: e.locator.verified ? 'live' : 'unverified' }));
      result = { liveElements: els, url };
    } finally {
      await session.close();
    }
  }
  if (!result || !result.liveElements.length) return;
  const { className, code } = generate(result.liveElements, result.url);
  if (!root) {
    const d = await vscode.workspace.openTextDocument({ language: 'typescript', content: code });
    return vscode.window.showTextDocument(d);
  }
  const { dir } = pageObjectFile(root, className);
  let file = path.join(dir, className.replace(/Page$/, '').replace(/^./, (c) => c.toLowerCase()) + '.page.ts');
  let n = 2;
  while (fs.existsSync(file)) file = file.replace(/(\d+)?\.page\.ts$/, `${n++}.page.ts`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, code, 'utf8');
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file), { preview: false });
}

// The start URL GhostCoder knows for this file (remembered from Resolve), or for the project.
function knownStartUrl(context, doc) {
  return context.workspaceState.get('ghostcoder.url:' + doc.uri.toString()) || context.workspaceState.get('ghostcoder.lastUrl') || '';
}

// True when the first goto can't run: relative path (or placeholder) and no baseURL in playwright.config.
function needsStartUrl(doc) {
  const g = firstGoto(doc.getText());
  if (!g || /^https?:/.test(g.path)) return false;
  return !readBaseUrl(wsRoot(doc));
}

// Make the first goto runnable: absolute URL when there is no baseURL.
async function fixStartUrl(context, doc, logger) {
  if (logger) log = logger;
  doc = doc || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document);
  if (!doc) return;
  const g = firstGoto(doc.getText());
  if (!g) return vscode.window.showInformationMessage('GhostCoder: no page.goto(...) in this file.');
  if (/^https?:/.test(g.path)) return vscode.window.showInformationMessage('GhostCoder: the start URL is already a full address.');
  const base = readBaseUrl(wsRoot(doc));
  if (base) return vscode.window.showInformationMessage(`GhostCoder: baseURL is set (${base}), so '${g.path}' will work.`);
  const pick = await pickUrl(context, doc, wsRoot(doc));
  if (!pick) return;
  context.workspaceState.update('ghostcoder.url:' + doc.uri.toString(), pick.url);
  context.workspaceState.update('ghostcoder.lastUrl', pick.url);
  let target = pick.url;
  if (g.path && g.path !== '/' && !/^TODO/i.test(g.path) && pick.asked === false) target = new URL(g.path, pick.url).toString();
  const edit = new vscode.WorkspaceEdit();
  const start = g.index + g.raw.indexOf(g.path);
  edit.replace(doc.uri, new vscode.Range(doc.positionAt(start), doc.positionAt(start + g.path.length)), target);
  await vscode.workspace.applyEdit(edit);
  log(`  goto('${g.path}') → goto('${target}')`);
  vscode.window.showInformationMessage(`GhostCoder: start URL set to ${target}. Tip: add  baseURL: '${new URL(target).origin}'  under "use" in playwright.config to use short paths.`);
}

module.exports = { resolveLocators, capturePageObject, readSteps, testConsts, normalizeUrl, knownStartUrl, needsStartUrl, fixStartUrl, readBaseUrl, stopAll, firstGoto, wsRoot };
