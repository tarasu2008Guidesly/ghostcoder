// Opens a real browser with the user's own Playwright install and captures elements + verified locators.

const path = require('path');
const { execSync } = require('child_process');
const { extractElements } = require('./extract');
const { pickVerified } = require('./locators');

function loadPlaywright(workspaceRoot) {
  const roots = [workspaceRoot, path.join(__dirname, '..')].filter(Boolean);
  try {
    roots.push(execSync('npm root -g', { encoding: 'utf8', timeout: 5000 }).trim());
  } catch { /* npm not on PATH */ }
  for (const pkg of ['playwright', '@playwright/test', 'playwright-core']) {
    for (const r of roots) {
      try {
        const p = require.resolve(pkg, { paths: [r] });
        const mod = require(p);
        if (mod && mod.chromium) return { chromium: mod.chromium, from: path.dirname(p) };
      } catch { /* try next */ }
    }
  }
  return null;
}

async function launch(chromium, headless) {
  try { return await launchOnce(chromium, headless); } catch (e) {
    await new Promise((r) => setTimeout(r, 1500)); // first start can time out — try once more
    return launchOnce(chromium, headless);
  }
}

async function launchOnce(chromium, headless) {
  const errors = [];
  for (const opts of [{}, { channel: 'msedge' }, { channel: 'chrome' }]) {
    try {
      return await chromium.launch({ headless, ...opts });
    } catch (e) {
      errors.push((opts.channel || 'chromium') + ': ' + e.message.split('\n')[0]);
    }
  }
  throw new Error('Could not start a browser.\n' + errors.join('\n') + '\nRun: npx playwright install chromium');
}

class CaptureSession {
  constructor(pw) {
    this.pw = pw;
    this.browser = null;
    this.context = null;
    this.page = null;
    this.elements = []; // accumulated across captures
  }

  async open(url, { headless = false, storageState } = {}) {
    this.browser = await launch(this.pw.chromium, headless);
    this.context = await this.browser.newContext(storageState ? { storageState } : {});
    this.page = await this.context.newPage();
    if (url) {
      await this.navigate(url);
      await this.page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {}); // let JS apps render
    }
  }

  // Robust page opening. Handles: slow first start, a redirect/error page interrupting the first
  // navigation ("only opens the second time"), and https → http for local/Stage servers.
  async navigate(url) {
    let last;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: attempt === 1 ? 30000 : 45000 });
        return url;
      } catch (e) {
        last = e;
        if (!this.isOpen()) throw e;
        const msg = e.message || '';
        if (/interrupted by another navigation/i.test(msg)) {
          await this.page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
          const now = this.page.url();
          if (/^https?:/.test(now)) return now; // it did arrive (e.g. after a redirect)
        }
        if (/^https:/.test(url) && /ERR_SSL|SSL_PROTOCOL|ERR_CONNECTION_(REFUSED|RESET|CLOSED)|chrome-error/i.test(msg)) url = url.replace(/^https:/, 'http:');
        if (/^chrome-error:/.test(this.page.url()) || /interrupted/i.test(msg)) {
          await this.page.close().catch(() => {});
          this.page = await this.context.newPage();
        }
        await new Promise((r) => setTimeout(r, 800 * attempt));
      }
    }
    throw last;
  }

  async setHtml(html) {
    await this.page.setContent(html, { waitUntil: 'domcontentloaded' });
  }

  isOpen() {
    return !!(this.browser && this.browser.isConnected() && this.page && !this.page.isClosed());
  }

  // Capture what is visible right now; merge with earlier captures.
  async capture() {
    if (!this.isOpen()) throw new Error('The browser window was closed.');
    await this.page.waitForLoadState('domcontentloaded').catch(() => {});
    const raw = await this.page.evaluate(extractElements);
    const url = this.page.url();
    let added = 0;
    for (const el of raw) {
      const loc = await pickVerified(this.page, el);
      if (!loc) continue;
      const key = loc.code;
      const existing = this.elements.find((e) => e.locator.code === key);
      if (existing) {
        // the page changed (badge "1" → "2", button "Add to cart" → "Remove"): keep the latest state
        if (loc.verified) existing.locator.verified = true;
        existing.text = el.text;
        existing.name = el.name;
        existing.url = url;
        continue;
      }
      this.elements.push({ ...el, url, source: 'live', locator: loc });
      added++;
    }
    return { added, total: this.elements.length, url };
  }

  async close() {
    try { if (this.browser) await this.browser.close(); } catch { /* already closed */ }
    this.browser = this.context = this.page = null;
  }
}

