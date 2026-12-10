// Ghost text for plain-English test cases (.md / .txt) in testwhisper projects.
// GhostCoder does not write these lines itself: it asks the project's own testwhisper
// ("npx testwhisper cases next"), so the suggestions follow the project's format, AI model and notes.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const CONFIG_FILES = ['ai.config.ts', 'ai.config.mts', 'ai.config.js', 'ai.config.mjs', 'ai.config.json'];
const MIN_VERSION = [0, 3, 0];

// The testwhisper project a file belongs to: the nearest folder above it with testwhisper installed and an ai.config file.
function findProject(file) {
  let dir = path.dirname(file);
  for (;;) {
    const pkg = path.join(dir, 'node_modules', 'testwhisper', 'package.json');
    if (fs.existsSync(pkg) && CONFIG_FILES.some((name) => fs.existsSync(path.join(dir, name)))) {
      let version = '0.0.0';
      try { version = JSON.parse(fs.readFileSync(pkg, 'utf8')).version || version; } catch {}
      return { dir, cli: path.join(dir, 'node_modules', 'testwhisper', 'dist', 'cli.js'), version, supported: newEnough(version) };
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function newEnough(version) {
  const parts = String(version).split(/[.-]/).map(Number);
  for (let i = 0; i < 3; i++) {
    if ((parts[i] || 0) !== MIN_VERSION[i]) return (parts[i] || 0) > MIN_VERSION[i];
  }
  return true;
}

// Test case files: .md and .txt inside tests/cases/. README files and anything under a "_" folder are skipped, as testwhisper does.
function isCaseFile(project, file) {
  if (!project || !/\.(md|txt)$/i.test(file)) return false;
  const rel = path.relative(path.join(project.dir, 'tests', 'cases'), file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return !rel.split(/[\\/]/).some((part) => part.startsWith('_') || /^readme\./i.test(part));
}

// Only at the end of a line, and only inside a test case (below a "# heading").
function shouldSuggest(lines, line, character) {
  const current = lines[line] || '';
  if (current.slice(character).trim()) return false;
  if (/^\s*#/.test(current) || /^\s*<!--/.test(current)) return false;
  for (let l = line - 1; l >= 0; l--) {
    if (/^\s*#{1,6}\s+\S/.test(lines[l])) return true;
    if (/^\s*---\s*$/.test(lines[l])) return false;
  }
  return false;
}

// testwhisper answers with the whole line. VS Code shows only what comes after what was already typed,
// so the answer must start with it. "3. " typed + "Click Save" answered → "3. Click Save".
function lineToInsert(typed, suggestion) {
  const s = String(suggestion || '').trim();
  if (!s) return '';
  const t = typed.trimStart();
  if (!t) return s;
  if (s.toLowerCase().startsWith(t.toLowerCase())) return t + s.slice(t.length);
  const number = t.match(/^(\d+[.)]\s*|[-*]\s+)/);
  if (number) {
    const bare = s.replace(/^(\d+[.)]|[-*])\s*/, '');
    const rest = t.slice(number[0].length);
    if (bare.toLowerCase().startsWith(rest.toLowerCase())) return number[0] + rest + bare.slice(rest.length);
  }
  return '';
}

// Runs "testwhisper cases next" with the text on screen (saved or not). Resolves with the suggested line, or '' .
function suggestNext(project, text, line, options = {}) {
  const { signal, node = 'node', timeoutMs = 60000, log = () => {} } = options;
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return resolve('');
    // The computer's own Node runs it (not VS Code's), so the project's ai.config.ts loads as in the terminal
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(node, [project.cli, 'cases', 'next', '--stdin', '--json', '--line', String(line + 1)], { cwd: project.dir, windowsHide: true, env });
    let out = '';
    let err = '';
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => { child.kill(); finish(resolve, ''); };
    const timer = setTimeout(() => { child.kill(); finish(reject, new Error(`testwhisper did not answer within ${timeoutMs / 1000}s`)); }, timeoutMs);
    if (signal) signal.addEventListener('abort', onAbort);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => finish(reject, e.code === 'ENOENT' ? new Error('Node.js was not found. Install it, or open VS Code from a terminal where "node" works.') : e));
    child.on('close', (code) => {
      if (done) return;
      if (code !== 0) return finish(reject, new Error((err || out).replace(/\u001b\[[0-9;]*m/g, '').trim().split('\n').pop() || `testwhisper stopped with code ${code}`));
      const json = out.trim().split('\n').reverse().find((l) => l.startsWith('{'));
      try {
        finish(resolve, json ? String(JSON.parse(json).text || '') : '');
      } catch {
        log('testwhisper answer was not JSON: ' + out.slice(0, 200));
        finish(resolve, '');
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(text);
  });
}

module.exports = { findProject, isCaseFile, shouldSuggest, lineToInsert, suggestNext, newEnough };
