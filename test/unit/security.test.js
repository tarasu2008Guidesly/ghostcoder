// GhostCoder 1.2.0: security buttons and commands that call "testwhisper secure"
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tw = require('../../lib/testwhisper');

function project(version, sub = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-secure-'));
  const dir = path.join(root, sub);
  fs.mkdirSync(path.join(root, 'node_modules', 'testwhisper'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', 'testwhisper', 'package.json'), JSON.stringify({ version }));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'ai.config.js'), 'module.exports = {}');
  return root;
}

test('security needs testwhisper 0.4.0, test case suggestions still 0.3.0', () => {
  assert.equal(tw.newEnough('0.3.5', tw.SECURE_VERSION), false);
  assert.equal(tw.newEnough('0.4.0', tw.SECURE_VERSION), true);
  assert.equal(tw.newEnough('1.0.0', tw.SECURE_VERSION), true);
  assert.equal(tw.newEnough('0.3.0'), true);
  const root = project('0.3.0');
  const old = tw.findProject(path.join(root, 'tests', 'cases', 'login.md'));
  assert.equal(old.supported, true);
  assert.equal(old.secure, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('finds the project of a workspace folder, also in ai-tests/ (made with --add)', () => {
  const root = project('0.4.0');
  assert.equal(tw.projectInFolder(root).secure, true);
  const added = project('0.4.0', 'ai-tests');
  assert.equal(path.resolve(tw.projectInFolder(added).dir), path.resolve(path.join(added, 'ai-tests')));
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-none-'));
  assert.equal(tw.projectInFolder(empty), null);
  for (const dir of [root, added, empty]) fs.rmSync(dir, { recursive: true, force: true });
});

test('terminal commands quote the file and cannot be broken by a quote in its name', () => {
  assert.equal(tw.secureCommand('check'), 'npx testwhisper secure check');
  assert.equal(tw.secureCommand('cases', 'C:\\work\\tests\\cases\\log in.md'), 'npx testwhisper secure cases "C:\\work\\tests\\cases\\log in.md"');
  assert.equal(tw.secureCommand('cases', '/x/a"; rm -rf ~; ".md'), 'npx testwhisper secure cases "/x/a; rm -rf ~; .md"');
  assert.equal(tw.secureCommand('cases', '/x/$(whoami)`id`.md'), 'npx testwhisper secure cases "/x/(whoami)id.md"');
});