module.exports = { loadPlaywright, CaptureSession };

// ---------- turning locator code back into a live Playwright locator (no eval) ----------

function splitTopLevel(s, sep) {
  const out = []; let depth = 0, cur = '', q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { cur += ch; if (ch === '\\') { cur += s[++i] || ''; continue; } if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { q = ch; cur += ch; continue; }
    if ('([{'.includes(ch)) depth++;
    if (')]}'.includes(ch)) depth--;
    if (ch === sep && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

// Parse a JS literal argument list like  'button', { name: 'Login', exact: true }  without eval.
function parseArgs(s, consts = {}) {
  return splitTopLevel(s, ',').map((a) => a.trim()).filter(Boolean).map((a) => parseValue(a, consts));
}
function parseValue(a, consts) {
  a = a.trim();
  const str = a.match(/^(['"`])((?:\\.|(?!\1).)*)\1$/);
  if (str) return str[2].replace(/\\(['"`\\])/g, '$1');
  if (/^-?\d+(\.\d+)?$/.test(a)) return Number(a);
  if (a === 'true' || a === 'false') return a === 'true';
  const re = a.match(/^\/(.+)\/([gimsuy]*)$/);
  if (re) return new RegExp(re[1], re[2]);
  const env = a.match(/^process\.env\.(\w+)!?$/) || a.match(/^process\.env\[['"](\w+)['"]\]!?$/);
  if (env) return process.env[env[1]] ?? `<${env[1]}>`;
  if (/^\w+$/.test(a) && consts[a] !== undefined) return consts[a];
  if (a.startsWith('{')) {
    const obj = {};
    for (const part of splitTopLevel(a.slice(1, -1), ',')) {
      const i = part.indexOf(':');
      if (i < 0) continue;
      obj[part.slice(0, i).trim().replace(/^['"]|['"]$/g, '')] = parseValue(part.slice(i + 1), consts);
    }
    return obj;
  }
  return undefined; // unknown expression
}

// "getByRole('button', { name: 'Login' }).first()"  ->  page.getByRole('button', { name: 'Login' }).first()
const ALLOWED = new Set(['getByRole', 'getByLabel', 'getByPlaceholder', 'getByTestId', 'getByText', 'getByAltText', 'getByTitle', 'locator', 'filter', 'first', 'last', 'nth', 'frameLocator']);
function makeLocator(page, code, consts = {}) {
  let target = page;
  const re = /\.?(\w+)\(((?:[^()'"`]|'(?:\\.|[^'])*'|"(?:\\.|[^"])*"|`(?:\\.|[^`])*`|\((?:[^()]|\([^()]*\))*\))*)\)/gy;
  let m, pos = 0;
  const src = code.trim();
  while (pos < src.length) {
    re.lastIndex = pos;
    m = re.exec(src);
    if (!m) throw new Error('cannot read locator: ' + code);
    if (!ALLOWED.has(m[1])) throw new Error('unsupported in locator: ' + m[1]);
    const args = parseArgs(m[2], consts);
    if (args.some((a) => a === undefined)) throw new Error('unknown value in locator: ' + code);
    target = target[m[1]](...args);
    pos = re.lastIndex;
  }
  return target;
}

module.exports.makeLocator = makeLocator;
module.exports.parseValue = parseValue;
module.exports.splitTopLevel = splitTopLevel;
