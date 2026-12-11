// GhostCoder for QA — ghost-text completion that knows your test project.
// Plain JavaScript, no dependencies, no build step.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const providers = require('./lib/providers');
const ctxEngine = require('./lib/context');
const tc = require('./lib/tc');
const { guardTestCode, fixShape, tidyTest } = require('./lib/guard');
const { findTodos } = require('./lib/match');
const { resolveLocators, capturePageObject, knownStartUrl, needsStartUrl, fixStartUrl, readBaseUrl, stopAll, firstGoto } = require('./lib/resolve');
const pom = require('./lib/pom');
const planner = require('./lib/plan');
const imports = require('./lib/imports');
const exporters = require('./lib/exporters');
const apiGen = require('./lib/api');
const authGen = require('./lib/auth');
const frameworks = require('./lib/frameworks');
const sidepanel = require('./lib/sidepanel');
const tcin = require('./lib/tcinput');
const { readSheets } = require('./lib/xlsxread');
const runner = require('./lib/runner');
const { createExcelData, needsExcelSetup } = require('./lib/excel-command');
const tw = require('./lib/testwhisper');

let statusItem;
let currentRequest = null;
let extContext;
let logChannel;
let lastResult = 'no suggestion yet';
function log(msg) {
  if (!logChannel) return;
  const t = new Date().toTimeString().slice(0, 8);
  logChannel.appendLine(`[${t}] ${msg}`);
}
const cache = new Map();
const CACHE_MAX = 50;

// ---------- settings / helpers ----------

const cfg = () => vscode.workspace.getConfiguration('ghostcoder');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function providerOpts() {
  const c = cfg();
  return {
    provider: c.get('provider'),
    ollamaUrl: c.get('ollamaUrl'),
    model: c.get('model'),
    apiBaseUrl: c.get('apiBaseUrl'),
    apiModel: c.get('apiModel'),
    apiKey: (await extContext.secrets.get('ghostcoder.apiKey')) || '',
    temperature: c.get('temperature'),
    maxTokens: c.get('maxTokens'),
    gpuMode: c.get('ollamaDevice'),
    numCtx: c.get('ollamaContext'),
    keepAlive: c.get('ollamaKeepAlive'),
    onFallback: (e) => {
      extContext.globalState.update('ghostcoder.gpuCrashed', true);
      log('⚠ Ollama model crashed on GPU (' + e.message.slice(0, 120) + '). Switched to CPU — GhostCoder will start on CPU from now on (set "Ollama Device" to "gpu" to try the GPU again).');
      vscode.window.showWarningMessage(
        'GhostCoder: Ollama crashed while using your graphics card, so GhostCoder switched to CPU mode (a bit slower, but stable) and will remember this on this computer.',
        'Always use CPU'
      ).then((a) => { if (a) cfg().update('ollamaDevice', 'cpu', vscode.ConfigurationTarget.Global); });
    },
  };
}

let panel = null;
let busyCount = 0;
let waitingForUser = 0; // notifications / pickers open → not "working"
let poEls = null;
let afterResolve = null;
let stopRequested = false;
function setStatus(state) {
  if (!statusItem) return;
  statusItem.command = 'ghostcoder.toggle';
  const c = cfg();
  const who = c.get('provider') === 'openai' ? c.get('apiModel') : c.get('model');
  if (!c.get('enabled')) {
    statusItem.text = '$(circle-slash) Ghost';
    statusItem.tooltip = 'GhostCoder is OFF. Click to turn on.';
  } else if (busyCount - waitingForUser > 0 || (state === 'loading' && waitingForUser === 0)) {
    statusItem.text = '$(sync~spin) Ghost  $(debug-stop) Stop';
    statusItem.tooltip = 'GhostCoder is working — click to STOP (Ctrl+Alt+S)';
    statusItem.command = 'ghostcoder.stop';
    return;
  } else if (state === 'error') {
    statusItem.text = '$(warning) Ghost';
    statusItem.tooltip = 'GhostCoder could not reach the model. Run "GhostCoder: Check Model Connection".';
  } else {
    statusItem.text = '$(sparkle) Ghost';
    statusItem.tooltip = `GhostCoder is ON (${who}). Last: ${lastResult}. Click to turn off.`;
  }
}

function wsFolder(doc) {
  return vscode.workspace.getWorkspaceFolder(doc.uri) || vscode.workspace.workspaceFolders?.[0];
}

function readRulesFile(doc) {
  if (!cfg().get('useRulesFile')) return '';
  const f = wsFolder(doc);
  if (!f) return '';
  try { return fs.readFileSync(path.join(f.uri.fsPath, '.ghostcoder-rules.md'), 'utf8').trim(); } catch { return ''; }
}

// ---------- page object index ----------

let poIndex = { at: 0, classes: [] };
const PO_GLOB = '**/{pages,page,page-objects,pageobjects,pom}/**/*.{ts,js}';
const PO_GLOB2 = '**/*{.page,Page}.{ts,js}';
const EXCLUDE = '**/{node_modules,dist,build,coverage,playwright-report,test-results}/**';

async function pageObjects() {
  if (Date.now() - poIndex.at < 30000) return poIndex.classes;
  const root = vscode.workspace.workspaceFolders?.[0];
  if (!root) return [];
  const files = [
    ...(await vscode.workspace.findFiles(PO_GLOB, EXCLUDE, 200)),
    ...(await vscode.workspace.findFiles(PO_GLOB2, EXCLUDE, 200)),
  ];
  const seen = new Set();
  const classes = [];
  for (const u of files) {
    if (seen.has(u.fsPath)) continue;
    seen.add(u.fsPath);
    try {
      const rel = path.relative(root.uri.fsPath, u.fsPath).replace(/\\/g, '/');
      classes.push(...ctxEngine.parsePageObject(fs.readFileSync(u.fsPath, 'utf8'), rel));
    } catch { /* unreadable */ }
  }
  poIndex = { at: Date.now(), classes };
  return classes;
}

// ---------- completion ----------

function postProcess(text, doc, position, suffix, role) {
  if (!text) return '';
  text = text.replace(/<\|[^|>]+\|>/g, '').replace(/<(PRE|SUF|MID|EOT)>/g, '');
  const lineSuffix = doc.lineAt(position.line).text.slice(position.character);
  if (lineSuffix.trim().length > 0) text = text.split('\n')[0];

  let lines = text.split('\n');
  // JSON & similar can't hold comments: drop any the model wrote.
  if (ctxEngine.COMMENTLESS.has(role)) lines = lines.filter((l) => !/^\s*(\/\/|#)/.test(l));

  const nextLines = suffix.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 3);
  if (nextLines.length) {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() && lines[i].trim() === nextLines[0]) { lines = lines.slice(0, i); break; }
    }
  }
  const maxLines = cfg().get('maxLines');
  if (lines.length > maxLines) lines = lines.slice(0, maxLines);
  while (lines.length > 1 && lines[lines.length - 1].trim() === '') lines.pop();
  text = lines.join('\n').replace(/\s+$/, '');
  return text.trim() ? text : '';
}

