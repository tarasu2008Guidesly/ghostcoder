// "Create Excel test data" command: makes the zero-dependency reader utility and the sample .xlsx
// for every readExcel(...) call in the current test file — or sets up a new data-driven test.

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const dd = require('./datadriven');
const { writeXlsx } = require('./xlsx');

function rootOf(doc) {
  const f = vscode.workspace.getWorkspaceFolder(doc.uri) || vscode.workspace.workspaceFolders?.[0];
  return f ? f.uri.fsPath : path.dirname(doc.fileName);
}

function moduleKind(doc, root) {
  if (/\.tsx?$/.test(doc.fileName)) return 'ts';
  if (/\.mjs$/.test(doc.fileName)) return 'esm';
  if (/\.cjs$/.test(doc.fileName)) return 'cjs';
  try {
    if (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).type === 'module') return 'esm';
  } catch { /* no package.json */ }
  return /^\s*import\s/m.test(doc.getText()) ? 'esm' : 'cjs';
}

function resolveUtil(doc, root, kind) {
  const ext = kind === 'ts' ? '.ts' : kind === 'esm' ? '.mjs' : '.js';
  const imp = dd.importPath(doc.getText());
  if (imp && imp.startsWith('.')) {
    const base = path.resolve(path.dirname(doc.fileName), imp);
    for (const cand of [base, base + '.ts', base + '.js', base + '.mjs', base + '.cjs', path.join(base, 'index.ts'), path.join(base, 'index.js')]) {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return { file: cand, exists: true, imported: true };
    }
    const file = /\.[cm]?[jt]s$/.test(base) ? base : base + ext;
    return { file, exists: false, imported: true };
  }
  const dir = ['utils', 'tests/utils', 'e2e/utils', 'src/utils', 'helpers', 'tests/helpers', 'support']
    .map((d) => path.join(root, d)).find((d) => fs.existsSync(d)) || path.join(root, 'utils');
  const file = path.join(dir, 'excel' + ext);
  return { file, exists: fs.existsSync(file), imported: !!imp };
}

function relImport(fromFile, toFile, kind) {
  let rel = path.relative(path.dirname(fromFile), toFile).replace(/\\/g, '/');
  if (kind === 'ts') rel = rel.replace(/\.ts$/, '');
  if (!rel.startsWith('.')) rel = './' + rel;
  return rel;
}

