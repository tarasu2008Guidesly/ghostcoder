#!/usr/bin/env node
'use strict';
// GhostCoder command line — the same engine as the VS Code extension, for terminals and CI jobs.
const fs = require('fs');
const path = require('path');
const lib = (n) => require(path.join(__dirname, '..', 'lib', n));
const planner = lib('plan');
const tcin = lib('tcinput');
const tc = lib('tc');
const exporters = lib('exporters');
const apiGen = lib('api');
const frameworks = lib('frameworks');
const providers = lib('providers');
const { findTodos } = lib('match');

const VERSION = require(path.join(__dirname, '..', 'package.json')).version;
const HELP = `GhostCoder ${VERSION} — plain-English test cases → Playwright tests

Usage: ghostcoder <command> [files or folders] [options]

  write    <files…>   Write a test under every test-case comment ("// create test case for login",
                      "// TC-7: …" + steps). Clear steps need no model; otherwise Ollama is used.
  check    <paths…>   CI gate: list dummy (TODO) locators and tests without plain-English steps.
                      Exit code 1 when any TODO locator is left.
  export   <paths…>   --format xlsx | testrail | xray | csv | md   [--out test-cases]
  convert  <files…>   --to cypress | selenium | wdio   [--out exports]
  api      <curl.txt | openapi.json | openapi.yaml>   [--out tests/api/name.api.spec.ts]
  help | version

Options
  --model <name>      Ollama model for write (default qwen2.5-coder:7b, or $GHOSTCODER_MODEL)
  --ollama <url>      Ollama URL (default http://127.0.0.1:11434, or $OLLAMA_HOST)
  --base-url <url>    Start URL for written tests (default: baseURL from playwright.config)
  --dry-run           write: print the result instead of changing files
Secrets are never written into files: tokens and passwords become process.env reads.`;

function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) out.flags[k] = v;
      else if (argv[i + 1] && !argv[i + 1].startsWith('--') && !['dry-run', 'json'].includes(k)) out.flags[k] = argv[++i];
      else out.flags[k] = true;
    } else out._.push(a);
  }
  return out;
}

const TEST_FILE = /\.(spec|test|setup)\.[cm]?[jt]sx?$/;
function expand(paths, re = TEST_FILE) {
  const files = [];
  const walk = (p) => {
    let st;
    try { st = fs.statSync(p); } catch (_) { return; }
    if (st.isDirectory()) {
      for (const e of fs.readdirSync(p)) if (!/^(node_modules|\.git|dist|build|test-results|playwright-report|exports)$/.test(e)) walk(path.join(p, e));
    } else if (re.test(p)) files.push(p);
  };
  (paths.length ? paths : ['.']).forEach(walk);
  return files.sort();
}

