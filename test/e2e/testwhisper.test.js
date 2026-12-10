// Ghost text in plain-English test case files (.md / .txt) of a testwhisper project.
// A small stand-in for testwhisper's "cases next" command is used, so no AI model is needed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tw = require('../../lib/testwhisper');
const { installVscode } = require('../helpers/vscode-mock');

// A testwhisper project with a stand-in CLI that answers like "testwhisper cases next --stdin --json"
function makeProject(version = '0.3.0') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-tw-'));
  const pkg = path.join(dir, 'node_modules', 'testwhisper');
  fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'testwhisper', version }));
  fs.writeFileSync(path.join(pkg, 'dist', 'cli.js'), `
const fs = require('fs');
const text = fs.readFileSync(0, 'utf8');
const args = process.argv.slice(2);
fs.writeFileSync(__dirname + '/last-call.json', JSON.stringify({ args, text, cwd: process.cwd() }));
if (text.includes('FAIL')) { console.error('❌ Could not reach http://127.0.0.1:11434. Is Ollama running?'); process.exit(1); }
const line = Number(args[args.indexOf('--line') + 1]);
if (args.includes('steps') && args.includes('--quick')) { console.log(JSON.stringify({ line, steps: text.includes('NOQUICK') ? [] : ['1. Open /', '2. Click "Go"', 'Expected: a success message appears'], source: 'quick' })); process.exit(0); }
if (args.includes('steps') && text.includes('NOAI')) { console.error('❌ testwhisper did not answer'); process.exit(1); }
if (args.includes('steps')) { console.log(JSON.stringify({ line, steps: ['1. Open /login', '2. Click "Sign in"', 'Expected: "Welcome" appears'] })); process.exit(0); }
if (args.includes('--quick') && !text.includes('QUICK')) { console.log(JSON.stringify({ line, text: '', source: '' })); process.exit(0); }
const answer = () => console.log(JSON.stringify({ line, text: text.includes('NUMBERED') ? '3. Click "Sign in"' : 'Click "Sign in"', source: args.includes('--quick') ? 'quick' : 'ai' }));
if (text.includes('SLOW')) setTimeout(answer, 5000); else answer();
`);
  fs.writeFileSync(path.join(dir, 'ai.config.json'), '{ "baseURL": "https://shop.example.com" }');
  fs.mkdirSync(path.join(dir, 'tests', 'cases', '_examples'), { recursive: true });
  return dir;
}
// GhostCoder is loaded once per test file, so every test here uses the same VS Code stand-in
let shared;
function vscodeOnce(config = {}) {
  if (!shared) {
    shared = installVscode(config);
    require('../../extension.js').activate(shared.context);
  }
  Object.assign(shared.cfg, config);
  return shared;
}
const lastCall = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'node_modules/testwhisper/dist/last-call.json'), 'utf8'));

test('finds the project and only its test case files', () => {
  const dir = makeProject();
  const file = path.join(dir, 'tests', 'cases', 'login.md');
  const project = tw.findProject(path.join(dir, 'tests', 'cases', 'deep', 'x.md'));
  assert.strictEqual(project.dir, dir);
  assert.strictEqual(project.supported, true);
  assert.ok(tw.isCaseFile(project, file));
  assert.ok(tw.isCaseFile(project, path.join(dir, 'tests', 'cases', 'deep', 'smoke.txt')));
  assert.ok(!tw.isCaseFile(project, path.join(dir, 'tests', 'cases', 'README.md')));
  assert.ok(!tw.isCaseFile(project, path.join(dir, 'tests', 'cases', '_examples', 'login.md')));
  assert.ok(!tw.isCaseFile(project, path.join(dir, 'HELP.md')));
  assert.ok(!tw.isCaseFile(project, path.join(dir, 'tests', 'cases', 'login.spec.ts')));
  // No ai.config → not a testwhisper project
  fs.rmSync(path.join(dir, 'ai.config.json'));
  assert.strictEqual(tw.findProject(file), null);
  assert.strictEqual(tw.findProject(path.join(os.tmpdir(), 'nothing', 'x.md')), null);
});

