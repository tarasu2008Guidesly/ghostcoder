// Ghost text for plain-English test cases (.md / .txt) in testwhisper projects.
// GhostCoder does not write these lines itself: it asks the project's own testwhisper
// ("npx testwhisper cases next"), so the suggestions follow the project's format, AI model and notes.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const CONFIG_FILES = ['ai.config.ts', 'ai.config.mts', 'ai.config.js', 'ai.config.mjs', 'ai.config.json'];
const MIN_VERSION = [0, 3, 0];
// "testwhisper secure" (security checks and security test cases) came in 0.4.0
const SECURE_VERSION = [0, 4, 0];

// The testwhisper project a file belongs to: the nearest folder above it with an ai.config file, and testwhisper
// installed there or in a folder above (a project made with "npm init testwhisper -- --add" keeps ai.config in ai-tests/).
function findProject(file) {
  let dir = path.dirname(file);
  for (;;) {
    if (CONFIG_FILES.some((name) => fs.existsSync(path.join(dir, name)))) {
      for (let up = dir; ; ) {
        const pkg = path.join(up, 'node_modules', 'testwhisper', 'package.json');
        if (fs.existsSync(pkg)) {
          let version = '0.0.0';
          try { version = JSON.parse(fs.readFileSync(pkg, 'utf8')).version || version; } catch {}
          return { dir, cli: path.join(up, 'node_modules', 'testwhisper', 'dist', 'cli.js'), version, supported: newEnough(version), secure: newEnough(version, SECURE_VERSION) };
        }
        const next = path.dirname(up);
        if (next === up) return null;
        up = next;
      }
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

// How to run test cases in this project: the npm script the setup made, or Playwright directly
function runCommand(project, title) {
  let scripts = {};
  for (let dir = project.dir; ; ) {
    try {
      scripts = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts || {};
      break;
    } catch {}
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  // -g is a pattern: special characters of the title must not change its meaning
  const grep = title ? ` -g "${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/"/g, '.')}"` : '';
  if (scripts['test:cases']) return `npm run test:cases --${grep}`;
  if (scripts['tw:cases']) return `npm run tw:cases --${grep}`;
  return `npx playwright test --project=ai tests/ai/cases${grep}`;
}

function newEnough(version, min = MIN_VERSION) {
  const parts = String(version).split(/[.-]/).map(Number);
  for (let i = 0; i < 3; i++) {
    if ((parts[i] || 0) !== min[i]) return (parts[i] || 0) > min[i];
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

// Only at the end of a line, and only inside a test case: a title being typed ("# Load the home page"), or a line below one.
function shouldSuggest(lines, line, character) {
  const current = lines[line] || '';
  if (current.slice(character).trim()) return false;
  if (/^\s*<!--/.test(current)) return false;
  // A title: once it has a few letters, its end is suggested
  if (/^\s*#/.test(current)) return /^\s*#{1,6}\s+\S.{2,}$/.test(current);
  for (let l = line - 1; l >= 0; l--) {
    if (/^\s*#{1,6}\s+\S/.test(lines[l])) return true;
    if (/^\s*---\s*$/.test(lines[l])) return false;
  }
  return false;
}

// The empty line right under a title that has no steps yet: the whole test case can be written there at once.
function needsSteps(lines, line, character) {
  if ((lines[line] || '').trim() || character > (lines[line] || '').length) return false;
  let above = line - 1;
  while (above >= 0 && !lines[above].trim()) above--;
  if (above < 0 || !/^\s*#{1,6}\s+\S/.test(lines[above])) return false;
  for (let l = line + 1; l < lines.length; l++) {
    if (/^\s*#{1,6}\s/.test(lines[l])) return true;
    if (lines[l].trim() && !/^\s*<!--/.test(lines[l])) return false;
  }
  return true;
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

// Runs a "testwhisper cases" command with the text on screen (saved or not) on stdin. Resolves with its JSON answer.
function runCases(project, args, text, options = {}) {
  const { signal, node = 'node', timeoutMs = 60000, log = () => {} } = options;
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return resolve(null);
    // The computer's own Node runs it (not VS Code's), so the project's ai.config.ts loads as in the terminal
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(node, [project.cli, 'cases', ...args, '--stdin', '--json'], { cwd: project.dir, windowsHide: true, env });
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
    const onAbort = () => { child.kill(); finish(resolve, null); };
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
        finish(resolve, json ? JSON.parse(json) : null);
      } catch {
        log('testwhisper answer was not JSON: ' + out.slice(0, 200));
        finish(resolve, null);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(text);
  });
}

// The line at the cursor, finished or suggested. quick: only the instant answer with no AI (real names of the app).
async function suggestNext(project, text, line, options = {}) {
  const answer = await runCases(project, ['next', '--line', String(line + 1), ...(options.quick ? ['--quick'] : [])], text, options);
  return answer ? String(answer.text || '') : '';
}

// All the steps of the test case whose title is just above the line. Resolves with the step lines.
// quick: instantly, with no AI (the page, its fields with test data, its button, the result).
async function writeSteps(project, text, line, options = {}) {
  const args = ['steps', '--line', String(line + 1), ...(options.quick ? ['--quick'] : [])];
  const answer = await runCases(project, args, text, { timeoutMs: options.quick ? 5000 : 300000, ...options });
  return answer && Array.isArray(answer.steps) ? answer.steps.map(String) : [];
}

// The testwhisper project of a workspace folder, when no file of it is open: the folder itself, or ai-tests/ (made with --add)
function projectInFolder(folder) {
  for (const dir of [folder, path.join(folder, 'ai-tests')]) {
    const project = findProject(path.join(dir, 'ai.config.js'));
    if (project && path.resolve(project.dir) === path.resolve(dir)) return project;
  }
  return null;
}

// Terminal commands for "testwhisper secure". The file name is quoted; " ` and $ are removed, because inside
// double quotes bash and PowerShell still run `...` and $(...).
function secureCommand(kind, file) {
  if (kind === 'check') return 'npx testwhisper secure check';
  return `npx testwhisper secure cases "${String(file).replace(/["`$]/g, '')}"`;
}

module.exports = { SECURE_VERSION, projectInFolder, secureCommand, findProject, runCommand, isCaseFile, shouldSuggest, needsSteps, lineToInsert, suggestNext, writeSteps, runCases, newEnough };
