// Finding test cases written by people, in many shapes:
//   // TC-104: title            // TC: title          // Test: title        // Scenario: title
//   // SPRIN-2046: title        // test case: title
//   + following comment lines with steps ("// 1. Click …", "// Given …", "// - Expected: …")
//   /* TC-7: title
//    * 1. Open …
//    */
// and rows of a manual test-case sheet (CSV / Excel).

const NOT_IDS = /^(TODO|NOTE|FIXME|HACK|XXX|BUG|STEP|STEPS|EXPECTED|EXPECT|GIVEN|WHEN|THEN|AND|BUT|PRECONDITION|PRECONDITIONS|DATA|TYPE|PRIORITY|DESCRIPTION|RESULT|ESLINT|TS)$/i;

// "TC-104: title" / "Test: title" / "SPRIN-2046 - title" (after the comment marker is removed)
function parseHead(s) {
  const t = String(s).trim();
  let m = t.match(/^(?:test\s*case|testcase|test|scenario|case|tc)\s*(?:[-_ #]?(\d+))?\s*[:\-–]\s*(.+)$/i);
  if (m) return { id: m[1] ? `TC-${m[1]}` : null, title: m[2].trim() };
  m = t.match(/^([A-Z][A-Z0-9]{1,9})[-_ ]?(\d+)\s*[:\-–]\s*(.+)$/);
  if (m && !NOT_IDS.test(m[1])) return { id: `${m[1]}-${m[2]}`, title: m[3].trim() };
  return parseRequest(t);
}

// Plain requests: "create test case for login", "write a playwright test to add two products to cart",
// "automate the checkout flow", "test that login fails with a wrong password".
const NOUN = '(?:playwright\\s+|e2e\\s+|ui\\s+|automation\\s+|automated\\s+|end[- ]to[- ]end\\s+|negative\\s+|positive\\s+)*(?:test\\s*cases?|testcases?|tests?|specs?|scripts?|scenarios?)';
const REQ = [
  new RegExp(`^(?:please\\s+|can you\\s+|pls\\s+)?(?:create|write|generate|add|make|build|give me|need)\\s+(?:an?\\s+|the\\s+|some\\s+|one\\s+)?(?:new\\s+)?${NOUN}\\s*(?:for|to|that|of|on|about|where|when|which|checking|:|-|–)?\\s*(.+)$`, 'i'),
  /^(?:please\s+)?automate\s+(?:the\s+)?(.+)$/i,
  /^tests?\s+(?:that|for|whether|if|the)\s+(.+)$/i,
];
function parseRequest(t) {
  if (/\bTODO\b|GhostCoder/i.test(t)) return null;
  for (const re of REQ) {
    const m = t.match(re);
    if (!m) continue;
    const title = m[1].replace(/^(?:the|a|an)\s+/i, '').replace(/[.!?]+$/, '').trim();
    if (title.length >= 3) return { id: null, title, request: true };
  }
  return null;
}

const commentBody = (line) => {
  const m = String(line).match(/^\s*(?:\/\/+|\*+\/?|\/\*+)\s?(.*)$/);
  return m ? m[1].replace(/\*\/\s*$/, '').trimEnd() : null;
};

// A detail line under a head: a step, Gherkin, a bullet, "Expected: …", "Data: …".
const DETAIL = /^\s*(\d+[.)]|[-*•]|given\b|when\b|then\b|and\b|but\b|expected\b|expect\b|result\b|steps?\b|data\b|test data\b|precondition|pre-condition|verify\b|check\b|click\b|enter\b|open\b|go to\b|navigate\b|type\b|select\b|add\b|login\b|log in\b)/i;

/**
 * Find test cases in a document's lines.
 * Returns [{ startLine, endLine, id, title, details: [...], block: bool }]
 * GhostCoder's own TC blocks (they contain `mark`) are ignored.
 */
function findCases(lines, mark = 'GhostCoder TC') {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const L = lines[i];
    // block comment: "/* TC-7: …" or "/*" then the head on the next line
    if (/^\s*\/\*/.test(L) && !/\*\/\s*$/.test(L.replace(/^\s*\/\*+/, '')) || /^\s*\/\*.*\*\/\s*$/.test(L)) {
      let end = i;
      while (end < lines.length && !/\*\//.test(lines[end])) end++;
      const chunk = lines.slice(i, end + 1);
      if (chunk.join('\n').includes(mark)) { i = end; continue; }
      const bodies = chunk.map(commentBody).filter((b) => b !== null).map((b) => b.trim()).filter(Boolean);
      const headIdx = bodies.findIndex((b) => parseHead(b));
      if (headIdx >= 0) {
        const h = parseHead(bodies[headIdx]);
        out.push({ startLine: i, endLine: Math.min(end, lines.length - 1), id: h.id, title: h.title, details: bodies.slice(headIdx + 1), block: true });
      }
      i = end;
      continue;
    }
    // line comments
    const body = /^\s*\/\//.test(L) ? commentBody(L) : null;
    if (body === null) continue;
    const h = parseHead(body);
    if (!h) continue;
    const details = [];
    let end = i;
    for (let j = i + 1; j < lines.length; j++) {
      const b = /^\s*\/\//.test(lines[j]) ? commentBody(lines[j]) : null;
      if (b === null || !b.trim()) break;
      if (parseHead(b)) break; // next test case
      if (!DETAIL.test(b) && details.length === 0 && b.trim().length < 3) break;
      details.push(b.trim());
      end = j;
    }
    out.push({ startLine: i, endLine: end, id: h.id, title: h.title, details, block: false });
    i = end;
  }
  return out;
}

// Free text (a selection, a pasted manual test case) → { id, title, details }
function parseFreeText(text) {
  const rows = String(text).split(/\r?\n/).map((l) => (commentBody(l) ?? l).trim()).filter(Boolean);
  if (!rows.length) return null;
  const h = parseHead(rows[0]);
  if (h) return { id: h.id, title: h.title, details: rows.slice(1) };
  // "Title" then steps
  return { id: null, title: rows[0].replace(/^(title|summary|name)\s*[:\-–]\s*/i, ''), details: rows.slice(1) };
}

// Everything the planner should read.
function caseText(c) {
  return c.details.length ? `${c.title}\nDetails written by the tester:\n${c.details.join('\n')}` : c.title;
}

// Next free TC id in a file.
function nextId(text) {
  let max = 0;
  for (const m of String(text).matchAll(/\bTC[-_ ]?(\d+)\b/gi)) max = Math.max(max, parseInt(m[1], 10));
  return `TC-${String(max + 1).padStart(3, '0')}`;
}

// ---------- manual test-case sheets ----------

function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  const s = String(text).replace(/^﻿/, '');
  const delim = (s.split('\n')[0].match(/;/g) || []).length > (s.split('\n')[0].match(/,/g) || []).length ? ';' : ',';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
      continue;
    }
    if (ch === '"') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim()));
}