function readBaseUrl(start) {
  let dir = path.resolve(start);
  for (let i = 0; i < 6; i++) {
    for (const n of ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs']) {
      const f = path.join(dir, n);
      if (fs.existsSync(f)) { const m = fs.readFileSync(f, 'utf8').match(/^\s*baseURL\s*:\s*(?:process\.env\.\w+\s*(?:\|\||\?\?)\s*)?['"`]([^'"`]+)['"`]/m); return m ? m[1] : ''; }
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return '';
}

const say = (...a) => console.log(...a);
const fail = (msg) => { console.error('ghostcoder: ' + msg); process.exitCode = 2; };

// ---------- write ----------
async function cmdWrite(files, f) {
  if (!files.length) return fail('write needs at least one test file');
  const opts = {
    provider: 'ollama', ollamaUrl: f.ollama || process.env.OLLAMA_HOST || 'http://127.0.0.1:11434',
    model: f.model || process.env.GHOSTCODER_MODEL || 'qwen2.5-coder:7b', temperature: 0.1, maxTokens: 900, json: true, gpuMode: 'auto', keepAlive: '30m',
  };
  let written = 0;
  for (const file of files) {
    const crlf = /\r\n/.test(fs.readFileSync(file, 'utf8'));
    let text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const base = f['base-url'] || readBaseUrl(path.dirname(file));
    const su = base ? (f['base-url'] ? base : '/') : '';
    // bottom-up so line numbers stay valid
    const cases = tcin.findCases(text.split('\n'), tc.MARK).filter((c) => !hasTestBelow(text.split('\n'), c.endLine)).reverse();
    for (const c of cases) {
      let plan = null;
      const direct = c.details.length ? planner.planFromDetails(c.title, c.details, { startUrl: su }) : null;
      if (direct) plan = planner.normalize({ steps: direct.steps }, tcin.caseText(c), { startUrl: su, title: c.title });
      if (!plan) {
        try {
          const raw = await providers.complete(opts, planner.planPrompt(tcin.caseText(c), { startUrl: su }), '').promise;
          plan = planner.normalize(raw, tcin.caseText(c), { startUrl: su, title: c.title });
        } catch (e) { fail(`${path.basename(file)}: "${c.title}" needs a model and Ollama did not answer (${e.message.slice(0, 80)}). Write the steps under the comment, or start Ollama.`); continue; }
      }
      if (!plan || plan.steps.length < 2) { fail(`${path.basename(file)}: could not understand "${c.title}"`); continue; }
      const lines = text.split('\n');
      const id = c.id || tcin.nextId(text);
      const block = planner.planBlock(plan, { id, mark: tc.MARK }) + '\n' + planner.toCode(plan, {});
      lines.splice(c.startLine, c.endLine - c.startLine + 1, ...block.split('\n'));
      text = lines.join('\n');
      written++;
      say(`✔ ${path.relative(process.cwd(), file)}: ${id} ${plan.title} (${plan.steps.length} steps)`);
    }
    if (!/['"]@playwright\/test['"]/.test(text) && /\btest\(/.test(text)) text = "import { test, expect } from '@playwright/test';\n\n" + text;
    if (f['dry-run']) say(text);
    else if (cases.length) fs.writeFileSync(file, crlf ? text.replace(/\n/g, '\r\n') : text);
  }
  say(`${written} test(s) written.${written ? ' Dummy locators look like locator(\'TODO: …\') — resolve them with the VS Code extension (🔍 Resolve) or by hand.' : ''}`);
  return written;
}
function hasTestBelow(lines, end) {
  for (let l = end + 1; l < Math.min(lines.length, end + 4); l++) { if (!lines[l].trim()) continue; return /^\s*(test|it)(\.\w+)?\s*\(/.test(lines[l]); }
  return false;
}

// ---------- check ----------
function cmdCheck(paths, f) {
  const files = expand(paths);
  let todos = 0, noSteps = 0, tests = 0;
  const report = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const rel = path.relative(process.cwd(), file);
    for (const t of findTodos(text)) { todos++; report.push(`${rel}:${text.slice(0, t.start).split("\n").length}  TODO locator: ${t.desc}`); }
    for (const t of tc.parseTests(text)) { tests++; if (!t.existing) { noSteps++; report.push(`${rel}:${text.slice(0, t.lineStart).split('\n').length}  no plain-English steps: ${t.title}`); } }
  }
  if (f.json) say(JSON.stringify({ files: files.length, tests, todos, noSteps, report }, null, 2));
  else { report.forEach((r) => say(r)); say(`${files.length} file(s), ${tests} test(s): ${todos} TODO locator(s), ${noSteps} without plain-English steps.`); }
  if (todos) process.exitCode = 1;
  return { files: files.length, tests, todos, noSteps };
}

// ---------- export ----------
function cmdExport(paths, f) {
  const format = String(f.format || 'xlsx').toLowerCase();
  const files = expand(paths);
  const cases = [];
  for (const file of files) cases.push(...tc.collect(fs.readFileSync(file, 'utf8'), path.relative(process.cwd(), file).replace(/\\/g, '/')));
  if (!cases.length) return fail('no tests found');
  const outDir = f.out || 'test-cases';
  fs.mkdirSync(outDir, { recursive: true });
  const name = { xlsx: 'test-cases.xlsx', testrail: 'test-cases.testrail.csv', xray: 'test-cases.xray.csv', csv: 'test-cases.csv', md: 'test-cases.md' }[format];
  if (!name) return fail('--format must be xlsx, testrail, xray, csv or md');
  const data = format === 'xlsx' ? exporters.toXlsx(cases) : format === 'testrail' ? exporters.toTestRailCsv(cases) : format === 'xray' ? exporters.toXrayCsv(cases) : format === 'csv' ? tc.toCsv(cases) : tc.toMarkdown(cases, 'Test cases');
  const out = path.join(outDir, name);
  fs.writeFileSync(out, data);
  say(`✔ ${cases.length} test case(s) → ${out}`);
  return out;
}

// ---------- convert ----------
function knownFrom(t) {
  const known = {};
  for (const sm of t.body.matchAll(/test\.step\(\s*(['"`])(.*?)\1\s*,\s*async\s*\(\s*\)\s*=>\s*\{([\s\S]*?)\}\s*\)/g)) {
    const st = planner.parseSentence(sm[2]);
    const loc = (sm[3].match(/page\.((?:getBy\w+|locator)\((?!\s*['"`]TODO:)(?:[^()]|\([^()]*\))*\)(?:\.(?:filter|first|last|nth)\((?:[^()]|\([^()]*\))*\))*)/) || [])[1];
    if (st && st.target && loc) known[st.target] = loc;
  }
  return known;
}
function cmdConvert(files, f) {
  const to = String(f.to || '').toLowerCase().replace('webdriverio', 'wdio');
  if (!['cypress', 'selenium', 'wdio'].includes(to)) return fail('--to must be cypress, selenium or wdio');
  const outs = [];
  for (const file of expand(files)) {
    const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const plans = [];
    const known = {};
    for (const t of tc.parseTests(text)) {
      if (!t.existing) continue;
      const p = planner.planFromBlock(t.existing.raw, t.title);
      if (p.steps.length) { plans.push(p); Object.assign(known, knownFrom(t)); }
    }
    if (!plans.length) { say(`- ${path.relative(process.cwd(), file)}: no tests with plain-English steps, skipped`); continue; }
    const base = path.basename(file).replace(/\.(spec|test)?\.?[cm]?[jt]sx?$/, '') || 'tests';
    const dir = path.join(f.out || 'exports', { cypress: 'cypress', selenium: 'selenium', wdio: 'webdriverio' }[to]);
    fs.mkdirSync(dir, { recursive: true });
    let out;
    if (to === 'selenium') { const r = frameworks.toSeleniumJava(plans, { known, title: base, pkg: f.package || '' }); out = path.join(dir, r.className + '.java'); fs.writeFileSync(out, r.code); }
    else { out = path.join(dir, to === 'cypress' ? `${base}.cy.js` : `${base}.e2e.js`); fs.writeFileSync(out, (to === 'cypress' ? frameworks.toCypress : frameworks.toWdio)(plans, { known, title: base })); }
    outs.push(out);
    say(`✔ ${path.relative(process.cwd(), file)} → ${out} (${plans.length} test(s))`);
  }
  return outs;
}

// ---------- api ----------
function cmdApi(files, f) {
  const src = files[0];
  if (!src) return fail('api needs a curl text file or an OpenAPI file');
  const text = fs.readFileSync(src, 'utf8');
  const spec = apiGen.parseSpec(text);
  let code, env;
  if (spec) { const r = apiGen.openApiToTests(spec); code = r.file; env = r.env; }
  else {
    const reqs = text.split(/(?=^\s*curl\s)/m).map(apiGen.parseCurl).filter(Boolean);
    if (!reqs.length) return fail(`${src} is not a curl command or an OpenAPI/Swagger spec`);
    const all = new Set();
    const tests = reqs.map((r) => { const t = apiGen.curlToTest(r); t.env.forEach((e) => all.add(e)); return t.code; });
    env = [...all];
    code = "import { test, expect } from '@playwright/test';\n\n" + (env.length ? `// Set ${env.join(', ')} when you run these tests.\n` : '') + tests.join('\n\n') + '\n';
  }
  const out = f.out || path.join('tests', 'api', path.basename(src).replace(/\.[^.]+$/, '') + '.api.spec.ts');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, code);
  say(`✔ ${out}${env.length ? ' — set ' + env.join(', ') + ' when you run it' : ''}`);
  return out;
}

async function main(argv) {
  const a = parseArgs(argv);
  const cmd = a._.shift();
  switch (cmd) {
    case 'write': return cmdWrite(expand(a._), a.flags);
    case 'check': return cmdCheck(a._, a.flags);
    case 'export': return cmdExport(a._, a.flags);
    case 'convert': return cmdConvert(a._, a.flags);
    case 'api': return cmdApi(a._, a.flags);
    case 'version': case '--version': case '-v': return say(VERSION);
    case undefined: case 'help': case '--help': case '-h': return say(HELP);
    default: fail(`unknown command "${cmd}"`); say(HELP);
  }
}

if (require.main === module) main(process.argv.slice(2)).catch((e) => { console.error(e); process.exitCode = 2; });
module.exports = { main, parseArgs };
