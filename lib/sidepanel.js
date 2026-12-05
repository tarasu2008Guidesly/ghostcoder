'use strict';
// GhostCoder side panel: every test file → its tests, with last-run status and TODO-locator warnings.
const fs = require('fs');
const path = require('path');
const tc = require('./tc');

function lineOf(text, idx) { return text.slice(0, idx).split('\n').length - 1; }

// Pure: test entries of one file's text.
function testsIn(text, lastRun) {
  text = String(text).replace(/\r\n/g, '\n');
  return tc.parseTests(text).map((t) => {
    const line = lineOf(text, t.lineStart);
    const r = lastRun && lastRun.get(line);
    const todos = (t.body.match(/['"`]TODO:/g) || []).length;
    const status = r ? r.status : todos ? 'todo' : 'notrun';
    return { title: t.title, line, status, todos, hasSteps: !!t.existing, error: r && r.error ? r.error.short : '' };
  });
}

const ICON = { passed: ['pass', 'testing.iconPassed'], failed: ['error', 'testing.iconFailed'], flaky: ['warning', 'testing.iconQueued'], skipped: ['debug-step-over', ''], todo: ['warning', 'list.warningForeground'], notrun: ['circle-large-outline', ''] };

function createProvider(vscode, { findFiles, lastRun, root }) {
  const emitter = new vscode.EventEmitter();
  let cache = null;
  const provider = {
    onDidChangeTreeData: emitter.event,
    refresh() { cache = null; emitter.fire(); },
    async files() {
      if (cache) return cache;
      const uris = await findFiles();
      const out = [];
      for (const u of uris) {
        const open = vscode.workspace.textDocuments.find((d) => d.fileName === u.fsPath);
        let text;
        try { text = open ? open.getText() : fs.readFileSync(u.fsPath, 'utf8'); } catch (_) { continue; }
        const tests = testsIn(text, lastRun.get(u.fsPath));
        if (tests.length) out.push({ file: u.fsPath, tests });
      }
      out.sort((a, b) => a.file.localeCompare(b.file));
      cache = out;
      return out;
    },
    async getChildren(el) {
      if (!el) {
        const files = await this.files();
        return files.map((f) => ({ kind: 'file', ...f }));
      }
      if (el.kind === 'file') return el.tests.map((t) => ({ kind: 'test', file: el.file, ...t }));
      return [];
    },
    getTreeItem(el) {
      if (el.kind === 'file') {
        const failed = el.tests.filter((t) => t.status === 'failed').length;
        const passed = el.tests.filter((t) => t.status === 'passed').length;
        const todo = el.tests.reduce((n, t) => n + t.todos, 0);
        const item = new vscode.TreeItem(path.basename(el.file), vscode.TreeItemCollapsibleState.Expanded);
        item.description = [`${el.tests.length} test(s)`, passed ? `✅ ${passed}` : '', failed ? `❌ ${failed}` : '', todo ? `⚠️ ${todo} TODO` : ''].filter(Boolean).join(' · ');
        item.tooltip = root ? path.relative(root(), el.file) : el.file;
        item.resourceUri = vscode.Uri.file(el.file);
        item.contextValue = 'ghostcoderFile';
        item.command = { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.file(el.file)] };
        return item;
      }
      const item = new vscode.TreeItem(el.title, vscode.TreeItemCollapsibleState.None);
      const [icon, color] = ICON[el.status] || ICON.notrun;
      item.iconPath = new vscode.ThemeIcon(icon, color && vscode.ThemeColor ? new vscode.ThemeColor(color) : undefined);
      item.description = el.status === 'failed' ? el.error : el.todos ? `${el.todos} locator(s) to resolve` : el.hasSteps ? '' : 'no plain-English steps';
      item.tooltip = `${el.title}\n${{ passed: 'Passed', failed: 'Failed: ' + el.error, todo: 'Has dummy locators — Resolve them', notrun: 'Not run yet', skipped: 'Skipped', flaky: 'Flaky' }[el.status] || ''}`;
      item.contextValue = el.status === 'failed' ? 'ghostcoderTestFailed' : 'ghostcoderTest';
      item.command = { command: 'ghostcoder.revealTest', title: 'Go to test', arguments: [el.file, el.line] };
      return item;
    },
  };
  return provider;
}

module.exports = { testsIn, createProvider };