const COLS = {
  id: /^(tc[\s_-]*id|test[\s_-]*case[\s_-]*id|case[\s_-]*id|id|key|issue[\s_-]*key|tc[\s_-]*no|s\.?\s*no)$/i,
  title: /^(title|summary|test[\s_-]*case([\s_-]*(name|title))?|scenario|name|test[\s_-]*name|objective)$/i,
  description: /^(description|details)$/i,
  pre: /^(pre[\s_-]*conditions?|precondition|setup)$/i,
  steps: /^((test[\s_-]*)?steps?|actions?|procedure|test[\s_-]*steps?)$/i,
  data: /^(test[\s_-]*data|data|input[\s_-]*data|inputs?)$/i,
  expected: /^(expected([\s_-]*results?)?|expected[\s_-]*outcome|result)$/i,
  type: /^(type|scenario[\s_-]*type|category)$/i,
};

// rows (first = header) → [{ id, title, details }]
function casesFromSheet(rows) {
  if (!rows.length) return [];
  const head = rows[0].map((h) => String(h || '').trim());
  const col = {};
  for (const [k, re] of Object.entries(COLS)) {
    const i = head.findIndex((h) => re.test(h));
    if (i >= 0) col[k] = i;
  }
  if (col.title === undefined) col.title = col.description !== undefined ? col.description : 0;
  const out = [];
  for (const r of rows.slice(1)) {
    const get = (k) => (col[k] !== undefined ? String(r[col[k]] ?? '').trim() : '');
    const title = get('title');
    if (!title) continue;
    const details = [];
    if (get('description') && col.description !== col.title) details.push('Description: ' + get('description').replace(/\s*\n\s*/g, ' '));
    if (get('pre')) details.push('Preconditions: ' + get('pre').replace(/\s*\n\s*/g, '; '));
    if (get('data')) details.push('Test data: ' + get('data').replace(/\s*\n\s*/g, '; '));
    if (get('steps')) details.push(...get('steps').split(/\r?\n|(?<=\.)\s+(?=\d+[.)]\s)/).map((x) => x.trim()).filter(Boolean));
    if (get('expected')) details.push(...get('expected').split(/\r?\n/).map((x) => 'Expected: ' + x.trim().replace(/^[-*•]\s*/, '')).filter((x) => x.length > 10));
    const rawId = get('id');
    out.push({ id: rawId ? (/^\d+$/.test(rawId) ? `TC-${rawId}` : rawId.replace(/\s+/g, '-')) : null, title, details });
  }
  return out;
}

module.exports = { parseRequest, parseHead, findCases, parseFreeText, caseText, nextId, parseCsv, casesFromSheet, commentBody };