// Core generation used by both the ghost text and the "Write this test" command.
// Returns { text, cached } — text is '' when the model had nothing useful.
async function generate(doc, position, { manual, token, label, writeTest, onProgress }) {
  const c = cfg();
  const offset = doc.offsetAt(position);
  const full = doc.getText();
  // Writing one whole test needs little context: the file's imports + the lines just above. Less to read = faster on CPU.
  const ctxChars = writeTest ? Math.min(c.get('contextChars'), 1500) : c.get('contextChars');
  const prefixRaw = full.slice(Math.max(0, offset - ctxChars), offset);
  const suffix = full.slice(offset, offset + c.get('suffixChars'));
  const cacheKey = doc.languageId + '|' + prefixRaw.slice(-500) + '|' + suffix.slice(0, 200) + '|' + knownStartUrl(extContext, doc);
  if (cache.has(cacheKey)) return { text: cache.get(cacheKey), cached: true };

  // "Write this test" wins: cancel any grey-text request still running in the background.
  if (writeTest && currentRequest) { log('  cancelling a background suggestion to write the test now'); currentRequest.abort(); }
  // One request at a time: parallel requests make Ollama use more memory (a common cause of GPU crashes).
  while (currentRequest) {
    await currentRequest.promise.catch(() => {});
    if (token && token.isCancellationRequested) return { text: '', cancelled: true };
    if (cache.has(cacheKey)) return { text: cache.get(cacheKey), cached: true };
  }

  const role = ctxEngine.fileRole(doc.fileName, doc.languageId);
  let poSummary = '';
  if (['test', 'fixtures', 'page-object'].includes(role)) poSummary = ctxEngine.summary(await pageObjects());
  const task = tcTask(doc, position);
  const dataDriven = /\breadExcel\b/.test(full) || /excel|data[- ]?driven|xlsx|each row/i.test(task);
  const rootDir = wsFolder(doc) && wsFolder(doc).uri.fsPath;
  const baseUrl = role === 'test' ? readBaseUrl(rootDir) : '';
  const startUrl = role === 'test' && !baseUrl ? knownStartUrl(extContext, doc) : '';
  const header = ctxEngine.header({ fileName: doc.fileName, languageId: doc.languageId, role, rulesFile: readRulesFile(doc), poSummary, task, dataDriven, startUrl });
  const opts = await providerOpts();
  // Tests: stop the model as soon as the first test is complete (small models otherwise keep writing more tests).
  let stoppedEarly = false;
  const oneTest = role === 'test' && c.get('stopAfterFirstTest') !== false && !!(task || writeTest);
  if (oneTest) {
    opts.stopWhen = providers.firstBlockComplete;
    opts.onStream = (r) => { stoppedEarly = r.stoppedEarly; };
    opts.numCtx = Math.min(opts.numCtx || 4096, 3072);
  }
  if (writeTest) {
    opts.maxTokens = Math.max(opts.maxTokens || 600, 1000); // long flows (login + cart …) need room; early stop ends it anyway
    if (onProgress) opts.onChunk = (acc) => onProgress(acc);
  }
  const req = providers.complete(opts, header + prefixRaw, suffix);
  let timedOut = false;
  let timer = null;
  let cancelSub = null;
  if (writeTest) {
    const limit = (c.get('writeTestTimeoutSec') || 180) * 1000;
    timer = setTimeout(() => { timedOut = true; req.abort(); }, limit);
    if (token && typeof token.onCancellationRequested === 'function') cancelSub = token.onCancellationRequested(() => req.abort());
  }
  currentRequest = req;
  setStatus('loading');
  const t0 = Date.now();
  log(`→ request  file=${path.basename(doc.fileName)} role=${role} ${label || (manual ? '(manual)' : '')} model=${opts.provider === 'openai' ? opts.apiModel : opts.model}${task ? ' task="' + task + '"' : ''}`);
  try {
    let raw = await req.promise;
    if (oneTest) {
      // Backstop (e.g. an API without streaming): keep only the first complete test.
      const end = providers.firstBlockComplete(raw + '\n');
      if (typeof end === 'number' && end < raw.length) { raw = raw.slice(0, end); stoppedEarly = true; }
    }
    let cleaned = ctxEngine.stripHeaderEcho(raw, header);
    if (role === 'test' || role === 'page-object') cleaned = guardTestCode(cleaned, { todoLocators: c.get('todoForGuessedLocators'), dropImports: true, tidy: c.get('tidyTests') && role === 'test', task, known: full + '\n' + JSON.stringify(ctxEngine.poElements(await pageObjects()).map((e) => e.locator.code)) });
    // No baseURL in playwright.config → a relative goto can't run. Use the start URL we know.
    if (role === 'test' && startUrl && !/\.goto\(/.test(prefixRaw)) {
      cleaned = cleaned.replace(/(\.goto\(\s*)(['"`])(\/[^'"`]*)\2/, (m, a, q, p) => `${a}${q}${p === '/' ? startUrl : new URL(p, startUrl).toString()}${q}`);
    }
    let text = postProcess(cleaned, doc, position, suffix, role);
    text = withImport(text, doc, position, full, role);
    cache.set(cacheKey, text);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    const n = text ? text.split('\n').length : 0;
    lastResult = `${n} line(s) in ${((Date.now() - t0) / 1000).toFixed(1)}s`;
    log(`← response ${lastResult} (model sent ${raw.split('\n').length} line(s)${stoppedEarly ? ', stopped as soon as the test was complete' : ''})`);
    if (c.get('logResponses')) log('  ' + (text || raw || '(empty)').split('\n').slice(0, 60).join('\n  '));
    setStatus('idle');
    return { text, cacheKey, offset, version: doc.version };
  } catch (err) {
    setStatus(String(err.message).includes('aborted') ? 'idle' : 'error');
    if (timedOut) {
      log(`✖ stopped after ${c.get('writeTestTimeoutSec') || 180}s — the model was still writing`);
      return { text: '', error: new Error(`the model was still writing after ${c.get('writeTestTimeoutSec') || 180} seconds. Try splitting the TC into smaller tests, or a faster model.`) };
    }
    if (!String(err.message).includes('aborted')) log('✖ error: ' + err.message);
    return { text: '', error: String(err.message).includes('aborted') ? null : err, cancelled: String(err.message).includes('aborted') };
  } finally {
    if (timer) clearTimeout(timer);
    if (cancelSub) cancelSub.dispose();
    if (currentRequest === req) currentRequest = null;
  }
}

// ---------- plain-English test cases in testwhisper projects (.md / .txt) ----------

const twCache = new Map(); // folder of a file → { project, at }
let twWarned = false;

function twProject(file) {
  const dir = path.dirname(file);
  const hit = twCache.get(dir);
  // Looked up again every 30s, so installing or updating testwhisper is noticed without a restart
  if (hit && Date.now() - hit.at < 30000) return hit.project;
  const project = tw.findProject(file);
  twCache.set(dir, { project, at: Date.now() });
  return project;
}

// undefined = not a test case file (the normal code suggestions handle it); null or [] = no suggestion here.
async function testCaseSuggestion(doc, position, manual, token) {
  const c = cfg();
  if (c.get('testCaseFiles') === false || doc.isUntitled || !/\.(md|txt)$/i.test(doc.fileName)) return undefined;
  const project = twProject(doc.fileName);
  if (!tw.isCaseFile(project, doc.fileName)) return undefined;
  if (!c.get('enabled') && !manual) return null;
  if (!project.supported) {
    if (!twWarned) {
      twWarned = true;
      log(`testwhisper ${project.version} is too old for test case suggestions (needs 0.3.0 or newer).`);
      vscode.window.showInformationMessage(`GhostCoder: update testwhisper to get suggestions while you write test cases (you have ${project.version}, it needs 0.3.0). Run: npm i -D testwhisper@latest`);
    }
    return null;
  }
  const lines = doc.getText().split(/\r?\n/);
  // Right under a title with no steps: the whole test case. Otherwise: the line being typed, or the next one.
  const wholeCase = tw.needsSteps(lines, position.line, position.character);
  if (!wholeCase && !tw.shouldSuggest(lines, position.line, position.character)) return null;
  const typed = lines[position.line].slice(0, position.character);
  // The answer depends on the test case above the cursor and what is typed on this line
  let start = position.line - 1;
  while (start > 0 && !/^\s*#{1,6}\s/.test(lines[start])) start--;
  const key = (wholeCase ? 'tw-steps|' : 'tw|') + doc.fileName + '|' + lines.slice(start, position.line).join('\n') + '|' + typed.trim();

  let suggestion = cache.get(key);
  if (suggestion === undefined && wholeCase) {
    // The whole test case at once, instantly with no AI: the page, its fields with test data, its button, the result
    try {
      const steps = await tw.writeSteps(project, doc.getText(), position.line, { quick: true, log });
      if (steps.length) {
        suggestion = steps.join('\n');
        cache.set(key, suggestion);
        log(`← quick case (${steps.length} lines)`);
      }
    } catch (err) {
      log('✖ testwhisper (quick case): ' + err.message);
    }
  }
  if (suggestion === undefined && !wholeCase) {
    // Instant first, with no AI: real button, field and page names. Only if there is none, the AI is asked.
    try {
      const quick = await tw.suggestNext(project, doc.getText(), position.line, { quick: true, timeoutMs: 5000, log });
      if (quick && tw.lineToInsert(typed, quick)) {
        suggestion = quick;
        cache.set(key, suggestion);
        log(`← quick ${JSON.stringify(quick)}`);
      }
    } catch (err) {
      log('✖ testwhisper (quick): ' + err.message);
    }
  }
  if (suggestion === undefined) {
    if (!manual) {
      await sleep(c.get('debounceMs'));
      if (token.isCancellationRequested) return null;
    }
    if (currentRequest) currentRequest.abort();
    const controller = new AbortController();
    const sub = token.onCancellationRequested(() => controller.abort());
    const req = { abort: () => controller.abort(), promise: Promise.resolve('') };
    currentRequest = req;
    const t0 = Date.now();
    setStatus('loading');
    log(`→ test case ${wholeCase ? 'steps under the title' : 'line'} ${position.line + 1} of ${path.basename(doc.fileName)} (testwhisper ${project.version})`);
    try {
      req.promise = wholeCase
        ? tw.writeSteps(project, doc.getText(), position.line, { signal: controller.signal, log }).then((steps) => steps.join('\n'))
        : tw.suggestNext(project, doc.getText(), position.line, { signal: controller.signal, log });
      suggestion = await req.promise;
      if (controller.signal.aborted) return null;
      cache.set(key, suggestion);
      if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
      lastResult = `test case ${wholeCase ? 'steps' : 'line'} in ${((Date.now() - t0) / 1000).toFixed(1)}s`;
      log(`← ${suggestion ? JSON.stringify(suggestion) : 'no suggestion'} (${lastResult})`);
      setStatus('idle');
    } catch (err) {
      log('✖ testwhisper: ' + err.message);
      setStatus('error');
      return null;
    } finally {
      sub.dispose();
      if (currentRequest === req) currentRequest = null;
    }
  }
  if (wholeCase) {
    if (!suggestion) return null;
    return [new vscode.InlineCompletionItem(suggestion, new vscode.Range(position.line, 0, position.line, position.character))];
  }
  const insert = tw.lineToInsert(typed, suggestion);
  if (!insert) return null;
  const indent = typed.length - typed.trimStart().length;
  return [new vscode.InlineCompletionItem(insert, new vscode.Range(position.line, indent, position.line, position.character))];
}


// Buttons above each test case in a testwhisper test case file: ✨ Write steps, ➕ Negative & boundary cases, ▶ Run.
const caseLens = {
  // Read when VS Code asks, because lensEmitter is set up further down
  get onDidChangeCodeLenses() {
    return lensEmitter.event;
  },
  provideCodeLenses(doc) {
    if (!cfg().get('codeLens') || cfg().get('testCaseFiles') === false) return [];
    const project = twProject(doc.fileName);
    if (!tw.isCaseFile(project, doc.fileName) || !project.supported) return [];
    const lines = doc.getText().split(/\r?\n/);
    const lenses = [];
    let first = true;
    for (let i = 0; i < lines.length; i++) {
      const heading = lines[i].match(/^\s*#{1,6}\s+(.*\S)\s*$/);
      if (!heading) continue;
      const at = new vscode.Range(i, 0, i, 0);
      const title = heading[1].trim();
      if (tw.needsSteps(lines, i + 1, 0) || (i + 1 >= lines.length)) {
        lenses.push(new vscode.CodeLens(at, { title: '⚡ Write steps', tooltip: 'Writes the steps instantly with the real names of your pages (no AI). Edit what does not fit.', command: 'ghostcoder.twWriteSteps', arguments: [doc.uri, i, true] }));
        lenses.push(new vscode.CodeLens(at, { title: '✨ Write with AI', tooltip: 'The AI writes the steps from the title. Slower: up to a few minutes when the AI runs on the CPU.', command: 'ghostcoder.twWriteSteps', arguments: [doc.uri, i, false] }));
      } else {
        lenses.push(new vscode.CodeLens(at, { title: '▶ Run', tooltip: 'Run only this test case', command: 'ghostcoder.twRunCase', arguments: [doc.uri, title] }));
      }
      if (first && project.secure) {
        lenses.push(new vscode.CodeLens(at, { title: '🔒 Security cases', tooltip: 'Writes security test cases for this file (OWASP Top 10): wrong password 10 times, script text in fields, another user\'s ID… into tests/security/, for your review', command: 'ghostcoder.twSecurityCases', arguments: [doc.uri] }));
      }
      if (first) {
        lenses.push(new vscode.CodeLens(at, { title: '➕ Negative & boundary cases', tooltip: 'Adds the test cases that are missing in this file (wrong input, empty fields, limits), marked for your review', command: 'ghostcoder.twCompleteCases', arguments: [doc.uri] }));
        first = false;
      }
    }
    return lenses;
  },
};

function twTerminal(project) {
  const existing = vscode.window.terminals.find((t) => t.name === 'testwhisper' && t.exitStatus === undefined);
  const term = existing || vscode.window.createTerminal({ name: 'testwhisper', cwd: project.dir });
  term.show(true);
  return term;
}

async function twWriteSteps(uri, titleLine, quick = false) {
  const doc = await vscode.workspace.openTextDocument(uri);
  const project = twProject(doc.fileName);
  if (!project) return vscode.window.showWarningMessage('GhostCoder: no testwhisper project found for this file. Run npm install in the project.');
  const title = quick ? 'GhostCoder: writing the steps…' : 'GhostCoder: the AI is writing the steps…';
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (progress, token) => {
    const controller = new AbortController();
    token.onCancellationRequested(() => controller.abort());
    const t0 = Date.now();
    // A small model on the CPU can take minutes: show that it is still working
    const timer = quick ? null : setInterval(() => {
      const s = Math.round((Date.now() - t0) / 1000);
      progress.report({ message: `${s}s${s > 30 ? ' — the AI is slow on this computer. Cancel and use ⚡ Write steps for instant steps.' : ''}` });
    }, 1000);
    try {
      let steps;
      try {
        steps = await tw.writeSteps(project, doc.getText(), titleLine + 1, { quick, signal: controller.signal, log });
      } catch (err) {
        if (quick || controller.signal.aborted) throw err;
        // The AI did not answer: the instant steps instead, so the tester still gets something to edit
        log('✖ AI steps: ' + err.message + ' — using the instant steps');
        steps = await tw.writeSteps(project, doc.getText(), titleLine + 1, { quick: true, log });
        vscode.window.showWarningMessage(`GhostCoder: the AI did not answer (${err.message}). Wrote the instant steps instead: edit what does not fit.`);
      }
      if (controller.signal.aborted) return;
      if (!steps.length) return vscode.window.showInformationMessage('GhostCoder: no steps were written. Try a clearer title, or a bigger model in ai.config.');
      const edit = new vscode.WorkspaceEdit();
      const lines = doc.getText().split(/\r?\n/);
      const below = lines[titleLine + 1];
      if (below === undefined) edit.insert(uri, new vscode.Position(titleLine, lines[titleLine].length), '\n' + steps.join('\n'));
      // The empty line under the title becomes the steps
      else if (!below.trim()) edit.replace(uri, new vscode.Range(titleLine + 1, 0, titleLine + 1, below.length), steps.join('\n'));
      else edit.insert(uri, new vscode.Position(titleLine + 1, 0), steps.join('\n') + '\n');
      await vscode.workspace.applyEdit(edit);
      log(`✨ ${steps.length} steps written under line ${titleLine + 1} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    } catch (err) {
      vscode.window.showErrorMessage('GhostCoder: ' + err.message);
    } finally {
      if (timer) clearInterval(timer);
    }
  });
}

async function twCompleteCases(uri) {
  const doc = await vscode.workspace.openTextDocument(uri);
  const project = twProject(doc.fileName);
  if (!project) return;
  if (doc.isDirty) await doc.save();
  // In the terminal, so the QA sees what is added; the file reloads by itself
  twTerminal(project).sendText(`npx testwhisper cases complete "${doc.fileName}"`);
}

// ---------- security (testwhisper 0.4.0 or newer) ----------

function needSecure(project) {
  if (!project) {
    vscode.window.showWarningMessage('GhostCoder: no testwhisper project found (needs ai.config and node_modules/testwhisper). Create one: npm init testwhisper@latest');
    return false;
  }
  if (!project.secure) {
    vscode.window.showInformationMessage(`GhostCoder: security checks need testwhisper 0.4.0 or newer (you have ${project.version}). Run: npm i -D testwhisper@latest`);
    return false;
  }
  return true;
}

// The project of the open file, or of the first workspace folder that has one
function activeProject() {
  const file = vscode.window.activeTextEditor?.document.fileName;
  const fromFile = file && !file.startsWith('Untitled') ? twProject(file) : null;
  if (fromFile) return fromFile;
  for (const folder of vscode.workspace.workspaceFolders || []) {
    const project = tw.projectInFolder(folder.uri.fsPath);
    if (project) return project;
  }
  return null;
}

async function twSecurityCases(uri) {
  const target = uri || vscode.window.activeTextEditor?.document.uri;
  if (!target) return vscode.window.showWarningMessage('GhostCoder: open a test case file (tests/cases/*.md) first.');
  const doc = await vscode.workspace.openTextDocument(target);
  const project = twProject(doc.fileName);
  if (!needSecure(project)) return;
  if (doc.isDirty) await doc.save();
  // In the terminal, so the QA sees what was written and how many cases per OWASP category
  twTerminal(project).sendText(tw.secureCommand('cases', doc.fileName));
  const name = path.basename(doc.fileName).replace(/\.[^.]+$/, '');
  const out = path.join(project.dir, 'tests', 'security', `${name}.security.md`);
  const choice = await vscode.window.showInformationMessage(`GhostCoder: writing security test cases to tests/security/${name}.security.md. Review them before you trust them.`, 'Open the file');
  if (choice) vscode.window.showTextDocument(vscode.Uri.file(out));
}

async function twSecurityCheck() {
  const project = activeProject();
  if (!needSecure(project)) return;
  twTerminal(project).sendText(tw.secureCommand('check'));
  const report = vscode.Uri.file(path.join(project.dir, 'security-report', 'index.html'));
  const choice = await vscode.window.showInformationMessage('GhostCoder: checking the security of the test site in ai.config (read-only: nothing is typed or sent). The report opens when you click below, after the terminal says "Report".', 'Open the report');
  if (choice) vscode.env.openExternal(report);
}

async function twRunCase(uri, title) {
  const doc = await vscode.workspace.openTextDocument(uri);
  const project = twProject(doc.fileName);
  if (!project) return;
  if (doc.isDirty) await doc.save();
  twTerminal(project).sendText(tw.runCommand(project, title));
}

const provider = {
  async provideInlineCompletionItems(doc, position, context, token) {
    const c = cfg();
    const manual = context.triggerKind === vscode.InlineCompletionTriggerKind.Invoke;
    // Test case files are checked first: Markdown is off for code suggestions, but on for test cases
    const caseItems = await testCaseSuggestion(doc, position, manual, token);
    if (caseItems !== undefined) return caseItems || undefined;
    if (!c.get('enabled') && !manual) return;
    if (c.get('disabledLanguages').includes(doc.languageId)) return;
    const offset = doc.offsetAt(position);
    const prefixRaw = doc.getText().slice(Math.max(0, offset - c.get('contextChars')), offset);
    if (!manual && prefixRaw.trim().length < 3 && !['test-data', 'env', 'pw-config', 'ci'].includes(ctxEngine.fileRole(doc.fileName, doc.languageId))) return;

    if (!manual) {
      // quick cache check first, then debounce
      const suffix = doc.getText().slice(offset, offset + c.get('suffixChars'));
      const key = doc.languageId + '|' + prefixRaw.slice(-500) + '|' + suffix.slice(0, 200) + '|' + knownStartUrl(extContext, doc);
      if (!cache.has(key)) {
        await sleep(c.get('debounceMs'));
        if (token.isCancellationRequested) return;
      }
    }
    const r = await generate(doc, position, { manual, token });
    if (!r.text) return;
    if (token.isCancellationRequested) {
      // The answer came after VS Code gave up waiting (you clicked or typed). Show it again if you're still in the same spot.
      const ed = vscode.window.activeTextEditor;
      if (ed && ed.document === doc && doc.version === r.version && doc.offsetAt(ed.selection.active) === r.offset) {
        log(`  answer arrived late (${r.text.split('\n').length} line(s)) — showing it now`);
        setTimeout(() => vscode.commands.executeCommand('editor.action.inlineSuggest.trigger'), 50);
      } else {
        log(`  finished after you moved on (${r.text.split('\n').length} line(s)) — saved. Put the cursor back and press Alt+\\, or use "✨ Write this test".`);
        vscode.window.setStatusBarMessage('✨ GhostCoder: suggestion ready — put the cursor back and press Alt+\\', 8000);
      }
      return;
    }
    return [makeItem(r.text, position, doc)];
  },
};

// ---------- "Write this test" (no ghost text — inserts directly) ----------

const TC_LINE = /^\s*\/\/\s*((?:TC|[A-Z][A-Z0-9]+)[-_ ]?\d*)\s*[:\-–]\s*(.+?)\s*$/;

function hasTestBelow(doc, line) {
  for (let l = line + 1; l < Math.min(doc.lineCount, line + 4); l++) {
    const t = doc.lineAt(l).text;
    if (!t.trim()) continue;
    return /^\s*(test|it)(\.\w+)?\s*\(|^\s*\/\*\*/.test(t);
  }
  return false;
}

function casesIn(doc) {
  const lines = [];
  for (let i = 0; i < doc.lineCount; i++) lines.push(doc.lineAt(i).text);
  return tcin.findCases(lines, tc.MARK);
}

function looseCase(doc, cur) {
  const isC = (l) => l >= 0 && l < doc.lineCount && /^\s*\/\/(?!.*(?:GhostCoder|TODO))\s*\S/.test(doc.lineAt(l).text);
  if (!isC(cur)) return null;
  let a = cur, b = cur;
  while (isC(a - 1)) a--;
  while (isC(b + 1)) b++;
  const rows = [];
  for (let l = a; l <= b; l++) rows.push(doc.lineAt(l).text);
  const p = tcin.parseFreeText(rows.join('\n'));
  if (!p || !p.title || p.title.length < 3) return null;
  return { startLine: a, endLine: b, id: p.id, title: p.title, details: p.details, block: false };
}

async function writeTest(uri, line) {
  const editor = vscode.window.activeTextEditor;
  let doc = editor && editor.document;
  if (uri) doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString()) || doc;
  if (!doc) return;
  const cases = casesIn(doc);
  const cur = line !== undefined ? line : editor.selection.active.line;
  let tcase = cases.find((c) => cur >= c.startLine && cur <= c.endLine + 1) ||
    [...cases].reverse().find((c) => c.startLine <= cur && cur - c.endLine <= 3);
  if (!tcase) {
    // Ctrl+Alt+G on any plain comment ("// login with a locked user") → treat that comment as the test case.
    const loose = looseCase(doc, cur);
    if (loose) tcase = loose;
  }
  if (!tcase) {
    return vscode.window.showInformationMessage('GhostCoder: put the cursor on a test case comment, e.g.  // TC-104: login fails with wrong password  (or // create test case for login), or select any test-case text and run "Write Test from Selection".');
  }
  line = tcase.startLine;
  const title = doc.lineAt(line).text.trim();
  // 1. Understand the test case first (plan), then write the code from the plan.
  if (cfg().get('planFirst') !== false) {
    const done = await writeTestFromPlan(doc, tcase);
    if (done) return;
    log('  plan step did not work — writing the test directly instead');
  }
  line = tcase.endLine;
  // Generate on a fresh empty line under the comment (models then start new code instead of continuing the comment).
  if (line + 1 >= doc.lineCount || doc.lineAt(line + 1).text.trim() !== '') {
    const e0 = new vscode.WorkspaceEdit();
    e0.insert(doc.uri, doc.lineAt(line).range.end, '\n');
    await vscode.workspace.applyEdit(e0);
  }
  const position = new vscode.Position(line + 1, 0);
  const r = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `GhostCoder: writing ${title.replace(/^\/\/\s*/, '')}…`, cancellable: true },
    (p, token) => {
      const t0 = Date.now();
      p.report({ message: 'reading the file…' });
      return generate(doc, position, {
        manual: true, token, label: '(write test)', writeTest: true,
        onProgress: (acc) => p.report({ message: `${acc.split('\n').length} line(s) written · ${Math.round((Date.now() - t0) / 1000)}s` }),
      });
    }
  );
  if (!r.text) {
    if (r.error) vscode.window.showErrorMessage('GhostCoder: ' + r.error.message.slice(0, 200));
    else if (!r.cancelled) vscode.window.showWarningMessage('GhostCoder: the model returned nothing. Try again, or use a bigger model.');
    return;
  }
  if (doc.lineAt(line).text.trim() !== title) return vscode.window.showWarningMessage('GhostCoder: the comment line changed while writing — try again.');
  const text = r.text.replace(/^\n+/, '') + '\n';
  const edit = new vscode.WorkspaceEdit();
  edit.insert(doc.uri, position, text);
  await vscode.workspace.applyEdit(edit);
  await afterAccept(doc);
  const ed = await vscode.window.showTextDocument(doc, { preview: false });
  const last = Math.min(doc.lineCount - 1, line + text.split('\n').length + 20);
  ed.revealRange(new vscode.Range(line, 0, last, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  log(`  inserted ${text.split('\n').length - 1} line(s) below "${title}"`);
}

// ---------- plan-first test writing ----------

function knownTargets(doc) {
  const t = extContext.workspaceState.get('ghostcoder.targets') || {};
  return t;
}

// Plan for a test case: clearly written steps → no model; otherwise the model (JSON) + GhostCoder's checks.
async function planFor(doc, tcase, { progressTitle, quietNotes } = {}) {
  const root = wsFolder(doc) && wsFolder(doc).uri.fsPath;
  const base = readBaseUrl(root);
  const startUrl = base ? '' : knownStartUrl(extContext, doc);
  const su = startUrl || (base ? '/' : '');
  const text = tcin.caseText(tcase);

  const direct = tcase.details.length ? planner.planFromDetails(tcase.title, tcase.details, { startUrl: su }) : null;
  if (direct) {
    const plan = planner.normalize({ steps: direct.steps }, text, { startUrl: su, title: tcase.title });
    if (plan) { plan.notes.unshift('read the written steps directly (no model needed)'); return { plan }; }
  }
  const targets = knownTargets(doc);
  const prompt = planner.planPrompt(text, { startUrl: su, knownTargets: Object.keys(targets) });
  const opts = { ...(await providerOpts()), json: true };
  if (cfg().get('planModel')) {
    if (opts.provider === 'openai') opts.apiModel = cfg().get('planModel'); else opts.model = cfg().get('planModel');
  }
  log(`→ plan     ${tcase.id || ''} "${tcase.title}" model=${opts.provider === 'openai' ? opts.apiModel : opts.model}`);
  if (currentRequest) currentRequest.abort();
  const t0 = Date.now();
  const res = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: progressTitle || `GhostCoder: understanding ${tcase.id || 'the test case'}…`, cancellable: true },
    async (p, token) => {
      p.report({ message: 'turning the test case into steps' });
      const req = providers.complete(opts, prompt, '');
      currentRequest = req;
      setStatus('loading');
      const tick = setInterval(() => p.report({ message: `turning the test case into steps · ${Math.round((Date.now() - t0) / 1000)}s` }), 1000);
      const limit = setTimeout(() => req.abort(), (cfg().get('writeTestTimeoutSec') || 180) * 1000);
      const sub = token && typeof token.onCancellationRequested === 'function' ? token.onCancellationRequested(() => req.abort()) : null;
      try { return { raw: await req.promise }; } catch (e) { return { error: e }; } finally {
        clearInterval(tick); clearTimeout(limit); if (sub) sub.dispose();
        if (currentRequest === req) currentRequest = null;
        setStatus('idle');
      }
    }
  );
  if (res.error) return { error: res.error, stopped: /aborted/.test(res.error.message) };
  const plan = planner.normalize(res.raw, text, { startUrl: su, title: tcase.title });
  if (!plan || plan.steps.length < 2) { log('  the model\'s plan could not be read: ' + String(res.raw).slice(0, 200)); return {}; }
  log(`← plan in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  return { plan };
}

// Returns true when the test was written (false → caller falls back to direct generation).
async function writeTestFromPlan(doc, tcase) {
  const before = doc.lineAt(tcase.startLine).text;
  const r = await planFor(doc, tcase);
  if (r.stopped) { log('  plan stopped'); return true; }
  if (r.error) { log('✖ plan error: ' + r.error.message); return false; }
  if (!r.plan) return false;
  const plan = r.plan;
  log(`  ${plan.steps.length} steps${plan.notes.length ? ' · checked: ' + plan.notes.join('; ') : ''}`);
  plan.steps.forEach((st, i) => log(`    ${i + 1}. ${planner.sentence(st)}`));
  if (doc.lineAt(tcase.startLine).text !== before) { vscode.window.showWarningMessage('GhostCoder: the test case changed while thinking — try again.'); return true; }
  const id = tcase.id || tcin.nextId(doc.getText());
  const code = planner.toCode(plan, { known: knownTargets(doc) });
  const block = planner.planBlock(plan, { id, mark: tc.MARK });
  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, new vscode.Range(tcase.startLine, 0, tcase.endLine, doc.lineAt(tcase.endLine).text.length), block + '\n' + code);
  await vscode.workspace.applyEdit(edit);
  await afterAccept(doc);
  const ed = vscode.window.activeTextEditor;
  if (ed && ed.document === doc && typeof ed.revealRange === 'function') ed.revealRange(new vscode.Range(tcase.startLine, 0, Math.min(doc.lineCount - 1, tcase.startLine + 40), 0));
  const todos = (code.match(/TODO:/g) || []).length;
  const a = await vscode.window.showInformationMessage(
    `GhostCoder: understood ${id} as ${plan.steps.length} steps and wrote the test.` +
      (plan.notes.length ? ` (${plan.notes.join('; ')}.)` : '') +
      ' The steps are kept above the test — edit them and click "↻ Rebuild from steps" if anything is off.',
    ...(todos ? ['🔍 Resolve locators now'] : [])
  );
  if (a) await vscode.commands.executeCommand('ghostcoder.resolveLocators');
  return true;
}

// Select any test-case text (a manual TC from Excel/Jira, a few lines of steps) → a test.
async function writeTestFromSelection() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.selection.isEmpty) return vscode.window.showInformationMessage('GhostCoder: select the test-case text first (title on the first line, steps below).');
  const doc = editor.document;
  const sel = editor.selection;
  const parsed = tcin.parseFreeText(doc.getText(sel));
  if (!parsed || !parsed.title) return;
  const role = ctxEngine.fileRole(doc.fileName, doc.languageId);
  if (role === 'test') {
    // turn the selection into a comment test case in place, then write it
    const lines = [`// ${parsed.id || tcin.nextId(doc.getText())}: ${parsed.title}`, ...parsed.details.map((d) => `// ${d}`)];
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(sel.start.line, 0, sel.end.line, doc.lineAt(sel.end.line).text.length), lines.join('\n'));
    await vscode.workspace.applyEdit(edit);
    return writeTest(doc.uri, sel.start.line);
  }
  // not a test file: create one
  const root = wsFolder(doc) ? wsFolder(doc).uri.fsPath : path.dirname(doc.fileName);
  const testsDir = ['tests', 'e2e', 'test'].map((d) => path.join(root, d)).find((d) => fs.existsSync(d)) || path.join(root, 'tests');
  const slug = parsed.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'new-test';
  let file = path.join(testsDir, slug + '.spec.ts');
  let n = 2;
  while (fs.existsSync(file)) file = path.join(testsDir, `${slug}-${n++}.spec.ts`);
  fs.mkdirSync(testsDir, { recursive: true });
  const body = [`import { test, expect } from '@playwright/test';`, '', `// ${parsed.id || 'TC-001'}: ${parsed.title}`, ...parsed.details.map((d) => `// ${d}`), ''].join('\n');
  fs.writeFileSync(file, body, 'utf8');
  const nd = await vscode.workspace.openTextDocument(file);
  await vscode.window.showTextDocument(nd, { preview: false });
  return writeTest(nd.uri, 2);
}

// A sheet of manual test cases (Excel / CSV) → one spec file with one test per row.
async function importTestCases(fileArg) {
  let file = fileArg && fileArg.fsPath;
  if (!file) {
    const pick = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { 'Test cases': ['xlsx', 'csv'] }, title: 'GhostCoder: choose a manual test-case sheet (Excel or CSV)' });
    if (!pick || !pick.length) return;
    file = pick[0].fsPath;
  }
  let sheets;
  try {
    sheets = /\.csv$/i.test(file) ? [{ name: path.basename(file, '.csv'), rows: tcin.parseCsv(fs.readFileSync(file, 'utf8')) }] : readSheets(fs.readFileSync(file));
  } catch (e) { return vscode.window.showErrorMessage('GhostCoder: could not read that file — ' + e.message); }
  const all = [];
  for (const sh of sheets) for (const c of tcin.casesFromSheet(sh.rows)) all.push({ ...c, sheet: sh.name });
  if (!all.length) return vscode.window.showWarningMessage('GhostCoder: no test cases found. The first row must be headers like "TC ID, Title, Steps, Expected Result".');
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || path.dirname(file);
  const testsDir = ['tests', 'e2e', 'test'].map((d) => path.join(root, d)).find((d) => fs.existsSync(d)) || path.join(root, 'tests');
  const slug = path.basename(file).replace(/\.(xlsx|csv)$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'imported';
  let out = path.join(testsDir, slug + '.spec.ts');
  let n = 2;
  while (fs.existsSync(out)) out = path.join(testsDir, `${slug}-${n++}.spec.ts`);
  fs.mkdirSync(testsDir, { recursive: true });
  // write the cases as comments first, then let "Write this test" turn each one into code
  const parts = [`import { test, expect } from '@playwright/test';`, ''];
  all.forEach((c, i) => { parts.push(`// ${c.id || 'TC-' + String(i + 1).padStart(3, '0')}: ${c.title}`, ...c.details.map((d) => `// ${d}`), ''); });
  fs.writeFileSync(out, parts.join('\n'), 'utf8');
  const doc = await vscode.workspace.openTextDocument(out);
  await vscode.window.showTextDocument(doc, { preview: false });
  log(`Import: ${all.length} test case(s) from ${path.basename(file)} → ${path.relative(root, out)}`);
  const a = await vscode.window.showInformationMessage(`GhostCoder: imported ${all.length} test case(s) into ${path.basename(out)}. Write all of them now? (You can stop any time.)`, 'Write all now', 'Later');
  if (a !== 'Write all now') return;
  let done = 0;
  for (;;) {
    if (busyCount === 0 && stopRequested) break;
    const next = casesIn(doc)[0];
    if (!next) break;
    stopRequested = false;
    await writeTestFromPlanQuiet(doc, next);
    if (stopRequested) break;
    done++;
    vscode.window.setStatusBarMessage(`GhostCoder: written ${done}/${all.length}`, 3000);
  }
  log(`Import: wrote ${done} test(s)`);
  vscode.window.showInformationMessage(`GhostCoder: wrote ${done} of ${all.length} test(s). Click "🔍 Resolve" at the top to fill in the locators.`);
}

// Like writeTestFromPlan but without the per-test pop-up (used for bulk import).
async function writeTestFromPlanQuiet(doc, tcase) {
  const r = await planFor(doc, tcase, { progressTitle: `GhostCoder: writing ${tcase.id || ''} ${tcase.title}`.slice(0, 80) });
  if (r.stopped) { stopRequested = true; return false; }
  let plan = r.plan;
  if (!plan) plan = planner.normalize({ steps: [{ action: 'open', value: '/' }, { action: 'expectVisible', target: 'TODO: page loaded' }] }, tcase.title, { title: tcase.title });
  const id = tcase.id || tcin.nextId(doc.getText());
  const code = planner.toCode(plan, { known: knownTargets(doc) });
  const block = planner.planBlock(plan, { id, mark: tc.MARK });
  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, new vscode.Range(tcase.startLine, 0, tcase.endLine, doc.lineAt(tcase.endLine).text.length), block + '\n' + code);
  await vscode.workspace.applyEdit(edit);
  await afterAccept(doc);
  return true;
}

// The edited plain-English steps above a test → regenerate its code (resolved locators are kept).
// keep locators already in the test: step name → target → locator used inside that step
function knownInTest(doc, t) {
  const known = { ...knownTargets(doc) };
  for (const sm of t.body.matchAll(/test\.step\(\s*(['"`])(.*?)\1\s*,\s*async\s*\(\s*\)\s*=>\s*\{([\s\S]*?)\}\s*\)/g)) {
    const st = planner.parseSentence(sm[2]);
    const loc = (sm[3].match(/page\.((?:getBy\w+|locator)\((?!\s*['"`]TODO:)(?:[^()]|\([^()]*\))*\)(?:\.(?:filter|first|last|nth)\((?:[^()]|\([^()]*\))*\))*)/) || [])[1];
    if (st && st.target && loc) known[st.target] = loc;
  }
  return known;
}

// 🧪 More scenarios: negative / boundary siblings written below the test.
async function expandScenarios(uri, testLine) {
  const editor = vscode.window.activeTextEditor;
  let doc = editor && editor.document;
  if (uri) doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString()) || doc;
  if (!doc) return;
  const crlf = /\r\n/.test(doc.getText());
  const text = doc.getText().replace(/\r\n/g, '\n');
  const tests = tc.parseTests(text);
  const lineOf = (i) => text.slice(0, i).split('\n').length - 1;
  let t = tests.find((x) => lineOf(x.lineStart) === testLine);
  if (!t && editor) { const cur = editor.selection.active.line; t = [...tests].reverse().find((x) => lineOf(x.lineStart) <= cur) || tests[0]; }
  if (!t || !t.existing) return vscode.window.showInformationMessage('GhostCoder: write the test with GhostCoder first (it needs the plain-English steps above the test).');
  const plan = planner.planFromBlock(t.existing.raw, t.title);
  const titles = new Set(tests.map((x) => x.title));
  const vs = planner.variants(plan).filter((v) => !titles.has(v.title));
  if (!vs.length) return vscode.window.showInformationMessage('GhostCoder: no new scenarios — the test has no input fields, or the scenarios are already in the file.');
  const pick = await vscode.window.showQuickPick(vs.map((v) => ({ label: v.title, description: v.type, picked: true, v })), { canPickMany: true, placeHolder: 'Scenarios to add below the test' });
  if (!pick || !pick.length) return;
  const known = knownInTest(doc, t);
  let end = text.indexOf(')', t.bodyEnd) + 1;
  if (text[end] === ';') end++;
  let all = text;
  let add = '';
  for (const p of pick) {
    const id = tcin.nextId(all + add);
    const block = planner.planBlock(p.v, { id, mark: tc.MARK }).split('\n').map((l) => (l ? t.indent + l : l)).join('\n');
    add += '\n\n' + block + '\n' + planner.toCode(p.v, { known, indent: t.indent });
  }
  let out = text.slice(0, end) + add + text.slice(end);
  if (crlf) out = out.replace(/\n/g, '\r\n');
  await applyMinimal(doc, out);
  await afterAccept(doc);
  log(`  added ${pick.length} scenario(s) below "${t.title}"`);
  const a = await vscode.window.showInformationMessage(`GhostCoder: added ${pick.length} scenario test(s) below "${t.title}". Edit their steps and click ↻ Rebuild if the site behaves differently.`, ...(/TODO:/.test(add) ? ['🔍 Resolve locators now'] : []));
  if (a) await vscode.commands.executeCommand('ghostcoder.resolveLocators');
}

async function rebuildFromSteps(uri, testLine) {
  const editor = vscode.window.activeTextEditor;
  let doc = editor && editor.document;
  if (uri) doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString()) || doc;
  if (!doc) return;
  const crlf = /\r\n/.test(doc.getText());
  const text = doc.getText().replace(/\r\n/g, '\n');
  const tests = tc.parseTests(text);
  const lineOf = (i) => text.slice(0, i).split('\n').length - 1;
  let t = tests.find((x) => lineOf(x.lineStart) === testLine);
  if (!t && editor) { const cur = editor.selection.active.line; t = [...tests].reverse().find((x) => lineOf(x.lineStart) <= cur) || tests[0]; }
  if (!t || !t.existing) return vscode.window.showInformationMessage('GhostCoder: no plain-English steps above this test to rebuild from.');
  const plan = planner.planFromBlock(t.existing.raw, t.title);
  if (plan.steps.length < 1) return vscode.window.showWarningMessage('GhostCoder: could not read any steps in the block above the test.');
  const known = knownInTest(doc, t);
  const code = planner.toCode(plan, { known, indent: t.indent });
  // replace from the test(...) line to the end of the call ");"
  let end = text.indexOf(')', t.bodyEnd) + 1;
  if (text[end] === ';') end++;
  let out = text.slice(0, t.lineStart) + code + text.slice(end);
  if (crlf) out = out.replace(/\n/g, '\r\n');
  await applyMinimal(doc, out);
  await afterAccept(doc);
  const msg = `GhostCoder: rebuilt "${t.title}" from ${plan.steps.length} steps.` + (plan.failed.length ? ` Not understood (left out): ${plan.failed.join(' | ')}` : '');
  log('  ' + msg.replace(/^GhostCoder: /, ''));
  if (plan.failed.length) vscode.window.showWarningMessage(msg + ' — write those lines like "Click the login button" or "Verify the cart badge shows "2"".');
  else vscode.window.showInformationMessage(msg);
}

// Repairs tests that are already in the file (written by an older version or by another tool).
 function needsShapeFix(text) {
  return text.split(/\r?\n/).some((l) => /^\s*\/\/\s*(File: .+\((test|code|utils)\)|Shape: |Existing page objects:|Every test must assert)/.test(l)) ||
    /^[ \t]*(?:test\.)?describe\([^\n]*async\s*\(\s*\{[^}]*\bpage\b/m.test(text) ||
    /^[ \t]*test\.step\(/m.test(text) ||
    /\S[ \t]*\/\/\s*(?:TC|[A-Z][A-Z0-9]+)[-_ ]?\d+\s*[:\-–]/.test(text);
}

async function fixTestStructure(doc) {
  doc = doc || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document);
  if (!doc) return;
  const before = doc.getText();
  const imports = (before.match(/^(?:import[^\n]*|const\s*\{[^}]*\}\s*=\s*require\([^\n]*)\n/gm) || []).join('');
  let fixed = tidyTest(fixShape(ctxEngine.stripHeaderEcho(before.replace(/\r\n/g, '\n')), ''));
  if (/\r\n/.test(before)) fixed = fixed.replace(/\n/g, '\r\n');
  if (!fixed.endsWith('\n')) fixed += '\n';
  if (fixed === before) return vscode.window.showInformationMessage('GhostCoder: test structure already looks fine.');
  await applyMinimal(doc, fixed);
  if (imports && !doc.getText().includes(imports.split('\n')[0])) log('  note: import lines changed during repair — check the top of the file');
  await afterAccept(doc);
  vscode.window.showInformationMessage('GhostCoder: repaired the test (describe → test, await test.step, removed repeated TC comments and empty steps). Undo with Ctrl+Z if needed.');
}

async function afterAccept(doc) {
  await sleep(50);
  if (cfg().get('autoImport')) { await ensurePlaywrightImport(doc); await ensureExtraImports(doc); }
  await tidyTopComment(doc);
  if (cfg().get('autoTestCases')) await addTestCases(doc, { quiet: true });
  lensEmitter.fire();
}

// If the cursor is on / right after a "// TC-104: title" comment, tell the model exactly what to write.
function tcTask(doc, position) {
  if (ctxEngine.fileRole(doc.fileName, doc.languageId) !== 'test') return '';
  const from = Math.max(0, position.line - 8);
  const lines = [];
  for (let l = from; l <= position.line; l++) lines.push(doc.lineAt(l).text);
  if (lines[lines.length - 1].slice(position.character).trim()) return '';
  const cases = tcin.findCases(lines, tc.MARK);
  const c = cases[cases.length - 1];
  if (!c || from + c.endLine < position.line - 1) return '';
  return `${c.id || 'TC'}: ${c.title}`;
}

// Show the Playwright import inside the grey text when the file has none yet and only comments are above the cursor.
function withImport(text, doc, position, full, role) {
  if (!text || role !== 'test' || !cfg().get('autoImport')) return text;
  if (/['"]@playwright\/test['"]/.test(full) || !/\b(test|expect)\s*[.(]/.test(text)) return text;
  const above = full.slice(0, doc.offsetAt(position));
  const onlyComments = above.split('\n').every((l) => !l.trim() || /^\s*(\/\/|\/\*|\*)/.test(l));
  if (!onlyComments) return text; // import will be added at the top after you accept
  const uses = ['test', 'expect'].filter((w) => new RegExp('\\b' + w + '\\s*[.(]').test(text));
  const line = moduleStyle(doc) === 'cjs'
    ? `const { ${uses.join(', ')} } = require('@playwright/test');`
    : `import { ${uses.join(', ')} } from '@playwright/test';`;
  const midLine = doc.lineAt(position.line).text.slice(0, position.character).trim().length > 0;
  return (midLine ? '\n' : '') + line + '\n\n' + text.replace(/^\n+/, '');
}

function moduleStyle(doc) {
  const text = doc.getText();
  if (/\.(tsx?|mjs)$/.test(doc.fileName) || /^\s*import\s/m.test(text)) return 'esm';
  if (/\brequire\(/.test(text) || /\.cjs$/.test(doc.fileName)) return 'cjs';
  const root = wsFolder(doc);
  try { if (root && JSON.parse(fs.readFileSync(path.join(root.uri.fsPath, 'package.json'), 'utf8')).type === 'module') return 'esm'; } catch { /* none */ }
  return 'cjs';
}

// Add "import { test, expect } from '@playwright/test'" when a test file uses them without importing.
async function ensurePlaywrightImport(doc) {
  const text = doc.getText();
  if (/['"]@playwright\/test['"]/.test(text)) return false;
  if (!/\b(test|expect)\s*[.(]/.test(text)) return false;
  const uses = ['test', 'expect'].filter((w) => new RegExp('\\b' + w + '\\s*[.(]').test(text));
  const line = moduleStyle(doc) === 'cjs'
    ? `const { ${uses.join(', ')} } = require('@playwright/test');\n`
    : `import { ${uses.join(', ')} } from '@playwright/test';\n`;
  let at = 0;
  const first = text.match(/^(#!.*\n|(['"])use strict\2;?\s*\n)/);
  if (first) at = first[0].length;
  const edit = new vscode.WorkspaceEdit();
  edit.insert(doc.uri, doc.positionAt(at), line + (text.slice(at).startsWith('\n') ? '' : '\n'));
  await vscode.workspace.applyEdit(edit);
  log('  added Playwright import line');
  return true;
}

// AxeBuilder etc. used by plan steps → add their import under the Playwright one.
async function ensureExtraImports(doc) {
  const text = doc.getText();
  const lines = imports.missing(text, moduleStyle(doc));
  if (!lines.length) return;
  const m = text.match(/^.*['"]@playwright\/test['"].*$/m);
  const at = m ? m.index + m[0].length + 1 : 0;
  const edit = new vscode.WorkspaceEdit();
  edit.insert(doc.uri, doc.positionAt(Math.min(at, text.length)), lines.join('\n') + '\n');
  await vscode.workspace.applyEdit(edit);
  log('  added ' + lines.join(' · '));
  if (/axe-core/.test(lines.join()) && !hasPackage(doc, '@axe-core/playwright')) {
    vscode.window.showInformationMessage('GhostCoder: the accessibility check needs one package — run: npm i -D @axe-core/playwright');
  }
}

function hasPackage(doc, name) {
  const f = wsFolder(doc);
  let dir = f ? f.uri.fsPath : path.dirname(doc.fileName);
  return fs.existsSync(path.join(dir, 'node_modules', ...name.split('/')));
}

// "// TC-104: …" followed by import lines → imports first, then the comment (so it stays attached to its test).
async function tidyTopComment(doc) {
  const text = doc.getText();
  const m = text.match(/^((?:[ \t]*\/\/[^\n]*\n)+)((?:[ \t]*(?:import\s[^\n]*|const\s*\{[^}]*\}\s*=\s*require\([^\n]*)\n)+)\n*/);
  if (!m || !/\/\/\s*(TC|[A-Z][A-Z0-9]+)[-_ ]?\d*\s*[:\-–]/.test(m[1])) return;
  await applyMinimal(doc, m[2] + '\n' + m[1] + text.slice(m[0].length));
}

function makeItem(text, position, doc) {
  const item = new vscode.InlineCompletionItem(text, new vscode.Range(position, position));
  // After a test is accepted in a spec file: add the Playwright import if missing, and the plain-English test case.
  if (ctxEngine.fileRole(doc.fileName, doc.languageId) === 'test' && /\b(test|it)\s*\(|expect\(/.test(text)) {
    item.command = { command: 'ghostcoder._afterAccept', title: '', arguments: [doc.uri] };
  }
  return item;
}

// ---------- plain-English test cases ----------

// Apply a new full text as one minimal edit (keeps cursor/undo sane).
async function applyMinimal(doc, newText) {
  const old = doc.getText();
  if (old === newText) return false;
  let s = 0;
  while (s < old.length && s < newText.length && old[s] === newText[s]) s++;
  let eo = old.length, en = newText.length;
  while (eo > s && en > s && old[eo - 1] === newText[en - 1]) { eo--; en--; }
  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, new vscode.Range(doc.positionAt(s), doc.positionAt(eo)), newText.slice(s, en));
  return vscode.workspace.applyEdit(edit);
}

async function addTestCases(doc, { quiet = false } = {}) {
  doc = doc || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document);
  if (!doc) return;
  const r = tc.upsertBlocks(doc.getText());
  await applyMinimal(doc, r.text);
  if (!quiet) {
    vscode.window.showInformationMessage(
      r.added || r.refreshed
        ? `GhostCoder: ${r.added} test case(s) added, ${r.refreshed} refreshed in plain English.`
        : 'GhostCoder: no test() blocks found in this file.'
    );
  }
}

async function exportTestCases() {
  const root = vscode.workspace.workspaceFolders?.[0];
  const active = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document;
  const scope = await vscode.window.showQuickPick(
    [
      ...(active ? [{ label: 'Current file', description: path.basename(active.fileName), v: 'file' }] : []),
      ...(root ? [{ label: 'All test files in the workspace', description: '*.spec / *.test', v: 'all' }] : []),
    ],
    { title: 'GhostCoder: export plain-English test cases' }
  );
  if (!scope) return;
  let files = [];
  if (scope.v === 'file') files = [active.uri];
  else files = await vscode.workspace.findFiles('**/*.{spec,test}.{ts,js,mjs,cjs,tsx,jsx}', EXCLUDE, 2000);
  const cases = [];
  for (const u of files) {
    const text = scope.v === 'file' ? active.getText() : fs.readFileSync(u.fsPath, 'utf8');
    const rel = root ? path.relative(root.uri.fsPath, u.fsPath).replace(/\\/g, '/') : path.basename(u.fsPath);
    cases.push(...tc.collect(text, rel));
  }
  if (!cases.length) return vscode.window.showWarningMessage('GhostCoder: no tests found to export.');
  const fmt = await vscode.window.showQuickPick([
    { label: 'Excel workbook (.xlsx)', description: 'Test Cases + Steps sheets', v: 'xlsx' },
    { label: 'TestRail CSV', description: 'TestRail → Import Cases → CSV, template "Test Case (Steps)"', v: 'testrail' },
    { label: 'Xray CSV (Jira)', description: 'Xray → Test Case Importer → CSV', v: 'xray' },
    { label: 'CSV + Markdown', description: 'plain CSV and a readable .md', v: 'csv' },
  ], { title: `GhostCoder: export ${cases.length} test case(s) as…` });
  if (!fmt) return;
  const outDir = root ? path.join(root.uri.fsPath, 'test-cases') : path.dirname(active.fileName);
  fs.mkdirSync(outDir, { recursive: true });
  const base = scope.v === 'file' ? path.basename(active.fileName).replace(/\.(spec|test)?\.?[cm]?[jt]sx?$/, '') : 'all-test-cases';
  const written = [];
  const put = (name, data) => { const f = path.join(outDir, name); fs.writeFileSync(f, data, typeof data === 'string' ? 'utf8' : undefined); written.push(f); };
  if (fmt.v === 'xlsx') put(`${base}.xlsx`, exporters.toXlsx(cases));
  else if (fmt.v === 'testrail') put(`${base}.testrail.csv`, exporters.toTestRailCsv(cases));
  else if (fmt.v === 'xray') put(`${base}.xray.csv`, exporters.toXrayCsv(cases));
  else { put(`${base}.csv`, tc.toCsv(cases)); put(`${base}.md`, tc.toMarkdown(cases, `Test cases — ${base}`)); }
  log(`  exported ${cases.length} test case(s): ${written.map((f) => path.basename(f)).join(', ')}`);
  vscode.window.showInformationMessage(
    `GhostCoder: exported ${cases.length} test case(s) to test-cases/${written.map((f) => path.basename(f)).join(' and ')}`,
    'Show in folder', ...(written.some((f) => f.endsWith('.md')) ? ['Open Markdown'] : [])
  ).then(async (a) => {
    if (a === 'Show in folder') vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(written[0]));
    if (a === 'Open Markdown') vscode.window.showTextDocument(await vscode.workspace.openTextDocument(written.find((f) => f.endsWith('.md'))));
  });
  return written;
}

// ---------- other frameworks ----------

const FW = {
  cypress: { label: 'Cypress (JavaScript)', dir: 'cypress', file: (b) => `${b}.cy.js` },
  wdio: { label: 'WebdriverIO (JavaScript, Mocha)', dir: 'webdriverio', file: (b) => `${b}.e2e.js` },
  selenium: { label: 'Selenium (Java, JUnit 5)', dir: 'selenium', file: null },
};

async function exportFramework(uri, fwKey) {
  const editor = vscode.window.activeTextEditor;
  let doc = editor && editor.document;
  if (uri) doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString()) || (uri.fsPath && fs.existsSync(uri.fsPath) ? await vscode.workspace.openTextDocument(uri) : doc);
  if (!doc) return;
  if (!fwKey) {
    const p = await vscode.window.showQuickPick(Object.entries(FW).map(([k, v]) => ({ label: v.label, k })), { title: 'GhostCoder: write these tests for…' });
    if (!p) return;
    fwKey = p.k;
  }
  const text = doc.getText().replace(/\r\n/g, '\n');
  const tests = tc.parseTests(text);
  const plans = [];
  const skipped = [];
  const known = {};
  for (const t of tests) {
    if (!t.existing) { skipped.push(t.title); continue; }
    const plan = planner.planFromBlock(t.existing.raw, t.title);
    if (!plan.steps.length) { skipped.push(t.title); continue; }
    Object.assign(known, knownInTest(doc, t));
    plans.push(plan);
  }
  if (!plans.length) return vscode.window.showWarningMessage('GhostCoder: no tests with plain-English steps in this file. Click "📝 Plain-English test cases" first, then export.');
  const base = path.basename(doc.fileName).replace(/\.(spec|test)?\.?[cm]?[jt]sx?$/, '') || 'tests';
  const root = wsFolder(doc) ? wsFolder(doc).uri.fsPath : path.dirname(doc.fileName);
  const outDir = path.join(root, 'exports', FW[fwKey].dir);
  let file, code;
  if (fwKey === 'selenium') {
    const r = frameworks.toSeleniumJava(plans, { known, title: base });
    file = path.join(outDir, r.className + '.java');
    code = r.code;
  } else {
    code = (fwKey === 'cypress' ? frameworks.toCypress : frameworks.toWdio)(plans, { known, title: base });
    file = path.join(outDir, FW[fwKey].file(base));
  }
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(file, code);
  const todos = (code.match(/TODO:/g) || []).length;
  log(`  ${FW[fwKey].label}: ${plans.length} test(s) → ${path.relative(root, file)}${skipped.length ? ' · skipped (no steps): ' + skipped.join(', ') : ''}`);
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file));
  vscode.window.showInformationMessage(`GhostCoder: wrote ${plans.length} ${FW[fwKey].label} test(s) to ${path.relative(root, file)}.` +
    (todos ? ` ${todos} locator(s) are still TODO — resolve them in the Playwright test first, then export again.` : '') +
    (skipped.length ? ` Skipped ${skipped.length} test(s) without plain-English steps.` : ''));
  return { file, plans: plans.length, skipped, todos };
}

// ---------- login once (auth setup) ----------

async function setupLogin() {
  const root = vscode.workspace.workspaceFolders?.[0];
  if (!root) return vscode.window.showWarningMessage('GhostCoder: open your test project folder first.');
  const dir = root.uri.fsPath;
  const testsDir = ['tests', 'e2e', 'test'].map((d) => path.join(dir, d)).find((d) => fs.existsSync(d)) || path.join(dir, 'tests');
  const ts = fs.existsSync(path.join(dir, 'playwright.config.ts')) || fs.existsSync(path.join(dir, 'tsconfig.json')) ||
    (fs.existsSync(testsDir) && fs.readdirSync(testsDir).some((f) => /\.tsx?$/.test(f)));
  fs.mkdirSync(testsDir, { recursive: true });
  const file = path.join(testsDir, ts ? 'auth.setup.ts' : 'auth.setup.js');
  const base = readBaseUrl(dir);
  let loginUrl = '/';
  if (!base) {
    const known = extContext.workspaceState.get('ghostcoder.lastUrl') || '';
    const u = await vscode.window.showInputBox({ title: 'GhostCoder: login page URL', prompt: 'The page where users log in', value: known || 'https://' });
    if (!u) return;
    loginUrl = u.trim();
  }
  const after = await vscode.window.showInputBox({ title: 'GhostCoder: after login', prompt: 'Part of the URL you land on after logging in (e.g. inventory, dashboard). Leave empty if unsure.', value: '' });
  if (after === undefined) return;
  const changes = [];
  if (fs.existsSync(file)) changes.push(`kept the existing ${path.basename(file)}`);
  else { fs.writeFileSync(file, authGen.setupFile({ loginUrl, known: extContext.workspaceState.get('ghostcoder.targets') || {}, ts, afterLoginUrl: after.trim() })); changes.push(`created ${path.relative(dir, file)}`); }
  const cfgFile = ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs'].map((n) => path.join(dir, n)).find((f) => fs.existsSync(f));
  let manual = false;
  if (cfgFile) {
    const r = authGen.patchConfig(fs.readFileSync(cfgFile, 'utf8'));
    if (r.changed) { fs.writeFileSync(cfgFile, r.text); changes.push(`updated ${path.basename(cfgFile)} (${r.note})`); }
    else if (!/already/.test(r.note)) manual = true;
  } else manual = true;
  const gi = path.join(dir, '.gitignore');
  const g2 = authGen.addLines(fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '', ['playwright/.auth/', '.env']);
  if (g2) { fs.writeFileSync(gi, g2); changes.push('.gitignore keeps the saved session and .env out of git'); }
  const ex = path.join(dir, '.env.example');
  const e2 = authGen.addLines(fs.existsSync(ex) ? fs.readFileSync(ex, 'utf8') : '', ['APP_USERNAME=', 'APP_PASSWORD=']);
  if (e2) { fs.writeFileSync(ex, e2); changes.push('.env.example lists APP_USERNAME / APP_PASSWORD (empty — values are given at run time)'); }
  // login tests themselves must start logged out
  const files = await vscode.workspace.findFiles('**/*.{spec,test}.{ts,js,mjs,cjs}', EXCLUDE, 500);
  let marked = 0;
  for (const u of files) {
    const t = fs.readFileSync(u.fsPath, 'utf8');
    if (!/\blog ?in|sign ?in\b/i.test(t) || !/password/i.test(t)) continue;
    const out = authGen.markLoggedOut(t);
    if (out) { fs.writeFileSync(u.fsPath, out); marked++; }
  }
  if (marked) changes.push(`${marked} login test file(s) start logged out`);
  changes.forEach((c) => log('  ' + c));
  const doc = await vscode.workspace.openTextDocument(file);
  await vscode.window.showTextDocument(doc);
  if (manual) {
    log('  add this to playwright.config:\n' + authGen.SNIPPET);
    logChannel.show(true);
  }
  const todo = /TODO:/.test(doc.getText());
  vscode.window.showInformationMessage(
    `GhostCoder: login-once is set up — ${changes.join('; ')}.` + (manual ? ' Your config has an unusual shape: add the projects lines shown in the GhostCoder log.' : '') +
      ' Run tests with APP_USERNAME and APP_PASSWORD set; nothing is stored.',
    ...(todo ? ['🔍 Resolve locators now'] : [])
  ).then((a) => { if (a) vscode.commands.executeCommand('ghostcoder.resolveLocators'); });
  return { file, changes, manual };
}

// ---------- API tests (curl / OpenAPI) ----------

async function apiTests(uri) {
  const editor = vscode.window.activeTextEditor;
  const root = vscode.workspace.workspaceFolders?.[0];
  let text = '', source = '', fromSelection = false;
  if (uri && uri.fsPath) { text = fs.readFileSync(uri.fsPath, 'utf8'); source = path.basename(uri.fsPath); }
  else if (editor && !editor.selection.isEmpty) { text = editor.document.getText(editor.selection); fromSelection = true; }
  else if (editor && apiGen.parseSpec(editor.document.getText())) { text = editor.document.getText(); source = path.basename(editor.document.fileName); }
  else {
    const how = await vscode.window.showQuickPick([
      { label: 'Paste a curl command', v: 'curl' },
      { label: 'Pick an OpenAPI / Swagger file (.json / .yaml)', v: 'spec' },
    ], { title: 'GhostCoder: API tests from…' });
    if (!how) return;
    if (how.v === 'curl') { text = await vscode.window.showInputBox({ title: 'GhostCoder: paste the curl command', prompt: 'e.g. curl -X POST https://api.example.com/users -H "Content-Type: application/json" -d "{...}"' }) || ''; }
    else {
      const f = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { 'OpenAPI': ['json', 'yaml', 'yml'] } });
      if (!f || !f[0]) return;
      text = fs.readFileSync(f[0].fsPath, 'utf8'); source = path.basename(f[0].fsPath);
    }
  }
  if (!text.trim()) return;
  const spec = apiGen.parseSpec(text);
  const dir = root ? root.uri.fsPath : (editor ? path.dirname(editor.document.fileName) : process.cwd());
  const testsDir = ['tests', 'e2e', 'test'].map((d) => path.join(dir, d)).find((d) => fs.existsSync(d)) || path.join(dir, 'tests');
  if (spec) {
    const all = apiGen.openApiToTests(spec);
    if (!all.tests.length) return vscode.window.showWarningMessage('GhostCoder: no operations found in that spec.');
    let only;
    if (all.tests.length > 1) {
      const picks = await vscode.window.showQuickPick(all.tests.map((t) => ({ label: t.title, picked: true, id: t.id })), { canPickMany: true, title: `GhostCoder: ${all.tests.length} API operations — which ones?` });
      if (!picks || !picks.length) return;
      only = picks.map((p) => p.id);
    }
    const out = apiGen.openApiToTests(spec, { only });
    const name = (spec.info && spec.info.title || source || 'api').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'api';
    const file = path.join(testsDir, 'api', `${name}.api.spec.ts`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, out.file);
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file));
    log(`  wrote ${out.tests.length} API test(s) to ${path.relative(dir, file)} · env: ${out.env.join(', ')}`);
    vscode.window.showInformationMessage(`GhostCoder: wrote ${out.tests.length} API test(s). Set ${out.env.join(', ')} when you run them — no secrets are written into the file.`);
    return file;
  }
  const curls = text.split(/(?=^\s*(?:\/\/\s*|#\s*)?curl\s)/m).map(apiGen.parseCurl).filter(Boolean);
  if (!curls.length) return vscode.window.showWarningMessage('GhostCoder: that is not a curl command or an OpenAPI/Swagger spec.');
  const env = new Set();
  const codes = curls.map((r) => { const t = apiGen.curlToTest(r); t.env.forEach((e) => env.add(e)); return t.code; });
  const envNote = env.size ? `// Set ${[...env].join(', ')} when you run these tests (secrets are never written into code).\n` : '';
  if (fromSelection && ctxEngine.fileRole(editor.document.fileName, editor.document.languageId) === 'test') {
    const sel = editor.selection;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(editor.document.uri, new vscode.Range(sel.start.line, 0, sel.end.line, editor.document.lineAt(sel.end.line).text.length), envNote + codes.join('\n\n'));
    await vscode.workspace.applyEdit(edit);
    await afterAccept(editor.document);
    return editor.document.uri.fsPath;
  }
  let file = path.join(testsDir, 'api', 'api.spec.ts');
  let n = 2;
  while (fs.existsSync(file)) file = path.join(testsDir, 'api', `api-${n++}.spec.ts`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "import { test, expect } from '@playwright/test';\n\n" + envNote + codes.join('\n\n') + '\n');
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file));
  vscode.window.showInformationMessage(`GhostCoder: wrote ${codes.length} API test(s) to ${path.relative(dir, file)}.` + (env.size ? ` Set ${[...env].join(', ')} when you run them.` : ''));
  return file;
}

// ---------- first-run setup wizard ----------

async function ollamaModels() {
  try {
    const url = (cfg().get('ollamaUrl') || 'http://127.0.0.1:11434').replace(/\/$/, '') + '/api/tags';
    const r = await providers.requestJson(url, 'GET', null, { timeoutMs: 4000 }).promise;
    return (r && r.models || []).map((m) => m.name);
  } catch (_) { return null; }
}

async function setupWizard() {
  const c = cfg();
  const steps = [];
  const models = await ollamaModels();
  if (!models) {
    const a = await vscode.window.showWarningMessage('GhostCoder setup: Ollama is not running (or not installed). Start Ollama from the Start menu, then run this setup again.', 'Get Ollama', 'Use an API instead');
    if (a === 'Get Ollama') vscode.env.openExternal(vscode.Uri.parse('https://ollama.com/download'));
    if (a === 'Use an API instead') vscode.commands.executeCommand('workbench.action.openSettings', 'ghostcoder.provider');
    return { ok: false, steps: ['ollama missing'] };
  }
  steps.push(`Ollama is running (${models.length} model(s))`);
  const coder = models.filter((m) => /coder|code|deepseek|starcoder|qwen/i.test(m));
  const best = ['qwen2.5-coder:7b', 'qwen2.5-coder:14b', 'qwen2.5-coder:3b', 'qwen2.5-coder:1.5b'].find((m) => models.includes(m)) || coder[0] || models[0];
  if (!models.length) {
    vscode.window.showWarningMessage('GhostCoder setup: no models yet. In a terminal run:  ollama pull qwen2.5-coder:7b  (or :1.5b on a slow PC), then run setup again.');
    return { ok: false, steps };
  }
  const pick = await vscode.window.showQuickPick(models.map((m) => ({ label: m, description: m === best ? 'recommended' : '', picked: m === best })), { title: 'GhostCoder setup 1/3: model for writing code' });
  if (!pick) return { ok: false, steps };
  await c.update('model', pick.label, vscode.ConfigurationTarget.Global);
  steps.push(`code model: ${pick.label}`);
  const bigger = models.find((m) => /7b|14b|32b/.test(m) && /coder/.test(m));
  if (/1\.5b|0\.5b|3b/.test(pick.label) && bigger) {
    const a = await vscode.window.showQuickPick([{ label: `Yes — use ${bigger} to understand test cases`, v: bigger }, { label: 'No, one model for everything', v: '' }], { title: 'GhostCoder setup 2/3: a smarter model just for understanding test cases? (slower, much better plans)' });
    if (a && a.v) { await c.update('planModel', a.v, vscode.ConfigurationTarget.Global); steps.push(`test-case model: ${a.v}`); }
  }
  const root = vscode.workspace.workspaceFolders?.[0];
  const hasPw = root && fs.existsSync(path.join(root.uri.fsPath, 'node_modules', '@playwright', 'test'));
  if (root && !hasPw) {
    const a = await vscode.window.showQuickPick([{ label: 'Yes — install Playwright in a terminal', v: 'y' }, { label: 'Not now', v: '' }], { title: 'GhostCoder setup 3/3: this folder has no Playwright yet' });
    if (a && a.v) {
      const term = vscode.window.createTerminal('GhostCoder setup');
      term.show();
      term.sendText(fs.existsSync(path.join(root.uri.fsPath, 'package.json')) ? 'npm i -D @playwright/test && npx playwright install chromium' : 'npm init playwright@latest');
      steps.push('installing Playwright in the terminal');
    }
  } else if (hasPw) steps.push('Playwright found');
  const others = vscode.extensions.all.filter((e) => /copilot|tabnine|codeium|supermaven/i.test(e.id) && e.isActive).map((e) => e.packageJSON.displayName || e.id);
  if (others.length) steps.push(`also active: ${others.join(', ')} — run "GhostCoder: Diagnose" if its grey text hides GhostCoder's`);
  await extContext.globalState.update('ghostcoder.setupDone', true);
  log('setup: ' + steps.join(' · '));
  vscode.window.showInformationMessage('GhostCoder is ready: ' + steps.join(' · ') + '. Try it: type  // create test case for login  in a .spec.ts file and press Ctrl+Alt+G.');
  return { ok: true, steps };
}

async function maybeFirstRun() {
  if (extContext.globalState.get('ghostcoder.setupDone')) return;
  await extContext.globalState.update('ghostcoder.setupDone', true);
  const a = await vscode.window.showInformationMessage('Welcome to GhostCoder for QA. Set it up now? (checks Ollama, picks the best model, checks Playwright — 1 minute)', 'Set up', 'Later');
  if (a === 'Set up') return setupWizard();
}

// ---------- CodeLens on test files ----------

const lensEmitter = new vscode.EventEmitter();
const codeLens = {
  onDidChangeCodeLenses: lensEmitter.event,
  provideCodeLenses(doc) {
    if (!cfg().get('codeLens')) return [];
    const role = ctxEngine.fileRole(doc.fileName, doc.languageId);
    const text = doc.getText();
    const lenses = [];
    const top = new vscode.Range(0, 0, 0, 0);
    if (role === 'test') {
      for (const c of casesIn(doc)) {
        if (!hasTestBelow(doc, c.endLine)) {
          lenses.push(new vscode.CodeLens(new vscode.Range(c.startLine, 0, c.startLine, 0), { title: '✨ Write this test (Ctrl+Alt+G)', command: 'ghostcoder.writeTest', arguments: [doc.uri, c.startLine] }));
        }
      }
      const n = findTodos(text).length;
      if (n) lenses.push(new vscode.CodeLens(top, { title: `🔍 Resolve ${n} dummy locator${n > 1 ? 's' : ''}`, command: 'ghostcoder.resolveLocators' }));
      else if (/(?:this\.)?page\.(?:getBy\w+|locator)\([^)]*\)[^;\n]*\.(?:fill|click|check|press|selectOption)\(/.test(text)) lenses.push(new vscode.CodeLens(top, { title: '✔ Check locators in browser', command: 'ghostcoder.resolveLocators' }));
      if (/(?<![\w$.])page\.(?:getBy\w+|locator)\((?!\s*['"`]TODO:)/.test(text)) lenses.push(new vscode.CodeLens(top, { title: '🧱 Convert to Page Object', command: 'ghostcoder.convertToPom' }));
      if (needsStartUrl(doc)) lenses.push(new vscode.CodeLens(top, { title: '🌐 Fix start URL', command: 'ghostcoder.fixStartUrl' }));
      if (needsShapeFix(text)) lenses.push(new vscode.CodeLens(top, { title: '🩹 Fix test structure', command: 'ghostcoder.fixTestStructure' }));
      if (needsExcelSetup(doc)) lenses.push(new vscode.CodeLens(top, { title: '📊 Create Excel data + reader', command: 'ghostcoder.createExcelData' }));
      const runs = lastRun.get(doc.fileName) || new Map();
      const tl = testLines(doc);
      if (tl.length) lenses.push(new vscode.CodeLens(top, { title: `▶ Run all (${tl.length})`, command: 'ghostcoder.runFile', arguments: [doc.uri] }));
      for (const t of tl) {
        const r = runs.get(t.line);
        const at = new vscode.Range(t.line, 0, t.line, 0);
        if (r && r.status === 'passed') lenses.push(new vscode.CodeLens(at, { title: `✅ passed ${(r.durationMs / 1000).toFixed(1)}s · ▶ Run`, command: 'ghostcoder.runTest', arguments: [doc.uri, t.line] }));
        else if (r && r.status === 'failed') {
          lenses.push(new vscode.CodeLens(at, { title: `❌ ${r.error ? r.error.short.slice(0, 60) : 'failed'}`, command: 'ghostcoder.runTest', arguments: [doc.uri, t.line] }));
          lenses.push(new vscode.CodeLens(at, { title: '🩺 Heal', command: 'ghostcoder.healTest', arguments: [doc.uri, t.line] }));
        } else lenses.push(new vscode.CodeLens(at, { title: '▶ Run', command: 'ghostcoder.runTest', arguments: [doc.uri, t.line] }));
      }
      const lfText = text.replace(/\r\n/g, '\n');
      for (const t of tc.parseTests(lfText)) {
        if (t.existing && t.existing.raw.includes(tc.MARK) && /Steps:/.test(t.existing.raw)) {
          const ln = lfText.slice(0, t.lineStart).split('\n').length - 1;
          lenses.push(new vscode.CodeLens(new vscode.Range(ln, 0, ln, 0), { title: '↻ Rebuild from steps', command: 'ghostcoder.rebuildFromSteps', arguments: [doc.uri, ln] }));
          lenses.push(new vscode.CodeLens(new vscode.Range(ln, 0, ln, 0), { title: '🧪 More scenarios', command: 'ghostcoder.expandScenarios', arguments: [doc.uri, ln] }));
        }
      }
      if (tc.parseTests(text).length) {
        lenses.push(new vscode.CodeLens(top, { title: '📝 Plain-English test cases', command: 'ghostcoder.addTestCases' }));
        lenses.push(new vscode.CodeLens(top, { title: '📤 Export test cases', command: 'ghostcoder.exportTestCases' }));
        if (tc.parseTests(text).some((t) => t.existing)) lenses.push(new vscode.CodeLens(top, { title: '🔁 Cypress / Selenium / WDIO', command: 'ghostcoder.exportFramework', arguments: [doc.uri] }));
      }
    } else if (role === 'page-object') {
      const n = findTodos(text).length;
      if (n) lenses.push(new vscode.CodeLens(top, { title: `🔍 Resolve ${n} dummy locator${n > 1 ? 's' : ''}`, command: 'ghostcoder.resolveLocators' }));
    }
    return lenses;
  },
};

// ---------- commands ----------

async function checkModel() {
  const o = await providerOpts();
  const where = o.provider === 'openai' ? o.apiBaseUrl : o.ollamaUrl;
  const model = o.provider === 'openai' ? o.apiModel : o.model;
  try {
    const r = await providers.check(o);
    if (r.hasModel) {
      vscode.window.showInformationMessage(`GhostCoder: connected to ${where} and "${model}" is available. You're ready.`);
      setStatus('idle');
    } else if (o.provider === 'openai') {
      vscode.window.showWarningMessage(`GhostCoder: connected, but model "${model}" was not in the list. Check the "ghostcoder.apiModel" setting.`);
    } else {
      const pick = await vscode.window.showWarningMessage(`GhostCoder: Ollama is running, but "${model}" is not installed. Run: ollama pull ${model}`, 'Copy command');
      if (pick) vscode.env.clipboard.writeText(`ollama pull ${model}`);
    }
  } catch (e) {
    vscode.window.showErrorMessage(
      o.provider === 'openai'
        ? `GhostCoder: cannot reach ${where}. Check the URL and your API key ("GhostCoder: Set API Key"). (${e.message})`
        : `GhostCoder: cannot reach Ollama at ${where}. Start Ollama from the Start menu (or run "ollama serve"). (${e.message})`
    );
    setStatus('error');
  }
}

// ---------- stop ----------

// A question or result message left open by the user must not keep the spinner / Stop button on.
function trackUserWaits(win) {
  for (const k of ['showInformationMessage', 'showWarningMessage', 'showErrorMessage', 'showQuickPick', 'showInputBox']) {
    const orig = win[k];
    if (typeof orig !== 'function' || orig.__ghostWrapped) continue;
    const wrapped = function (...args) {
      if (busyCount === 0) return orig.apply(this, args);
      waitingForUser++;
      setStatus('idle');
      return Promise.resolve(orig.apply(this, args)).finally(() => { waitingForUser = Math.max(0, waitingForUser - 1); setStatus('idle'); });
    };
    wrapped.__ghostWrapped = true;
    try { win[k] = wrapped; } catch (_) { /* read-only API object */ }
  }
}

async function busy(fn) {
  busyCount++;
  setStatus('loading');
  try { return await fn(); } finally { busyCount = Math.max(0, busyCount - 1); setStatus('idle'); }
}

async function stopEverything() {
  stopRequested = true;
  let what = [];
  if (currentRequest) { currentRequest.abort(); currentRequest = null; what.push('code generation'); }
  await stopAll().then(() => what.push('browser capture')).catch(() => {});
  runner.stop();
  busyCount = 0;
  waitingForUser = 0;
  setStatus('idle');
  log('⏹ stopped by you (' + (what.join(', ') || 'nothing was running') + ')');
  vscode.window.setStatusBarMessage('GhostCoder stopped', 3000);
}

// ---------- convert to page object ----------

async function convertToPom(context, poEls, afterResolve) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return;
  const doc = editor.document;
  const root = wsFolder(doc) ? wsFolder(doc).uri.fsPath : path.dirname(doc.fileName);
  const key = 'ghostcoder.locPages:' + doc.uri.toString();
  let text = doc.getText().replace(/\r\n/g, '\n');
  let uses = pom.findUses(text);
  if (!uses.length) {
    return vscode.window.showInformationMessage(/TODO:/.test(text)
      ? 'GhostCoder: resolve the dummy locators first (🔍 Resolve), then convert.'
      : 'GhostCoder: no page locators in this file to move into a page object.');
  }
  // Learn which page each locator lives on (one quiet browser run) so a login → products test becomes two page files.
  let pages = context.workspaceState.get(key) || {};
  const unknown = uses.filter((u) => !pages[u.code]);
  if (unknown.length && cfg().get('pomLearnPages') !== false && /\.(fill|click|check|press|selectOption)\(/.test(text)) {
    log(`Convert: learning which page ${unknown.length} locator(s) belong to…`);
    await busy(() => resolveLocators(context, poEls, afterResolve, log, { quiet: true }));
    text = doc.getText().replace(/\r\n/g, '\n');
    uses = pom.findUses(text);
    pages = context.workspaceState.get(key) || {};
  }
  const g = firstGoto(text);
  const defaultUrl = (g && /^https?:/.test(g.path) ? g.path : '') || knownStartUrl(context, doc) || '';
  const dirs = ['pages', 'page-objects', 'pageobjects', 'tests/pages', 'e2e/pages', 'src/pages'];
  const pagesDir = dirs.map((d) => path.join(root, d)).find((d) => fs.existsSync(d)) || path.join(root, 'pages');
  const result = pom.convert({
    text,
    testFile: doc.fileName,
    pagesDir,
    pageOf: (code) => pages[code] || null,
    defaultUrl,
    readFile: (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } },
    ts: /\.tsx?$/.test(doc.fileName),
    existingPages: (() => {
      const out = [];
      const walk = (d, depth) => {
        let entries = [];
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          const f = path.join(d, e.name);
          if (e.isDirectory() && depth < 3 && !/node_modules|^\./.test(e.name)) walk(f, depth + 1);
          else if (/\.(ts|js)$/.test(e.name)) { try { out.push({ file: f, src: fs.readFileSync(f, 'utf8') }); } catch { /* skip */ } }
        }
      };
      walk(pagesDir, 0);
      return out;
    })(),
  });
  if (result.nothing) return;
  fs.mkdirSync(pagesDir, { recursive: true });
  for (const f of result.files) fs.writeFileSync(f.file, f.content, 'utf8');
  const crlf = /\r\n/.test(doc.getText());
  await applyMinimal(doc, crlf ? result.text.replace(/\n/g, '\r\n') : result.text);
  poIndex.at = 0;
  if (cfg().get('autoTestCases')) await addTestCases(doc, { quiet: true });
  const names = result.files.map((f) => `${f.className} (${path.relative(root, f.file).replace(/\\/g, '/')}${f.created ? '' : ', updated'})`);
  log(`Convert: ${names.join(', ')}${result.skipped ? ` · ${result.skipped} TODO locator(s) left in the test` : ''}`);
  const a = await vscode.window.showInformationMessage(
    `GhostCoder: moved the locators into ${names.join(' and ')}. Rename anything with F2 — VS Code updates the test too.` +
      (result.skipped ? ` ${result.skipped} TODO locator(s) stayed in the test — Resolve them, then convert again.` : ''),
    'Open page file'
  );
  if (a) for (const f of result.files) await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(f.file), { preview: false, viewColumn: vscode.ViewColumn.Beside });
}

// ---------- run & heal ----------

function docFor(uri) {
  if (uri) { const d = vscode.workspace.textDocuments.find((x) => x.uri.toString() === uri.toString()); if (d) return d; }
  return vscode.window.activeTextEditor && vscode.window.activeTextEditor.document;
}

const lastRun = new Map(); // file → Map(line0 → result)

function testLines(doc) {
  const text = doc.getText().replace(/\r\n/g, '\n');
  return tc.parseTests(text).map((t) => ({ line: text.slice(0, t.lineStart).split('\n').length - 1, title: t.title, t }));
}

async function runTests(doc, line0) {
  const root = wsFolder(doc) ? wsFolder(doc).uri.fsPath : path.dirname(doc.fileName);
  if (doc.isDirty && typeof doc.save === 'function') await doc.save();
  else if (fs.existsSync(path.dirname(doc.fileName))) { try { fs.writeFileSync(doc.fileName, doc.getText(), 'utf8'); } catch { /* read-only */ } }
  const rel = path.relative(root, doc.fileName).replace(/\\/g, '/');
  const target = line0 === undefined ? rel : `${rel}:${line0 + 1}`;
  logChannel.show(true);
  log(`▶ run: npx playwright test ${target}`);
  const res = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `GhostCoder: running ${line0 === undefined ? path.basename(doc.fileName) : 'test'}…`, cancellable: true },
    (p, token) => {
      if (token && typeof token.onCancellationRequested === 'function') token.onCancellationRequested(() => runner.stop());
      return runner.run({ root, targets: [target], onLog: (l) => log('  ' + l.slice(0, 300)) });
    }
  );
  if (res.setupProblem || (!res.results.length && !res.ok)) {
    log(res.output.slice(-1500));
    vscode.window.showErrorMessage('GhostCoder: could not run Playwright. ' + (res.setupProblem || 'See View → Output → GhostCoder.'));
    return null;
  }
  const map = lastRun.get(doc.fileName) || new Map();
  for (const r of res.results) {
    if (path.resolve(r.file) !== path.resolve(doc.fileName)) continue;
    map.set(r.line - 1, r);
    log(`  ${r.status === 'passed' ? '✅' : r.status === 'skipped' ? '⏭' : '❌'} ${r.title} (${(r.durationMs / 1000).toFixed(1)}s)${r.error ? ' — ' + r.error.short : ''}`);
  }
  lastRun.set(doc.fileName, map);
  lensEmitter.fire();
  const failed = res.results.filter((r) => r.status === 'failed');
  const passed = res.results.filter((r) => r.status === 'passed');
  if (failed.length) {
    const a = await vscode.window.showWarningMessage(`GhostCoder: ${passed.length} passed, ${failed.length} failed — ${failed[0].error ? failed[0].error.short : ''}`, '🩺 Heal');
    if (a) await healTest(doc, failed[0].line - 1);
  } else vscode.window.setStatusBarMessage(`GhostCoder: ✅ ${passed.length} passed`, 6000);
  return res;
}

async function healTest(doc, line0) {
  if (!doc) return;
  let r = (lastRun.get(doc.fileName) || new Map()).get(line0);
  if (!r) {
    const res = await runTests(doc, line0);
    r = res && (lastRun.get(doc.fileName) || new Map()).get(line0);
    if (!r) return;
  }
  if (r.status === 'passed') return vscode.window.showInformationMessage('GhostCoder: this test passes — nothing to heal.');
  const e = r.error || { kind: 'other', short: 'unknown error' };
  log(`🩺 heal "${r.title}": ${e.kind} — ${e.short}`);
  // the test can move (a TC block is added above it) — find it again by its title
  const lineOfTitle = () => { const t = testLines(doc).find((x) => x.title === r.title); return t ? t.line : line0; };
  if (e.kind === 'todo' || e.kind === 'locator') {
    // replay the steps in the browser: dummies are resolved, broken locators repaired
    await busy(() => resolveLocators(extContext, poEls, afterResolve, log, { quiet: true }));
    const nl = lineOfTitle();
    const again = await runTests(doc, nl);
    const now = again && (lastRun.get(doc.fileName) || new Map()).get(nl);
    if (now && now.status === 'passed') vscode.window.showInformationMessage(`GhostCoder: healed — "${r.title}" passes now.`);
    return;
  }
  if (e.kind === 'navigation') {
    await fixStartUrl(extContext, doc, log);
    return runTests(doc, lineOfTitle());
  }
  if (e.kind === 'assertion') {
    const failLine = e.line ? e.line - 1 : -1;
    const lineText = failLine >= 0 && failLine < doc.lineCount ? doc.lineAt(failLine).text : '';
    const canUpdate = e.received !== undefined && e.expected !== undefined && /to(HaveText|ContainText|HaveValue)\(\s*(['"`])/.test(lineText) && lineText.includes(e.expected);
    const msg = `GhostCoder: the page shows "${e.received ?? '?'}" but the test expects "${e.expected ?? '?'}". That can be a real bug in the app — check it before changing the test.`;
    const a = await vscode.window.showWarningMessage(msg, ...(canUpdate ? ['Update expected value'] : []), 'Show the line');
    if (a === 'Update expected value') {
      const edit = new vscode.WorkspaceEdit();
      const col = lineText.indexOf(e.expected);
      edit.replace(doc.uri, new vscode.Range(failLine, col, failLine, col + e.expected.length), e.received);
      await vscode.workspace.applyEdit(edit);
      log(`  expected value changed to "${e.received}" on line ${failLine + 1}`);
      return runTests(doc, lineOfTitle());
    }
    if (a === 'Show the line' && failLine >= 0) {
      const ed = await vscode.window.showTextDocument(doc);
      if (ed && ed.revealRange) ed.revealRange(new vscode.Range(failLine, 0, failLine, 0));
    }
    return;
  }
  vscode.window.showWarningMessage(`GhostCoder: can't heal this automatically — ${e.short}. Details are in View → Output → GhostCoder.`);
  log(e.message.slice(0, 2000));
}

// ---------- diagnose ----------

const KNOWN_AI = ['github.copilot', 'github.copilot-chat', 'tabnine.tabnine-vscode', 'codeium.codeium', 'continue.continue',
  'visualstudioexptteam.vscodeintellicode', 'amazonwebservices.amazon-q-vscode', 'amazonwebservices.aws-toolkit-vscode',
  'supermaven.supermaven', 'sourcegraph.cody-ai', 'blackboxapp.blackbox', 'rjmacarthy.twinny', 'ex3ndr.llama-coder',
  'google.geminicodeassist', 'qodo.qodo-gen', 'codium.codium', 'tabbyml.vscode-tabby', 'bito.bito', 'askcodi.askcodi-vscode'];

async function diagnose() {
  logChannel.show(true);
  const L = (m) => logChannel.appendLine(m);
  L('');
  L('================ GhostCoder diagnosis ================');
  const me = (vscode.extensions.getExtension('ghostcoder-qa.ghostcoder-for-qa') || vscode.extensions.getExtension('thennarasu.ghostcoder-local'));
  L(`GhostCoder version: ${me ? me.packageJSON.version : '?'}   enabled: ${cfg().get('enabled')}`);
  const ed = vscode.window.activeTextEditor;
  if (ed) {
    const role = ctxEngine.fileRole(ed.document.fileName, ed.document.languageId);
    L(`Active file: ${path.basename(ed.document.fileName)}  language=${ed.document.languageId}  detected type=${role}`);
    if (role !== 'test' && /typescript|javascript/.test(ed.document.languageId)) {
      L('  ⚠ Not detected as a TEST file, so the test rules / TODO locators / auto TC are off for it.');
      L('    Name it *.spec.ts or *.test.ts (or put it in a tests/ or e2e/ folder) and save it.');
    }
    if (ed.document.isUntitled) L('  ⚠ File is not saved yet (Untitled). Save it as e.g. tests/login.spec.ts.');
  }
  if (ed && /\.(md|txt)$/i.test(ed.document.fileName)) {
    const project = tw.findProject(ed.document.fileName);
    if (!project) L('  Test case file? No testwhisper project found above it (needs node_modules/testwhisper and ai.config). Run npm install in the project.');
    else if (!tw.isCaseFile(project, ed.document.fileName)) L('  Not a test case file: suggestions for .md/.txt only come inside tests/cases/ (not README or _ folders).');
    else {
      L(`  Test case file in a testwhisper ${project.version} project${project.supported ? '' : '   ⚠ needs 0.3.0 or newer: npm i -D testwhisper@latest'}. Suggestions come from its AI model (ai.config).`);
      if (cfg().get('testCaseFiles') === false) L('  ⚠ "GhostCoder: Test Case Files" is off in the settings.');
    }
  }
  const inline = vscode.workspace.getConfiguration('editor').get('inlineSuggest.enabled');
  L(`VS Code "Editor › Inline Suggest: Enabled": ${inline}${inline === false ? '   ⚠ must be ON for ghost text' : ''}`);

  const others = vscode.extensions.all.filter((e) => {
    const id = e.id.toLowerCase();
    if (id === 'ghostcoder-qa.ghostcoder-for-qa' || id === 'thennarasu.ghostcoder-local') return false;
    const cats = (e.packageJSON.categories || []).map((c) => String(c).toLowerCase());
    if (['anthropic.claude-code', 'typescriptteam.jsts-chat-features'].includes(id)) return false; // chat tools, no ghost text
    return KNOWN_AI.includes(id) || cats.includes('ai') || (cats.includes('machine learning') && !e.packageJSON.isBuiltin);
  });
  if (others.length) {
    L('Other AI extensions installed (they also show ghost text, and VS Code shows only ONE suggestion at a time):');
    others.forEach((e) => L(`  • ${e.packageJSON.displayName || e.id} (${e.id})${e.isActive ? '  — active' : ''}`));
    L('  Tip: hover over the grey text — a small toolbar shows "1/2" with arrows to switch between suggestions (Alt+] / Alt+[).');
  } else L('Other AI completion extensions: none found.');
  const cop = vscode.workspace.getConfiguration('github.copilot').get('enable');
  if (cop !== undefined) L(`github.copilot.enable: ${JSON.stringify(cop)}`);

  const o = await providerOpts();
  try {
    const r = await providers.check(o);
    L(`Model server: OK (${o.provider === 'openai' ? o.apiBaseUrl : o.ollamaUrl})  model "${o.provider === 'openai' ? o.apiModel : o.model}" installed: ${r.hasModel}`);
    if (!r.hasModel) L(`  ⚠ Run: ollama pull ${o.model}`);
  } catch (e) {
    L(`Model server: NOT reachable — ${e.message}`);
    L('  Start Ollama from the Start menu (llama icon near the clock), then run this again.');
  }

  L('Live test: asking the model to write a test for "// TC-001: login fails with wrong password" …');
  try {
    const header = ctxEngine.header({ fileName: 'login.spec.ts', languageId: 'typescript', role: 'test', rulesFile: '', poSummary: '', task: 'TC-001: login fails with wrong password' });
    const t0 = Date.now();
    const raw0 = await providers.complete(o, header + "import { test, expect } from '@playwright/test';\n\n// TC-001: login fails with wrong password\n", '').promise;
    const raw = guardTestCode(raw0, { todoLocators: cfg().get('todoForGuessedLocators'), dropImports: true, tidy: cfg().get('tidyTests') });
    const lines = raw.trim().split('\n');
    L(`  answered in ${((Date.now() - t0) / 1000).toFixed(1)}s with ${lines.length} line(s):`);
    lines.slice(0, 25).forEach((l) => L('  | ' + l));
    if (lines.length < 4) L('  ⚠ Very short answer. Try a bigger model: ollama pull qwen2.5-coder:7b  and set "GhostCoder: Model" to qwen2.5-coder:7b');
  } catch (e) {
    L('  ✖ ' + e.message);
    if (providers.isRunnerCrash(e)) {
      L('  → Ollama\'s model process crashed. This is an Ollama/GPU problem, not GhostCoder. Trying again on CPU only…');
      try {
        const t1 = Date.now();
        const raw2 = await providers.complete({ ...o, gpuMode: 'cpu' }, "// TC-001: login fails with wrong password\n", '').promise;
        L(`  ✔ CPU mode works (${((Date.now() - t1) / 1000).toFixed(1)}s, ${raw2.trim().split('\n').length} lines). Set "GhostCoder: Ollama Device" = cpu (GhostCoder also switches automatically).`);
      } catch (e2) {
        L('  ✖ CPU mode also failed: ' + e2.message);
        L('  → Update Ollama (ollama.com/download), restart it, and test in a terminal: ollama run ' + o.model + ' "hello"');
        L('    Ollama log: %LOCALAPPDATA%\\Ollama\\server.log (look for "error", "out of memory", "exit status").');
      }
    }
  }
  if (providers.state.cpuFallback) L('Note: running on CPU because Ollama crashed on the GPU on this computer before. (Setting "Ollama Device" = gpu tries the GPU again.)');
  L('======================================================');

  const copilot = others.find((e) => e.id.toLowerCase().startsWith('github.copilot'));
  if (copilot) {
    const a = await vscode.window.showInformationMessage(
      'GitHub Copilot is installed and may be showing its own one-line suggestion instead of GhostCoder\'s. Turn off Copilot\'s inline suggestions for this workspace?',
      'Turn off for this workspace', 'Keep both'
    );
    if (a === 'Turn off for this workspace') {
      await vscode.workspace.getConfiguration('github.copilot').update('enable', { '*': false }, vscode.ConfigurationTarget.Workspace);
      vscode.window.showInformationMessage('Copilot inline suggestions are off in this workspace (setting github.copilot.enable). You can turn them back on in Settings.');
    }
  }
}

// ---------- activate ----------

function activate(context) {
  extContext = context;
  logChannel = vscode.window.createOutputChannel('GhostCoder');
  context.subscriptions.push(logChannel);
  log(`GhostCoder ${context.extension ? context.extension.packageJSON.version : ''} activated`);
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.command = 'ghostcoder.toggle';
  statusItem.show();
  trackUserWaits(vscode.window);
  setStatus('idle');
  if (typeof vscode.window.registerTreeDataProvider === 'function') {
    panel = sidepanel.createProvider(vscode, {
      findFiles: () => vscode.workspace.findFiles('**/*.{spec,test,setup,cy,e2e}.{ts,js,mjs,cjs,tsx,jsx}', EXCLUDE, 2000),
      lastRun,
      root: () => (vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || ''),
    });
    context.subscriptions.push(vscode.window.registerTreeDataProvider('ghostcoderTests', panel));
    const origFire = lensEmitter.fire.bind(lensEmitter);
    let t = null;
    lensEmitter.fire = (...a) => { origFire(...a); clearTimeout(t); t = setTimeout(() => panel.refresh(), 300); };
    context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(() => panel.refresh()));
  }
  setTimeout(() => { maybeFirstRun().catch(() => {}); }, 1500);

  poEls = async () => ctxEngine.poElements(await pageObjects());
  afterResolve = async (doc) => {
    poIndex.at = 0;
    if (cfg().get('autoTestCases')) await addTestCases(doc, { quiet: true });
    lensEmitter.fire();
  };

  context.subscriptions.push(
    statusItem,
    vscode.languages.registerInlineCompletionItemProvider({ pattern: '**' }, provider),
    vscode.languages.registerCodeLensProvider({ pattern: '**/*.{ts,js,mjs,cjs,tsx,jsx}' }, codeLens),
    vscode.languages.registerCodeLensProvider({ pattern: '**/tests/cases/**/*.{md,txt}' }, caseLens),
    vscode.commands.registerCommand('ghostcoder.twWriteSteps', (uri, line, quick) => twWriteSteps(uri, line, quick === true)),
    vscode.commands.registerCommand('ghostcoder.twCompleteCases', (uri) => twCompleteCases(uri)),
    vscode.commands.registerCommand('ghostcoder.twRunCase', (uri, title) => twRunCase(uri, title)),
    vscode.commands.registerCommand('ghostcoder.twSecurityCases', (uri) => twSecurityCases(uri)),
    vscode.commands.registerCommand('ghostcoder.securityCases', () => twSecurityCases()),
    vscode.commands.registerCommand('ghostcoder.securityCheck', twSecurityCheck),

    vscode.commands.registerCommand('ghostcoder.toggle', async () => {
      const now = !cfg().get('enabled');
      await cfg().update('enabled', now, vscode.ConfigurationTarget.Global);
      setStatus('idle');
      vscode.window.setStatusBarMessage(`GhostCoder ${now ? 'ON' : 'OFF'}`, 2000);
    }),
    vscode.commands.registerCommand('ghostcoder.trigger', () => vscode.commands.executeCommand('editor.action.inlineSuggest.trigger')),
    vscode.commands.registerCommand('ghostcoder.checkModel', checkModel),
    vscode.commands.registerCommand('ghostcoder.diagnose', diagnose),
    vscode.commands.registerCommand('ghostcoder.showLog', () => logChannel.show(true)),
    vscode.commands.registerCommand('ghostcoder.resolveLocators', () => { logChannel.show(true); return busy(() => resolveLocators(context, poEls, afterResolve, log)); }),
    vscode.commands.registerCommand('ghostcoder.stop', stopEverything),
    vscode.commands.registerCommand('ghostcoder.convertToPom', () => convertToPom(context, poEls, afterResolve)),
    vscode.commands.registerCommand('ghostcoder.capturePage', () => capturePageObject(context, log).then(() => { poIndex.at = 0; })),
    vscode.commands.registerCommand('ghostcoder.resetBrowserPermission', async () => {
      await context.workspaceState.update('ghostcoder.browserAllowed', false);
      for (const k of context.workspaceState.keys ? context.workspaceState.keys() : []) if (k.startsWith('ghostcoder.url:')) await context.workspaceState.update(k, undefined);
      vscode.window.showInformationMessage('GhostCoder: browser permission and remembered page URLs cleared for this project.');
    }),
    vscode.commands.registerCommand('ghostcoder.addTestCases', () => addTestCases()),
    vscode.commands.registerCommand('ghostcoder.exportTestCases', exportTestCases),
    vscode.commands.registerCommand('ghostcoder.createExcelData', createExcelData),
    vscode.commands.registerCommand('ghostcoder.setApiKey', async () => {
      const key = await vscode.window.showInputBox({ title: 'GhostCoder: API key', prompt: 'Stored in VS Code secret storage, never in settings files.', password: true, ignoreFocusOut: true });
      if (key === undefined) return;
      await context.secrets.store('ghostcoder.apiKey', key.trim());
      vscode.window.showInformationMessage('GhostCoder: API key saved securely.');
    }),
    vscode.commands.registerCommand('ghostcoder._afterAccept', async (uri) => {
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
      if (doc) await afterAccept(doc);
    }),
    vscode.commands.registerCommand('ghostcoder.writeTest', (uri, line) => busy(() => writeTest(uri, line))),
    vscode.commands.registerCommand('ghostcoder.fixTestStructure', () => fixTestStructure()),
    vscode.commands.registerCommand('ghostcoder.rebuildFromSteps', (uri, line) => rebuildFromSteps(uri, line)),
    vscode.commands.registerCommand('ghostcoder.expandScenarios', (uri, line) => expandScenarios(uri, line)),
    vscode.commands.registerCommand('ghostcoder.setupLogin', () => setupLogin()),
    vscode.commands.registerCommand('ghostcoder.apiTests', (uri) => apiTests(uri)),
    vscode.commands.registerCommand('ghostcoder.setup', () => setupWizard()),
    vscode.commands.registerCommand('ghostcoder.exportFramework', (uri, fw) => exportFramework(uri, fw)),
    vscode.commands.registerCommand('ghostcoder.refreshPanel', () => panel && panel.refresh()),
    vscode.commands.registerCommand('ghostcoder.revealTest', async (file, line) => {
      const d = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const ed = await vscode.window.showTextDocument(d);
      if (ed && typeof ed.revealRange === 'function') { ed.selection = new vscode.Selection(line, 0, line, 0); ed.revealRange(new vscode.Range(line, 0, line, 0)); }
    }),
    vscode.commands.registerCommand('ghostcoder.panelRunTest', (el) => el && busy(async () => runTests(await vscode.workspace.openTextDocument(vscode.Uri.file(el.file)), el.line))),
    vscode.commands.registerCommand('ghostcoder.panelHealTest', (el) => el && busy(async () => healTest(await vscode.workspace.openTextDocument(vscode.Uri.file(el.file)), el.line))),
    vscode.commands.registerCommand('ghostcoder.panelRunFile', (el) => el && busy(async () => runTests(await vscode.workspace.openTextDocument(vscode.Uri.file(el.file))))),
    vscode.commands.registerCommand('ghostcoder.runTest', (uri, line) => busy(async () => runTests(docFor(uri), line))),
    vscode.commands.registerCommand('ghostcoder.runFile', (uri) => busy(async () => runTests(docFor(uri)))),
    vscode.commands.registerCommand('ghostcoder.healTest', (uri, line) => busy(async () => healTest(docFor(uri), line))),
    vscode.commands.registerCommand('ghostcoder.writeTestFromSelection', () => busy(() => writeTestFromSelection())),
    vscode.commands.registerCommand('ghostcoder.importTestCases', (uri) => busy(() => importTestCases(uri))),
    vscode.commands.registerCommand('ghostcoder.fixStartUrl', () => fixStartUrl(context, null, log)),

    vscode.workspace.onDidSaveTextDocument((d) => {
      if (ctxEngine.fileRole(d.fileName, d.languageId) === 'page-object') poIndex.at = 0;
    }),
    vscode.workspace.onDidChangeTextDocument(() => lensEmitter.fire()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('ghostcoder.ollamaDevice') && cfg().get('ollamaDevice') === 'gpu') {
        providers.state.cpuFallback = false;
        context.globalState.update('ghostcoder.gpuCrashed', false);
      }
      if (e.affectsConfiguration('ghostcoder')) { cache.clear(); setStatus('idle'); }
    })
  );

  // Start on CPU if the GPU crashed here before (unless the user forces "gpu").
  if (context.globalState.get('ghostcoder.gpuCrashed') && cfg().get('ollamaDevice') !== 'gpu') providers.state.cpuFallback = true;
  // Check the server, then load the model in the background so the first suggestion is fast.
  providerOpts()
    .then(async (o) => {
      await providers.check(o);
      setStatus('idle');
      if (cfg().get('warmUp') && o.provider === 'ollama') {
        const t0 = Date.now();
        log(`warming up ${o.model} on ${o.gpuMode === 'cpu' || providers.state.cpuFallback ? 'CPU' : 'GPU/auto'}…`);
        await providers.warmUp(o).then(() => log(`model ready in ${((Date.now() - t0) / 1000).toFixed(1)}s`)).catch((e) => log('warm-up skipped: ' + e.message.slice(0, 100)));
      }
    })
    .catch(() => setStatus('error'));
}

function deactivate() {
  if (currentRequest) currentRequest.abort();
}

module.exports = { activate, deactivate };

module.exports._test = { busy };
