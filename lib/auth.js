'use strict';
// Login once, reuse the session: auth.setup file + playwright.config patch + .gitignore/.env.example lines.
// Passwords are read from environment variables at run time — never written to any file.

const AUTH_FILE = 'playwright/.auth/user.json';
const jq = (s) => "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";

function setupFile({ loginUrl = '/', known = {}, ts = true, afterLoginUrl = '' } = {}) {
  const loc = (t, alts) => {
    for (const k of [t, ...alts]) if (known[k]) return `page.${known[k]}`;
    return `page.locator(${jq('TODO: ' + t)})`;
  };
  const user = loc('username input', ['user name input', 'email input', 'login input']);
  const pass = loc('password input', []);
  const btn = loc('login button', ['log in button', 'sign in button', 'submit button']);
  const done = afterLoginUrl
    ? `  await expect(page).toHaveURL(/${afterLoginUrl.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}/);`
    : `  await expect(page).not.toHaveURL(${jq(loginUrl)});`;
  return [
    ts ? "import { test as setup, expect } from '@playwright/test';" : "const { test: setup, expect } = require('@playwright/test');",
    '',
    '// GhostCoder: logs in ONCE and saves the session; every test then starts already logged in.',
    '// Give the login at run time — GhostCoder never stores passwords:',
    '//   PowerShell:  $env:APP_USERNAME="..."; $env:APP_PASSWORD="..."; npx playwright test',
    '//   bash:        APP_USERNAME=... APP_PASSWORD=... npx playwright test',
    `const authFile = ${jq(AUTH_FILE)};`,
    '',
    "setup('log in once and save the session', async ({ page }) => {",
    '  const username = process.env.APP_USERNAME;',
    '  const password = process.env.APP_PASSWORD;',
    "  if (!username || !password) throw new Error('Set APP_USERNAME and APP_PASSWORD before running the tests.');",
    `  await page.goto(${jq(loginUrl)});`,
    `  await ${user}.fill(username);`,
    `  await ${pass}.fill(password);`,
    `  await ${btn}.click();`,
    done,
    '  await page.context().storageState({ path: authFile });',
    '});',
    '',
  ].join('\n');
}

// Returns { text, changed, note } — patches the usual `npm init playwright` config shape.
function patchConfig(text) {
  if (/\.setup\.[cm]?[jt]s|name:\s*['"]setup['"]/.test(text)) return { text, changed: false, note: 'already has a setup project' };
  const m = /projects\s*:\s*\[/.exec(text);
  if (!m) return { text, changed: false, note: 'no projects list found' };
  // find the end of the projects array
  let depth = 0, end = -1;
  for (let i = m.index + m[0].length - 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '[' || ch === '{' || ch === '(') depth++;
    else if (ch === ']' || ch === '}' || ch === ')') { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) return { text, changed: false, note: 'could not read the projects list' };
  const inner = text.slice(m.index + m[0].length, end);
  const lineStart = text.lastIndexOf('\n', m.index) + 1;
  const ind = text.slice(lineStart, m.index).match(/^\s*/)[0] + '  ';
  let count = 0;
  // only active (not commented) project entries: `use: { ...devices['X'] }`
  const patched = inner.split('\n').map((line) => {
    if (/^\s*\/\//.test(line)) return line;
    return line.replace(/use\s*:\s*\{\s*\.\.\.devices\[(['"][^'"]+['"])\]\s*\}/, (all, dev) => {
      count++;
      return `use: { ...devices[${dev}], storageState: ${jq(AUTH_FILE)} },\n${line.match(/^\s*/)[0]}dependencies: ['setup']`;
    }).replace(/dependencies: \['setup'\],\s*,/, "dependencies: ['setup'],");
  }).join('\n');
  if (!count) return { text, changed: false, note: 'no `use: { ...devices[...] }` projects to update' };
  const setup = `\n${ind}{ name: 'setup', testMatch: /.*\\.setup\\.[cm]?[jt]s/ },`;
  const out = text.slice(0, m.index + m[0].length) + setup + patched + text.slice(end);
  return { text: out, changed: true, note: `${count} project(s) now log in once via the setup project` };
}

const SNIPPET = [
  'projects: [',
  "  { name: 'setup', testMatch: /.*\\.setup\\.[cm]?[jt]s/ },",
  '  {',
  "    name: 'chromium',",
  `    use: { ...devices['Desktop Chrome'], storageState: '${AUTH_FILE}' },`,
  "    dependencies: ['setup'],",
  '  },',
  '],',
].join('\n');

function addLines(text, lines) {
  const have = new Set(String(text || '').split(/\r?\n/).map((l) => l.trim()));
  const add = lines.filter((l) => !have.has(l.trim()));
  if (!add.length) return null;
  const t = String(text || '');
  return t + (t && !t.endsWith('\n') ? '\n' : '') + add.join('\n') + '\n';
}

// A login test must start logged OUT.
const LOGGED_OUT = "test.use({ storageState: { cookies: [], origins: [] } });";
function markLoggedOut(text) {
  if (text.includes('storageState: { cookies: []')) return null;
  const lines = text.split('\n');
  let last = -1;
  lines.forEach((l, i) => { if (/^\s*(import\s|const\s*\{[^}]*\}\s*=\s*require\()/.test(l)) last = i; });
  lines.splice(last + 1, 0, ...(last >= 0 ? ['', '// GhostCoder: login tests start logged out (the other tests reuse the saved session).', LOGGED_OUT] : [LOGGED_OUT, '']));
  return lines.join('\n');
}

module.exports = { setupFile, patchConfig, addLines, markLoggedOut, AUTH_FILE, SNIPPET, LOGGED_OUT };
