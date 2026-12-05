'use strict';
// Test-case exports for test-management tools: Excel (.xlsx), TestRail CSV, Xray CSV.
const { writeXlsx } = require('./xlsx');

const cell = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
const csv = (rows) => '﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
const pri = (p) => ({ L0: 'Critical', L1: 'High', L2: 'Medium', L3: 'Low' }[p] || 'Medium');
const ttype = (t) => (/regress/i.test(t) ? 'Regression' : /smoke/i.test(t) ? 'Smoke & Sanity' : 'Functional');
const section = (c) => String(c.file || 'Tests').replace(/\.(spec|test)\.[cm]?[jt]sx?$/, '').replace(/[\\/]/g, ' > ');

// Pair each step with the expected result it leads to: the last step gets all the expectations.
function stepRows(c) {
  const steps = c.steps.length ? c.steps : ['Run the test'];
  return steps.map((s, i) => ({ step: s, expected: i === steps.length - 1 ? c.expected.join('\n') : '' }));
}

function toXlsx(cases) {
  const header = ['TC ID', 'Title', 'Type', 'Priority', 'Automated', 'Description', 'Preconditions', 'Test Data', 'Steps', 'Expected Result', 'Source File'];
  const rows = cases.map((c) => [
    c.id, c.title, c.type, c.priority, c.automated, c.description, c.preconditions.join('\n'),
    c.testData.join('\n') || 'None', c.steps.map((s, i) => `${i + 1}. ${s}`).join('\n'), c.expected.map((e) => `- ${e}`).join('\n'), c.file,
  ]);
  const stepSheet = [];
  for (const c of cases) stepRows(c).forEach((r, i) => stepSheet.push([i === 0 ? c.id : '', i === 0 ? c.title : '', i + 1, r.step, r.expected]));
  return writeXlsx([
    { name: 'Test Cases', header, rows },
    { name: 'Steps', header: ['TC ID', 'Title', 'Step #', 'Step', 'Expected Result'], rows: stepSheet },
  ]);
}

// TestRail: Import CSV → template "Test Case (Steps)", one row per step; Title only on a case's first row.
function toTestRailCsv(cases) {
  const rows = [['ID', 'Title', 'Section', 'Template', 'Type', 'Priority', 'Preconditions', 'Steps (Step)', 'Steps (Expected Result)', 'References', 'Automation Type']];
  for (const c of cases) {
    stepRows(c).forEach((r, i) => rows.push(i === 0
      ? [c.id, c.title, section(c), 'Test Case (Steps)', ttype(c.type), pri(c.priority), c.preconditions.join('\n'), r.step, r.expected, c.id, c.automated === 'Yes' ? 'Automated' : 'None']
      : ['', '', '', '', '', '', '', r.step, r.expected, '', '']));
  }
  return csv(rows);
}

// Xray (Jira): Test Case Importer CSV — rows with the same Test ID form one test; one row per step.
function toXrayCsv(cases) {
  const rows = [['Test ID', 'Summary', 'Description', 'Priority', 'Labels', 'Test Type', 'Action', 'Data', 'Result']];
  cases.forEach((c, n) => {
    const id = String(n + 1);
    const data = c.testData.join('\n');
    stepRows(c).forEach((r, i) => rows.push(i === 0
      ? [id, `${c.id}: ${c.title}`, c.description + (c.preconditions.length ? '\n\nPreconditions:\n' + c.preconditions.join('\n') : ''), pri(c.priority), ['ghostcoder', String(c.type || '').toLowerCase()].filter(Boolean).join(' '), 'Manual', r.step, data, r.expected]
      : [id, '', '', '', '', '', r.step, '', r.expected]));
  });
  return csv(rows);
}

module.exports = { toXlsx, toTestRailCsv, toXrayCsv, stepRows };
