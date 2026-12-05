const test = require('node:test');
const assert = require('node:assert');
const { writeXlsx } = require('../../lib/xlsx');
const { readSheets } = require('../../lib/xlsxread');
const dd = require('../../lib/datadriven');

test('xlsx written by GhostCoder reads back (sheets, unicode, special chars)', () => {
  const buf = writeXlsx([{ name: 'Login', header: ['tcId', 'note'], rows: [['TC-1', 'தமிழ் <a> & "q"'], ['TC-2', '']] }, { name: 'Two', header: ['a'], rows: [['1']] }]);
  const sheets = readSheets(buf);
  assert.deepStrictEqual(sheets.map((s) => s.name), ['Login', 'Two']);
  assert.deepStrictEqual(sheets[0].rows[1], ['TC-1', 'தமிழ் <a> & "q"']);
});

test('sample data has valid / negative / boundary rows and the generated reader is valid JS', () => {
  const sh = dd.sampleSheet(['email', 'password', 'expectedMessage']);
  assert.deepStrictEqual(sh.header.slice(0, 2), ['tcId', 'scenario']);
  assert.strictEqual(sh.rows.length, 5);
  for (const kind of ['cjs', 'esm']) {
    const src = dd.readerSource(kind).replace(/^import .*$/gm, '').replace(/^export\s+/gm, '').replace(/^const \w+ = require\([^)]*\);$/gm, '');
    assert.doesNotThrow(() => new Function('fs', 'path', 'zlib', 'module', src));
  }
});
