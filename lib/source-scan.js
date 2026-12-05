// Reads frontend source (JSX/TSX/Vue/HTML/Svelte) to find test IDs, labels, validation rules,
// and error messages that may not be visible on the live page yet.

const { q } = require('./locators');

const TESTID_ATTRS = ['data-testid', 'data-test-id', 'data-test', 'data-qa', 'data-cy'];
const TAG_RE = /<(input|button|textarea|select|a|form|div|span|p|li|section|label|[A-Z][\w.]*)\b((?:[^>"'{}]|"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\})*?)\/?>/g;
const ATTR_RE = /([\w:.@-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*(?:"([^"]*)"|'([^']*)'|`([^`$]*)`|([^{}]*))\s*\}))?/g;
const MSG_RE = /(?:error|Error|message|Message|toast(?:\.\w+)?|alert|setError|helperText|\.(?:min|max|email|required|matches|regex|length))\s*[(:=,]\s*(?:[\w$.]+\s*,\s*)?(['"`])([^'"`$\n]{4,90})\1/g;

function parseAttrs(s) {
  const attrs = {};
  let m;
  ATTR_RE.lastIndex = 0;
  while ((m = ATTR_RE.exec(s))) {
    const key = m[1];
    const val = m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? (m[7] !== undefined ? m[7].trim() : true);
    attrs[key] = val;
  }
  return attrs;
}

function lineOf(text, idx) {
  return text.slice(0, idx).split('\n').length;
}

function scanText(text, file) {
  const elements = [];
  const messages = [];
  let m;
  TAG_RE.lastIndex = 0;
  while ((m = TAG_RE.exec(text))) {
    const tag = m[1];
    const attrs = parseAttrs(m[2] || '');
    let testIdAttr = null, testId = null;
    for (const a of TESTID_ATTRS) if (typeof attrs[a] === 'string') { testIdAttr = a; testId = attrs[a]; break; }
    const lower = tag.toLowerCase();
    const isControl = ['input', 'button', 'textarea', 'select', 'a'].includes(lower);
    const ariaLabel = typeof attrs['aria-label'] === 'string' ? attrs['aria-label'] : null;
    if (!testId && !isControl && !ariaLabel) continue;

    // Inner text for buttons/links: text up to the closing tag, if simple.
    let text2 = null;
    if (['button', 'a'].includes(lower) || /Button|Link/.test(tag)) {
      const rest = text.slice(TAG_RE.lastIndex, TAG_RE.lastIndex + 200);
      const tm = rest.match(/^\s*([^<{}]{1,60}?)\s*</);
      if (tm) text2 = tm[1].trim();
    }
    const num = (v) => (v !== undefined && /^\d+$/.test(String(v)) ? Number(v) : null);
    elements.push({
      source: 'code',
      file,
      line: lineOf(text, m.index),
      tag: lower,
      type: typeof attrs.type === 'string' ? attrs.type : null,
      testIdAttr,
      testId,
      nameAttr: typeof attrs.name === 'string' ? attrs.name : null,
      ariaLabel,
      placeholder: typeof attrs.placeholder === 'string' ? attrs.placeholder : null,
      text: text2,
      required: attrs.required === true || attrs.required === 'true' || attrs.required === '',
      minLength: num(attrs.minLength ?? attrs.minlength),
      maxLength: num(attrs.maxLength ?? attrs.maxlength),
      pattern: typeof attrs.pattern === 'string' ? attrs.pattern : null,
    });
  }
  MSG_RE.lastIndex = 0;
  while ((m = MSG_RE.exec(text))) {
    const msg = m[2].trim();
    if (/^[\w-]+$/.test(msg) && !/\s/.test(msg)) continue; // skip identifiers like 'email'
    messages.push({ source: 'code', file, line: lineOf(text, m.index), text: msg });
  }
  return { elements, messages };
}

// Code-only locator (cannot be verified until seen live).
function codeLocator(el) {
  if (el.testId) {
    return el.testIdAttr === 'data-testid'
      ? `getByTestId(${q(el.testId)})`
      : `locator(${q(`[${el.testIdAttr}="${el.testId}"]`)})`;
  }
  if (el.ariaLabel) return `getByLabel(${q(el.ariaLabel)})`;
  if (el.text && (el.tag === 'button' || el.tag === 'a')) return `getByRole(${q(el.tag === 'a' ? 'link' : 'button')}, { name: ${q(el.text)} })`;
  if (el.placeholder) return `getByPlaceholder(${q(el.placeholder)})`;
  if (el.nameAttr) return `locator(${q(`${el.tag}[name="${el.nameAttr}"]`)})`;
  return null;
}

// Merge code findings into live elements. Returns the combined list with a confidence level.
function merge(liveElements, scan) {
  const all = liveElements.map((e) => ({ ...e, confidence: e.locator.verified ? 'live' : 'unverified' }));
  for (const ce of scan.elements) {
    const match = all.find(
      (le) =>
        le.source === 'live' &&
        ((ce.testId && le.testId === ce.testId) ||
          (ce.nameAttr && le.nameAttr === ce.nameAttr) ||
          (ce.placeholder && le.placeholder === ce.placeholder) ||
          (ce.ariaLabel && le.name === ce.ariaLabel))
    );
    if (match) {
      if (match.confidence === 'live') match.confidence = 'live+code';
      match.required = match.required || ce.required;
      match.minLength = match.minLength || ce.minLength;
      match.maxLength = match.maxLength || ce.maxLength;
      match.pattern = match.pattern || ce.pattern;
      match.codeRef = `${ce.file}:${ce.line}`;
      continue;
    }
    const code = codeLocator(ce);
    if (!code || all.some((e) => e.locator.code === code)) continue;
    all.push({
      ...ce,
      role: ce.tag === 'button' ? 'button' : ce.tag === 'a' ? 'link' : ['input', 'textarea'].includes(ce.tag) ? 'textbox' : null,
      name: ce.ariaLabel || ce.text || ce.placeholder || ce.nameAttr || ce.testId,
      locator: { code, strategy: 'code', verified: false },
      confidence: 'code',
      codeRef: `${ce.file}:${ce.line}`,
    });
  }
  const seenMsg = new Set();
  for (const msg of scan.messages) {
    if (seenMsg.has(msg.text)) continue;
    seenMsg.add(msg.text);
    const code = `getByText(${q(msg.text)})`;
    if (all.some((e) => e.locator.code === code || (e.text && e.text === msg.text))) continue;
    all.push({
      source: 'code', role: 'alert', name: msg.text, text: msg.text,
      locator: { code, strategy: 'text', verified: false },
      confidence: 'code', codeRef: `${msg.file}:${msg.line}`,
    });
  }
  return all;
}

module.exports = { scanText, merge, codeLocator };
