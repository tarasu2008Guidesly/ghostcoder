// Runs Playwright tests and reads the results (no VS Code API here).

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Find the project's Playwright CLI.
function findCli(root) {
  for (const pkg of ['@playwright/test/cli', 'playwright/cli']) {
    try { return require.resolve(pkg, { paths: [root] }); } catch { /* next */ }
  }
  return null;
}

let current = null; // running child process (for Stop)

function stop() {
  if (current) { try { process.platform === 'win32' ? spawn('taskkill', ['/pid', String(current.pid), '/T', '/F']) : current.kill('SIGTERM'); } catch { /* gone */ } }
}

/**
 * targets: ['tests/a.spec.ts:12', 'tests/b.spec.ts']
 * Returns { ok, results: [{ file, line, title, status, durationMs, error }], output }
 */
function run({ root, targets, onLog = () => {}, timeoutMs = 10 * 60 * 1000, extraArgs = [] }) {
  return new Promise((resolve) => {
    const cli = findCli(root);
    const jsonFile = path.join(os.tmpdir(), `ghostcoder-pw-${process.pid}-${Date.now()}.json`);
    const args = ['test', ...targets, '--reporter=json', ...extraArgs];
    const env = { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: jsonFile, FORCE_COLOR: '0' };
    let child;
    if (cli) {
      // VS Code's own binary is Electron: run it as plain Node
      env.ELECTRON_RUN_AS_NODE = '1';
      child = spawn(process.execPath, [cli, ...args], { cwd: root, env });
    } else {
      child = spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['playwright', ...args], { cwd: root, env, shell: process.platform === 'win32' });
    }
    current = child;
    let output = '';
    const onData = (d) => { output += d; };
    child.stdout.on('data', onData);
    child.stderr.on('data', (d) => { output += d; onLog(String(d).trimEnd()); });
    const timer = setTimeout(() => { onLog('run timed out'); stop(); }, timeoutMs);
    child.on('error', (e) => { output += '\n' + e.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      current = null;
      let report = null;
      try { report = JSON.parse(fs.readFileSync(jsonFile, 'utf8')); } catch { /* no report */ }
      try { fs.unlinkSync(jsonFile); } catch { /* ignore */ }
      if (!report) {
        // fall back to stdout (older Playwright prints JSON there)
        try { report = JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1)); } catch { /* none */ }
      }
      if (!report) {
        const missing = /Cannot find module|not recognized|command not found|ENOENT/.test(output);
        return resolve({ ok: false, results: [], output, setupProblem: missing ? 'Playwright is not installed in this project (npm i -D @playwright/test && npx playwright install chromium).' : null, exitCode: code });
      }
      resolve({ ok: code === 0, results: flatten(report, root), output, exitCode: code });
    });
  });
}

function flatten(report, root) {
  const out = [];
  const walk = (suite) => {
    for (const spec of suite.specs || []) {
      for (const t of spec.tests || []) {
        const r = (t.results || [])[t.results.length - 1] || {};
        const err = (r.errors && r.errors[0]) || r.error || null;
        const status = t.status === 'expected' ? 'passed' : t.status === 'skipped' ? 'skipped' : t.status === 'flaky' ? 'flaky' : 'failed';
        out.push({
          file: path.resolve(root, report.config && report.config.rootDir ? path.relative(root, path.resolve(report.config.rootDir, spec.file)) : spec.file),
          line: spec.line,
          title: spec.title,
          status,
          durationMs: r.duration || 0,
          error: err ? describeError(stripAnsi(err.message || err.value || ''), err.location) : null,
        });
      }
    }
    for (const s of suite.suites || []) walk(s);
  };
  for (const s of report.suites || []) walk(s);
  return out;
}

const stripAnsi = (s) => String(s).replace(/\u001b\[[0-9;]*m/g, '');

// What kind of failure is it, and what did the page actually show?
function describeError(message, location) {
  const m = message;
  let kind = 'other';
  if (/while parsing css selector "TODO:|TODO:/.test(m)) kind = 'todo';
  else if (/strict mode violation/i.test(m)) kind = 'locator';
  else if (/Element is not an <input>|not editable|not a checkbox|not a <select>|does not have a role allowing/i.test(m)) kind = 'locator';
  else if (/waiting for (locator|getBy)|element\(s\) not found|Timeout \d+ms exceeded\.[\s\S]*waiting for/i.test(m) && !/expect\(/.test(m.split('\n')[0])) kind = 'locator';
  else if (/expect\(.*\)\.(toHaveText|toContainText|toHaveValue|toHaveTitle|toHaveURL|toHaveCount)/.test(m)) {
    kind = /element\(s\) not found/.test(m) && !/^\s*Received(?: string| value)?:/mi.test(m) ? 'locator' : 'assertion';
  } else if (/expect\(.*\)\.(toBeVisible|toBeHidden)/.test(m)) kind = /element\(s\) not found|waiting for/.test(m) ? 'locator' : 'assertion';
  else if (/Cannot navigate to invalid URL|net::ERR_|page\.goto/i.test(m)) kind = 'navigation';
  // Playwright: "Expected: "Productz"" / "Received: "Products"" (older: "Expected string:" / "Received string:")
  const grab = (word) => {
    const mm = m.match(new RegExp('^\\s*' + word + '(?: string| pattern| substring| value)?:\\s*(.*)$', 'mi'));
    if (!mm) return undefined;
    let v = mm[1].trim();
    if (/^".*"$/.test(v)) v = v.slice(1, -1).replace(/\\"/g, '"');
    return v;
  };
  const expected = grab('Expected');
  const received = grab('Received');
  const first = m.split('\n').find((l) => l.trim()) || m;
  return { kind, message: m, short: first.replace(/^Error:\s*/, '').slice(0, 140), expected, received, line: location && location.line, file: location && location.file };
}

module.exports = { run, stop, findCli, describeError, flatten };