test('versions: 0.3.0 and newer have "cases next"', () => {
  assert.ok(tw.newEnough('0.3.0') && tw.newEnough('0.10.1') && tw.newEnough('1.0.0') && tw.newEnough('0.3.0-beta.1'));
  assert.ok(!tw.newEnough('0.2.1') && !tw.newEnough('0.0.9'));
});

test('suggests only at the end of a line inside a test case', () => {
  const lines = ['---', 'baseURL: https://x.example.com', '---', '# Log in', '1. Open /login', '2. Cli', '', '# Next'];
  assert.ok(tw.shouldSuggest(lines, 5, 6)); // end of "2. Cli"
  assert.ok(tw.shouldSuggest(lines, 6, 0)); // empty line below a step
  assert.ok(!tw.shouldSuggest(lines, 5, 3)); // text after the cursor
  assert.ok(tw.shouldSuggest(lines, 3, 8)); // at the end of a title: it can be finished
  assert.ok(!tw.shouldSuggest(['# Lo'], 0, 4)); // a title needs a few letters first
  assert.ok(!tw.shouldSuggest(lines, 1, 5)); // front matter
  assert.ok(!tw.shouldSuggest(['notes before any heading', ''], 1, 0));
});

test('the suggestion always starts with what was typed', () => {
  assert.strictEqual(tw.lineToInsert('', 'Click "Save"'), 'Click "Save"');
  assert.strictEqual(tw.lineToInsert('2. Cli', '2. Click "Save"'), '2. Click "Save"');
  assert.strictEqual(tw.lineToInsert('2. cli', 'Click "Save"'), '2. click "Save"');
  assert.strictEqual(tw.lineToInsert('- Ty', 'Type "Sam" in Name'), '- Type "Sam" in Name');
  assert.strictEqual(tw.lineToInsert('Expected: "', 'Expected: "Saved" appears'), 'Expected: "Saved" appears');
  assert.strictEqual(tw.lineToInsert('Press', 'Click "Save"'), ''); // does not fit: nothing rather than a wrong line
  assert.strictEqual(tw.lineToInsert('x', ''), '');
});

test('runs the project\'s testwhisper with the unsaved text, and can be stopped', async () => {
  const dir = makeProject();
  const project = tw.findProject(path.join(dir, 'tests', 'cases', 'a.md'));
  const text = '# Log in\n1. Open /login\n';
  assert.strictEqual(await tw.suggestNext(project, text, 2), 'Click "Sign in"');
  const call = lastCall(dir);
  assert.deepStrictEqual(call.args, ['cases', 'next', '--line', '3', '--stdin', '--json']);
  assert.strictEqual(call.text, text);
  assert.strictEqual(fs.realpathSync(call.cwd), fs.realpathSync(dir));

  await assert.rejects(tw.suggestNext(project, '# FAIL\n', 1), /Is Ollama running/);

  const controller = new AbortController();
  const t0 = Date.now();
  const slow = tw.suggestNext(project, '# SLOW\n', 1, { signal: controller.signal });
  setTimeout(() => controller.abort(), 200);
  assert.strictEqual(await slow, '');
  assert.ok(Date.now() - t0 < 3000, 'stopped early');
  await assert.rejects(tw.suggestNext(project, '# SLOW\n', 1, { timeoutMs: 300 }), /did not answer/);
  await assert.rejects(tw.suggestNext(project, '# A\n', 1, { node: 'no-such-node-binary' }), /Node.js was not found/);
});

