// A small stand-in for the VS Code API, good enough to drive GhostCoder's commands in tests.
// Documents really get edited, so tests can check the final file text.

const fs = require('fs');

function createVscode(config = {}) {
  const cfg = {
    enabled: true, provider: 'ollama', ollamaUrl: 'http://127.0.0.1:1', model: 'm', apiBaseUrl: '', apiModel: '',
    maxLines: 60, maxTokens: 600, debounceMs: 5, temperature: 0.2, contextChars: 6000, suffixChars: 2000,
    useRulesFile: false, disabledLanguages: [], autoTestCases: true, autoImport: true, codeLens: true,
    todoForGuessedLocators: true, tidyTests: true, warmUp: false, ollamaDevice: 'cpu', stopAfterFirstTest: true,
    captureHeadless: true, askWhenUnsure: false, autoScanCode: false, autoSavePageObject: false, pomLearnPages: true,
    planFirst: true, writeTestTimeoutSec: 60,
    ...config,
  };

  class Position { constructor(l, c) { this.line = l; this.character = c; } }
  class Range {
    constructor(a, b, c, d) {
      if (typeof a === 'number') { this.start = new Position(a, b); this.end = new Position(c, d); } else { this.start = a; this.end = b; }
    }
  }
  class Doc {
    constructor(fileName, text) {
      this.fileName = fileName; this.languageId = /\.json$/.test(fileName) ? 'json' : 'typescript';
      this.text = text; this.version = 1; this.isUntitled = false;
      this.uri = { toString: () => fileName, fsPath: fileName };
    }
    getText(r) {
      if (!r) return this.text;
      const ls = this.text.split('\n');
      const off = (p) => ls.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character;
      return this.text.slice(off(r.start), off(r.end));
    }
    get lineCount() { return this.text.split('\n').length; }
    offsetAt(p) { const ls = this.text.split('\n'); let o = 0; for (let i = 0; i < p.line; i++) o += ls[i].length + 1; return o + p.character; }
    positionAt(o) { const ls = this.text.split('\n'); let l = 0; while (l < ls.length - 1 && o > ls[l].length) { o -= ls[l].length + 1; l++; } return new Position(l, o); }
    lineAt(l) { const t = this.text.split('\n')[l] || ''; return { text: t, range: new Range(l, 0, l, t.length) }; }
  }
  class WorkspaceEdit {
    constructor() { this.ops = []; }
    insert(u, p, t) { this.ops.push({ u, s: p, e: p, t }); }
    replace(u, r, t) { this.ops.push({ u, s: r.start, e: r.end, t }); }
    delete(u, r) { this.ops.push({ u, s: r.start, e: r.end, t: '' }); }
  }
  const docs = [];
  const registry = {};
  const lenses = { provider: null, all: [] };
  const inline = { provider: null };
  const messages = [];
  const memento = new Map();

  const vscode = {
    Doc, docs, registry, lenses, inline, messages, cfg,
    answers: { modal: 'Always allow for this project', inputBox: null, quickPick: null, buttons: {} },
    workspace: {
      getConfiguration: () => ({ get: (k) => cfg[k], update: async (k, v) => { cfg[k] = v; } }),
      getWorkspaceFolder: () => ({ uri: { fsPath: vscode.root } }),
      get workspaceFolders() { return [{ uri: { fsPath: vscode.root } }]; },
      findFiles: async (glob) => {
        const out = [];
        const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.name === 'node_modules') continue; const f = require('path').join(d, e.name); if (e.isDirectory()) walk(f); else if (/\.(spec|test)\.[cm]?[jt]sx?$/.test(e.name)) out.push({ fsPath: f, toString: () => f }); } };
        try { if (/spec,test/.test(String(glob))) walk(vscode.root); } catch (_) { /* no folder */ }
        return out;
      },
      textDocuments: docs,
      onDidChangeConfiguration: () => ({ dispose() {} }),
      onDidSaveTextDocument: () => ({ dispose() {} }),
      onDidChangeTextDocument: () => ({ dispose() {} }),
      openTextDocument: async (f) => {
        if (f && typeof f === 'object' && f.content !== undefined) { const d = new Doc('/untitled.ts', f.content); docs.push(d); return d; }
        const p = typeof f === 'string' ? f : f.fsPath;
        let d = docs.find((x) => x.fileName === p);
        if (!d) { d = new Doc(p, fs.readFileSync(p, 'utf8')); docs.push(d); }
        return d;
      },
      applyEdit: async (e) => {
        // apply bottom-up so offsets stay valid
        const ops = e.ops.map((op) => ({ ...op, d: docs.find((x) => x.uri.toString() === op.u.toString()) }));
        ops.sort((a, b) => a.d.offsetAt(b.s) - a.d.offsetAt(a.s) || 0);
        ops.sort((a, b) => b.d.offsetAt(b.s) - a.d.offsetAt(a.s));
        for (const op of ops) {
          const s = op.d.offsetAt(op.s), en = op.d.offsetAt(op.e);
          op.d.text = op.d.text.slice(0, s) + op.t + op.d.text.slice(en);
          op.d.version++;
        }
        return true;
      },
    },
    window: {
      activeTextEditor: null,
      createOutputChannel: () => ({ appendLine: (m) => messages.push('LOG ' + m), show() {}, dispose() {} }),
      registerTreeDataProvider: (id, p) => { vscode.trees = vscode.trees || {}; vscode.trees[id] = p; return { dispose() {} }; },
      terminals: [],
      createTerminal: (o) => { const t = { name: o && o.name, cwd: o && o.cwd, exitStatus: undefined, show() {}, sendText(x) { messages.push('TERM ' + x); } }; vscode.window.terminals.push(t); return t; },
      createStatusBarItem: () => (vscode.statusItem = { text: '', show() {}, dispose() {} }),
      showInformationMessage: async (m, ...rest) => {
        const o = rest[0] && typeof rest[0] === 'object' ? rest[0] : {};
        messages.push('INFO ' + m);
        if (o.modal) return vscode.answers.modal;
        const btns = rest.filter((x) => typeof x === 'string');
        for (const b of btns) if (vscode.answers.buttons[b]) return b;
        return undefined;
      },
      showWarningMessage: async (m, ...rest) => {
        messages.push('WARN ' + m);
        for (const b of rest.filter((x) => typeof x === 'string')) if (vscode.answers.buttons[b]) return b;
        return undefined;
      },
      showErrorMessage: async (m) => { messages.push('ERR ' + m); },
      setStatusBarMessage: (m) => messages.push('STATUS ' + m),
      showInputBox: async () => vscode.answers.inputBox,
      showQuickPick: async (items) => { vscode.answers.quickPickAsked = (vscode.answers.quickPickAsked || 0) + 1; return vscode.answers.quickPick ? vscode.answers.quickPick(items) : undefined; },
      showOpenDialog: async () => undefined,
      withProgress: async (o, fn) => fn({ report() {} }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) }),
      showTextDocument: async (d) => { vscode.window.activeTextEditor = { document: d, selection: { active: new Position(0, 0), isEmpty: true }, revealRange() {} }; return vscode.window.activeTextEditor; },
    },
    languages: {
      registerInlineCompletionItemProvider: (s, p) => { inline.provider = p; return { dispose() {} }; },
      // The first one is the code provider (most tests use it); all of them are kept with their file pattern
      registerCodeLensProvider: (s, p) => { if (!lenses.provider) lenses.provider = p; lenses.all.push({ pattern: s.pattern, provider: p }); return { dispose() {} }; },
    },
    commands: {
      registerCommand: (n, f) => { registry[n] = f; return { dispose() {} }; },
      executeCommand: async (n, ...a) => (registry[n] ? registry[n](...a) : undefined),
    },
    env: { clipboard: { writeText() {}, readText: async () => '' }, openExternal() {} },
    extensions: { all: [], getExtension: () => null },
    StatusBarAlignment: { Right: 2 }, ConfigurationTarget: { Global: 1, Workspace: 2 },
    InlineCompletionTriggerKind: { Invoke: 0, Automatic: 1 }, ProgressLocation: { Notification: 15 },
    TextEditorRevealType: { InCenterIfOutsideViewport: 2 }, ViewColumn: { Beside: -2 },
    InlineCompletionItem: class { constructor(t, r) { this.insertText = t; this.range = r; } },
    CodeLens: class { constructor(r, c) { this.range = r; this.command = c; } },
    EventEmitter: class { constructor() { this.event = () => ({ dispose() {} }); } fire() {} },
    Range, Position, WorkspaceEdit,
    Selection: class extends Range { constructor(a, b, c, d) { super(a, b, c, d); this.active = this.end; this.anchor = this.start; this.isEmpty = a === c && b === d; } },
    config: cfg,
    TreeItem: class { constructor(label, state) { this.label = label; this.collapsibleState = state; } },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon: class { constructor(id, color) { this.id = id; this.color = color; } },
    ThemeColor: class { constructor(id) { this.id = id; } },
    env: { openExternal: async () => true },
    Uri: { file: (p) => ({ fsPath: p, toString: () => p }) },
    root: '/tmp',
    context: {
      subscriptions: [],
      secrets: { get: async () => '', store: async () => {} },
      globalState: { get: () => undefined, update: async () => {} },
      workspaceState: { get: (k) => memento.get(k), update: async (k, v) => memento.set(k, v), keys: () => [...memento.keys()] },
      extension: { packageJSON: { version: 'test' } },
    },
    caseLensTitles(doc) { const p = lenses.all.find((l) => /tests\/cases/.test(l.pattern)); return (p.provider.provideCodeLenses(doc) || []).map((l) => l.command.title); },
    lensTitles(doc) { return (lenses.provider.provideCodeLenses(doc) || []).map((l) => l.command.title); },
    open(fileName, text) { const d = new Doc(fileName, text); docs.push(d); vscode.window.activeTextEditor = { document: d, selection: { active: new Position(0, 0), isEmpty: true }, revealRange() {} }; return d; },
  };
  return vscode;
}

// Make require('vscode') return the mock.
function installVscode(config) {
  const Module = require('module');
  const vscode = createVscode(config);
  global.__ghostcoderVscode = vscode;
  if (!Module.__gcPatched) {
    const orig = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
      if (request === 'vscode') return require.resolve('./vscode-shim.js');
      return orig.call(this, request, ...rest);
    };
    Module.__gcPatched = true;
  }
  return vscode;
}

module.exports = { createVscode, installVscode };