async function createExcelData() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return vscode.window.showWarningMessage('GhostCoder: open a test file first.');
  const doc = editor.document;
  const root = rootOf(doc);
  const kind = moduleKind(doc, root);
  let usages = dd.detectUsages(doc.getText());
  let insertExample = false;

  if (!usages.length) {
    const file = await vscode.window.showInputBox({
      title: 'GhostCoder: new data-driven test (1/3)', prompt: 'Excel file for the test data (relative to the project root)',
      value: 'test-data/login.xlsx', validateInput: (v) => (/\.xlsx$/i.test(v.trim()) ? null : 'Must end with .xlsx'),
    });
    if (!file) return;
    const sheet = await vscode.window.showInputBox({ title: 'GhostCoder: new data-driven test (2/3)', prompt: 'Sheet name', value: path.basename(file, '.xlsx').replace(/^./, (c) => c.toUpperCase()) });
    if (!sheet) return;
    const cols = await vscode.window.showInputBox({
      title: 'GhostCoder: new data-driven test (3/3)', prompt: 'Columns your test needs (comma separated). tcId and scenario are added automatically.',
      value: 'email, password, expectedMessage',
    });
    if (cols === undefined) return;
    usages = [{ file: file.trim(), sheet: sheet.trim(), fields: cols.split(',').map((c) => c.trim().replace(/\s+(\w)/g, (_, ch) => ch.toUpperCase())).filter(Boolean) }];
    insertExample = true;
  }

  const created = [];
  const skipped = [];

  // 1) Reader utility
  const util = resolveUtil(doc, root, kind);
  if (util.exists) {
    const t = fs.readFileSync(util.file, 'utf8');
    if (!/\breadExcel\b/.test(t)) {
      fs.appendFileSync(util.file, '\n' + dd.readerSource(kind).replace(/^(import|const) .*\n/gm, '') + '\n');
      vscode.window.showWarningMessage(`GhostCoder: added readExcel() to ${path.relative(root, util.file)} — check its imports (fs, path, zlib).`);
      created.push(path.relative(root, util.file) + ' (readExcel added)');
    } else skipped.push(path.relative(root, util.file));
  } else {
    fs.mkdirSync(path.dirname(util.file), { recursive: true });
    fs.writeFileSync(util.file, dd.readerSource(kind), 'utf8');
    created.push(path.relative(root, util.file));
  }

  // 2) Excel files (one workbook per file, one sheet per readExcel sheet)
  const byFile = new Map();
  for (const u of usages) {
    if (!byFile.has(u.file)) byFile.set(u.file, []);
    byFile.get(u.file).push(u);
  }
  let firstXlsx = null;
  for (const [rel, list] of byFile) {
    const abs = path.resolve(root, rel);
    firstXlsx = firstXlsx || abs;
    if (fs.existsSync(abs)) { skipped.push(rel); continue; }
    const prefix = 'TC-' + path.basename(rel, '.xlsx').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8);
    const sheets = list.map((u) => ({ name: u.sheet, ...dd.sampleSheet(u.fields, prefix) }));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, writeXlsx(sheets));
    created.push(`${rel} (${sheets.map((s) => `${s.name}: ${s.header.length} columns × ${s.rows.length} rows`).join('; ')})`);
  }

  // 3) Import line + example test
  const edit = new vscode.WorkspaceEdit();
  const text = doc.getText();
  const importFrom = relImport(doc.fileName, util.file, kind);
  const importLine = kind === 'cjs' ? `const { readExcel } = require('${importFrom}');` : `import { readExcel } from '${importFrom}';`;
  if (!util.imported) {
    const imports = [...text.matchAll(/^(?:import\s[^;]*?from\s*['"][^'"]+['"];?|const\s+.*=\s*require\([^)]*\);?)[ \t]*$/gm)];
    const at = imports.length ? doc.positionAt(imports[imports.length - 1].index + imports[imports.length - 1][0].length) : new vscode.Position(0, 0);
    let ins = (imports.length ? '\n' : '') + importLine + (imports.length ? '' : '\n');
    if (!/@playwright\/test/.test(text)) ins = (kind === 'cjs' ? "const { test, expect } = require('@playwright/test');\n" : "import { test, expect } from '@playwright/test';\n") + ins;
    edit.insert(doc.uri, at, ins);
  }
  if (insertExample) {
    const u = usages[0];
    const ex = dd.exampleTest(u.file, u.sheet, u.fields, importFrom);
    edit.insert(doc.uri, editor.selection.active, '\n' + ex.code);
  }
  await vscode.workspace.applyEdit(edit);

  const msg = [
    created.length ? `Created: ${created.join(', ')}.` : '',
    skipped.length ? `Already there (not changed): ${skipped.join(', ')}.` : '',
    'Sample rows: valid, invalid format, empty, boundary length, special characters — edit them in Excel.',
  ].filter(Boolean).join(' ');
  const a = await vscode.window.showInformationMessage('GhostCoder: ' + msg, 'Open Excel file', 'Open utility');
  if (a === 'Open Excel file' && firstXlsx) vscode.env.openExternal(vscode.Uri.file(firstXlsx));
  if (a === 'Open utility') vscode.window.showTextDocument(await vscode.workspace.openTextDocument(util.file), { preview: false });
}

// True when the file uses readExcel() but the utility or a workbook is missing.
function needsExcelSetup(doc) {
  const usages = dd.detectUsages(doc.getText());
  if (!usages.length) return false;
  const root = rootOf(doc);
  const util = resolveUtil(doc, root, moduleKind(doc, root));
  if (!util.exists) return true;
  return usages.some((u) => !fs.existsSync(path.resolve(root, u.file)));
}

module.exports = { createExcelData, needsExcelSetup };