test('ghost text in VS Code: Markdown test cases get suggestions, other Markdown does not', async () => {
  const dir = makeProject();
  // Markdown is off for code suggestions by default: test case files must still work
  const vs = vscodeOnce({ disabledLanguages: ['plaintext', 'markdown', 'scminput'], debounceMs: 5 });
  vs.root = dir;
  const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
  const ask = async (file, text, line, character) => {
    const doc = new vs.Doc(path.join(dir, file), text);
    doc.languageId = 'markdown';
    return vs.inline.provider.provideInlineCompletionItems(doc, new vs.Position(line, character), { triggerKind: 1 }, token);
  };

  const items = await ask('tests/cases/login.md', '# Log in\n1. Open /login\n2. Cl', 2, 5);
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].insertText, '2. Click "Sign in"');
  assert.deepStrictEqual([items[0].range.start.line, items[0].range.start.character, items[0].range.end.character], [2, 0, 5]);

  // Indented line: the indent stays, only the text after it is replaced
  const indented = await ask('tests/cases/login.md', '# Log in\n1. Open /login\n   ', 2, 3);
  assert.strictEqual(indented[0].insertText, 'Click "Sign in"');
  assert.strictEqual(indented[0].range.start.character, 3);

  // Same place again: answered from the cache
  fs.rmSync(path.join(dir, 'node_modules/testwhisper/dist/last-call.json'));
  await ask('tests/cases/login.md', '# Log in\n1. Open /login\n2. Cl', 2, 5);
  assert.ok(!fs.existsSync(path.join(dir, 'node_modules/testwhisper/dist/last-call.json')), 'no second run');

  assert.strictEqual(await ask('README.md', '# Project\nSome text ', 1, 10), undefined);
  assert.strictEqual(await ask('tests/cases/_examples/login.md', '# Log in\n', 1, 0), undefined);
  assert.strictEqual(await ask('tests/cases/login.md', '# Log in\n1. Open /login', 1, 4), undefined); // text after the cursor

  // Turned off in the settings
  vs.cfg.testCaseFiles = false;
  assert.strictEqual(await ask('tests/cases/login.md', '# Other\n1. Open /\n', 2, 0), undefined);
  vs.cfg.testCaseFiles = true;

  // testwhisper too old: one friendly message, no suggestion
  const old = makeProject('0.2.1');
  vs.root = old;
  const doc = new vs.Doc(path.join(old, 'tests/cases/a.md'), '# A\n1. Open /\n');
  doc.languageId = 'markdown';
  assert.strictEqual(await vs.inline.provider.provideInlineCompletionItems(doc, new vs.Position(2, 0), { triggerKind: 1 }, token), undefined);
  assert.ok(vs.messages.some((m) => /update testwhisper/.test(m) && /0\.2\.1/.test(m)), vs.messages.join('\n'));
});

test('right under a title with no steps, the whole test case is offered as grey text', async () => {
  assert.ok(tw.needsSteps(['# Log in', ''], 1, 0));
  assert.ok(tw.needsSteps(['# Log in', '', '# Next', '1. Open /'], 1, 0));
  assert.ok(!tw.needsSteps(['# Log in', '', '1. Open /login'], 1, 0)); // it has steps
  assert.ok(!tw.needsSteps(['notes', ''], 1, 0)); // no title above

  const dir = makeProject();
  const vs = vscodeOnce({ debounceMs: 5 });
  vs.root = dir;
  const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
  const doc = new vs.Doc(path.join(dir, 'tests/cases/login.md'), '# Log in with a wrong password\n\n# Other\n1. Open /\n');
  doc.languageId = 'markdown';
  // Instantly, with no AI
  const items = await vs.inline.provider.provideInlineCompletionItems(doc, new vs.Position(1, 0), { triggerKind: 1 }, token);
  assert.strictEqual(items[0].insertText, '1. Open /\n2. Click "Go"\nExpected: a success message appears');
  assert.deepStrictEqual(lastCall(dir).args, ['cases', 'steps', '--line', '2', '--quick', '--stdin', '--json']);
  // No instant answer: the AI writes them
  const slow = new vs.Doc(path.join(dir, 'tests/cases/other.md'), '# NOQUICK case\n\n');
  slow.languageId = 'markdown';
  const ai = await vs.inline.provider.provideInlineCompletionItems(slow, new vs.Position(1, 0), { triggerKind: 1 }, token);
  assert.strictEqual(ai[0].insertText, '1. Open /login\n2. Click "Sign in"\nExpected: "Welcome" appears');
  assert.deepStrictEqual(lastCall(dir).args, ['cases', 'steps', '--line', '2', '--stdin', '--json']);

  // A half-typed title is finished
  const title = new vs.Doc(path.join(dir, 'tests/cases/home.md'), '# Load the home page');
  title.languageId = 'markdown';
  const finished = await vs.inline.provider.provideInlineCompletionItems(title, new vs.Position(0, 20), { triggerKind: 1 }, token);
  assert.ok(!finished || !finished.length); // the stand-in answer does not start with the title: nothing wrong is shown
});

test('instant suggestions come first, without waiting for the AI', async () => {
  const dir = makeProject();
  const project = tw.findProject(path.join(dir, 'tests', 'cases', 'a.md'));
  assert.strictEqual(await tw.suggestNext(project, '# QUICK\n1. Open /\n', 2, { quick: true }), 'Click "Sign in"');
  assert.ok(lastCall(dir).args.includes('--quick'));
  assert.strictEqual(await tw.suggestNext(project, '# Slow one\n1. Open /\n', 2, { quick: true }), '');
});

test('buttons above test cases: Write steps for an empty one, Run for the others, and one Negative & boundary button', async () => {
  const dir = makeProject();
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { 'test:cases': 'playwright test' } }));
  const vs = vscodeOnce({});
  vs.root = dir;
  const file = path.join(dir, 'tests/cases/login.md');
  const doc = vs.open(file, '# Log in\n1. Open /login\n\n# Wrong password (2)\n\n# Empty\n');
  doc.languageId = 'markdown';
  vs.docs.push(doc);
  assert.deepStrictEqual(vs.caseLensTitles(doc), ['▶ Run', '➕ Negative & boundary cases', '⚡ Write steps', '✨ Write with AI', '⚡ Write steps', '✨ Write with AI']);
  assert.deepStrictEqual(vs.caseLensTitles(new vs.Doc(path.join(dir, 'README.md'), '# Project\n')), []);

  // ✨ Write with AI: the steps go right under the title
  await vs.commands.executeCommand('ghostcoder.twWriteSteps', doc.uri, 3, false);
  assert.strictEqual(doc.getText(), '# Log in\n1. Open /login\n\n# Wrong password (2)\n1. Open /login\n2. Click "Sign in"\nExpected: "Welcome" appears\n# Empty\n');
  // ⚡ Write steps: instantly, with no AI
  await vs.commands.executeCommand('ghostcoder.twWriteSteps', doc.uri, 7, true);
  assert.ok(doc.getText().endsWith('# Empty\n1. Open /\n2. Click "Go"\nExpected: a success message appears'), doc.getText());
  assert.ok(lastCall(dir).args.includes('--quick'));
  // The AI does not answer: the instant steps are written instead, with a warning
  const failing = vs.open(path.join(dir, 'tests/cases/fail.md'), '# NOAI case\n');
  failing.languageId = 'markdown';
  vs.docs.push(failing);
  await vs.commands.executeCommand('ghostcoder.twWriteSteps', failing.uri, 0, false);
  assert.strictEqual(failing.getText(), '# NOAI case\n1. Open /\n2. Click "Go"\nExpected: a success message appears');
  assert.ok(vs.messages.some((m) => /did not answer/.test(m) && /instant steps/.test(m)), vs.messages.join('\n'));

  // ▶ Run: only this test case, with the project's own script; special characters cannot change the pattern
  await vs.commands.executeCommand('ghostcoder.twRunCase', doc.uri, 'Wrong password (2)');
  assert.ok(vs.messages.includes('TERM npm run test:cases -- -g "Wrong password \\(2\\)"'), vs.messages.filter((m) => m.startsWith('TERM')).join('\n'));
  await vs.commands.executeCommand('ghostcoder.twCompleteCases', doc.uri);
  assert.ok(vs.messages.some((m) => m.startsWith('TERM npx testwhisper cases complete') && m.includes('login.md')));
});

test('a project made with --add: ai.config in ai-tests/, testwhisper installed in the main folder', () => {
  const root = makeProject();
  fs.rmSync(path.join(root, 'ai.config.json'));
  fs.mkdirSync(path.join(root, 'ai-tests', 'tests', 'cases'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ai-tests', 'ai.config.ts'), 'export default {}');
  const project = tw.findProject(path.join(root, 'ai-tests', 'tests', 'cases', 'a.md'));
  assert.strictEqual(project.dir, path.join(root, 'ai-tests'));
  assert.strictEqual(project.cli, path.join(root, 'node_modules', 'testwhisper', 'dist', 'cli.js'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { 'tw:cases': 'x' } }));
  assert.strictEqual(tw.runCommand(project, 'Log in'), 'npm run tw:cases -- -g "Log in"');
});
