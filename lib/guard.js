// Cleans model output for test files so it follows GhostCoder's rules even when a small model doesn't:
//  - drops '@playwright/test' import lines (GhostCoder adds the import at the top after you accept)
//  - turns guessed CSS/XPath locators into TODO locators, which "Resolve dummy locators" then replaces with real ones

function describeSelector(sel) {
  let s = sel.trim();
  if (/^TODO:/.test(s)) return null;
  if (/^(\/\/|xpath=)/.test(s)) {
    const t = s.match(/(?:text\(\)|@(?:id|name|placeholder|aria-label|data-\w+))\s*=\s*['"]([^'"]+)['"]/);
    const tag = (s.match(/\/\/(\w+)/) || [])[1] || 'element';
    return [t && t[1], kindOf(tag, s)].filter(Boolean).join(' ');
  }
  const tag = (s.match(/^([a-z][a-z0-9]*)/i) || [])[1] || '';
  const attr = s.match(/\[(?:name|id|placeholder|aria-label|data-testid|data-test|data-qa|data-cy|title|value)\s*[*^$~|]?=\s*["']?([^"'\]]+)["']?\]/i);
  const id = s.match(/#([\w-]+)/);
  const cls = s.match(/\.([a-zA-Z][\w-]*)/);
  const text = s.match(/:(?:has-text|text|text-is)\(\s*["']([^"']+)["']\s*\)/) || s.match(/^text\s*=\s*["']?([^"']+)/);
  const type = s.match(/\[type\s*=\s*["']?(\w+)/i);
  let name = (text && text[1]) || (attr && attr[1]) || (id && id[1]) || (cls && cls[1]) || (type && type[1]) || '';
  name = name.replace(/[-_]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
    .replace(/\b(btn)\b/g, 'button').replace(/\b(input|field|button|link|msg)\s*$/, '').trim();
  const kind = kindOf(tag, s);
  if (!name && !kind && tag) name = tag.toLowerCase(); // bare tag like 'form'
  const out = [name, kind].filter(Boolean).join(' ').replace(/\b(\w+) \1\b/g, '$1');
  return out || null;
}

function kindOf(tag, s) {
  tag = (tag || '').toLowerCase();
  if (tag === 'button' || /type\s*=\s*["']?(submit|button)/i.test(s) || /btn|button/i.test(s)) return 'button';
  if (tag === 'a' || /link/i.test(s)) return 'link';
  if (tag === 'select') return 'dropdown';
  if (/checkbox/i.test(s)) return 'checkbox';
  if (tag === 'input' || tag === 'textarea' || /input|field/i.test(s)) return 'input';
  if (/error|alert|toast|invalid|danger|warning/i.test(s)) return 'message';
  if (/^h[1-6]$/.test(tag)) return 'heading';
  return '';
}

const LOCATOR_CALL = /(\.(?:locator|\$|\$\$|waitForSelector|click|fill|type|check|uncheck|hover|press|isVisible|textContent|innerText|selectOption)\(\s*)(['"`])((?:\\.|(?!\2).)+)\2/g;

// Small-model habits seen in practice: echoing the TC comment on every line, describe() with a page fixture,
// test.step() without await, empty steps, piles of blank lines, unclosed brackets.
function fixShape(text, task) {
  // 1) remove echoed "// TC-104: …" comments (end of line or whole line)
  const tcComment = /[ \t]*\/\/\s*(?:TC|[A-Z][A-Z0-9]+)[-_ ]?\d*\s*[:\-–][^\n]*$/gm;
  const src = text.split('\n');
  const introducesTest = (i) => {
    for (let j = i + 1; j < src.length; j++) {
      const t = src[j].trim();
      if (!t) continue;
      return /^(test|it|describe|test\.describe)(\.\w+)?\s*\(|^\/\*\*/.test(t);
    }
    return false;
  };
  text = src.map((l, i) => {
    const stripped = l.replace(tcComment, '');
    if (stripped.trim() === '' && l.trim() !== '') return introducesTest(i) ? l.replace(/[ \t]+$/, '') : null;
    return stripped.replace(/[ \t]+$/, '');
  }).filter((l) => l !== null).join('\n');
  // 2) describe('x', async ({ page }) => …  ->  test('x', async ({ page }) => …
  text = text.replace(/^([ \t]*)(?:test\.)?describe(\.(?:only|skip))?\(\s*((['"`]).*?\4)\s*,\s*async\s*\(\s*\{([^}]*)\}\s*\)\s*=>/gm,
    (m, ind, mod, title, q, fx) => `${ind}test${mod || ''}(${title}, async ({${fx}}) =>`);
  // 3) await every test.step
  text = text.replace(/^([ \t]*)(?!await\b)(test\.step\()/gm, '$1await $2');
  // 4) drop empty steps
  let prev;
  do {
    prev = text;
    text = text.replace(/^[ \t]*(?:await\s+)?test\.step\([^\n]*\{[ \t]*\n(?:[ \t]*\n)*[ \t]*\}\);?[ \t]*\n?/gm, '');
  } while (text !== prev);
  // 5) close unbalanced brackets
  const count = (re) => (text.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '').match(re) || []).length;
  let braces = count(/\{/g) - count(/\}/g);
  let parens = count(/\(/g) - count(/\)/g);
  while (braces > 0 && parens > 0) { text = text.replace(/\s*$/, '') + '\n});'; braces--; parens--; }
  while (braces > 0) { text = text.replace(/\s*$/, '') + '\n}'; braces--; }
  // 6) tidy blank lines
  return text.replace(/\n[ \t]*\n([ \t]*\n)+/g, '\n\n').replace(/\{\n\s*\n/g, '{\n').replace(/\s+$/, '');
}

function guardTestCode(text, { todoLocators = true, dropImports = true, tidy = true, task = '', known = '' } = {}) {
  if (tidy) text = fixShape(text, task);
  if (tidy) text = tidyTest(text);
  if (tidy) text = dropEmptySteps(text);
  if (dropImports) {
    // The model invents import paths (e.g. '../../utils'). GhostCoder adds the real Playwright import itself.
    text = text.replace(/^[ \t]*(import\s[^\n;]*?from\s*['"][^'"]+['"];?|import\s*['"][^'"]+['"];?|(?:const|let|var)\s*(?:\{[^}]*\}|\w+)\s*=\s*require\(\s*['"][^'"]+['"]\s*\);?)[ \t]*\r?\n?/gm, '');
  }
  if (todoLocators) {
    text = text.replace(LOCATOR_CALL, (m, call, q, sel) => {
      // page.click('#x') / page.fill('#x', v) -> page.locator('TODO: x').click() is a bigger rewrite; keep it simple:
      // only rewrite .locator()/.$()/.waitForSelector(), and page.<action>(selector, ...) selectors in place.
      if (/^(https?:|\/[\w-]*$)/.test(sel)) return m; // URLs/paths
      if (!/^(\.locator|\.\$|\.\$\$|\.waitForSelector|\.click|\.fill|\.type|\.check|\.uncheck|\.hover|\.press|\.isVisible|\.textContent|\.innerText|\.selectOption)\(/.test(call)) return m;
      if (/^\.(fill|type|press|selectOption)\(/.test(call) && !looksLikeSelector(sel)) return m; // these take values too
      if (!/^\.(locator|\$|\$\$|waitForSelector)\(/.test(call) && !looksLikeSelector(sel)) return m;
      if (known && known.includes(sel)) return m; // selector already used in this file / page objects → real
      const d = describeSelector(sel);
      return d ? `${call}${q}TODO: ${d}${q}` : m;
    });
    // page.click('TODO: x') etc. -> page.locator('TODO: x').click() so Resolve can find it
    text = text.replace(/\b(page|this\.page)\.(click|fill|type|check|uncheck|hover|press|selectOption|isVisible|textContent|innerText)\(\s*(['"`])(TODO:[^'"`]+)\3\s*(,\s*)?/g,
      (m, recv, act, q, todo, comma) => `${recv}.locator(${q}${todo}${q}).${act}(`);
  }
  return text;
}

// Turn "// Step 3: Click login" comment blocks into test.step(...) blocks, drop page/browser.close(),
// and change placeholder example.com URLs into paths (so playwright.config baseURL is used).
function tidyTest(text) {
  text = text.replace(/^[ \t]*await\s+(?:page|browser|context)\.close\(\s*\);?[ \t]*\r?\n?/gm, '');
  text = text.replace(/(\.goto\(\s*)(['"`])(?:\/?(?:path|your-?path|url|your-?url|page-?url)|<[^>'"`]*>)\2/gi, '$1$2/$2'); // copied placeholders
  text = text.replace(/(\.goto\(\s*)(['"`])https?:\/\/(?:www\.)?(?:example\.(?:com|org|net)|your-?(?:app|site|domain)\.com|localhost(?::\d+)?)(\/[^'"`]*)?\2/g,
    (m, a, q, p) => `${a}${q}${p || '/'}${q}`);
  const lines = text.split('\n');
  const out = [];
  let STEP = /^([ \t]*)\/\/\s*(?:Step\s*\d+\s*[:.)-]\s*|\d+[.)]\s+)(.+?)\s*$/i;
  // Plain comments ("// Click the login button") also become steps when the model wrote no steps at all.
  const plain = /^([ \t]+)\/\/\s*((?!TODO\b|eslint|@ts-|prettier|NOTE\b)[A-Za-z].{2,}?)\s*$/;
  if (!/test\.step\(/.test(text) && !lines.some((l) => STEP.test(l)) && lines.filter((l) => plain.test(l)).length >= 2) STEP = plain;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(STEP);
    if (!m) { out.push(lines[i]); continue; }
    const indent = m[1];
    const body = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const l = lines[j];
      if (STEP.test(l)) break;
      if (l.trim() && (l.length - l.trimStart().length) < indent.length) break; // closing brace of the test
      body.push(l);
    }
    while (body.length && !body[body.length - 1].trim()) body.pop();
    const stmts = body.filter((l) => l.trim());
    if (!stmts.length) { i = j - 1; continue; } // empty step (e.g. "Close the browser" after removal)
    const name = m[2].replace(/\.$/, '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    out.push(`${indent}await test.step('${name}', async () => {`);
    body.forEach((l) => out.push(l.trim() ? '  ' + l : l));
    out.push(`${indent}});`);
    // keep one blank line between steps
    if (j < lines.length && STEP.test(lines[j])) out.push('');
    i = j - 1;
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n[ \t]*\n([ \t]*\}\);?[ \t]*(\n|$))/g, '\n$1');
}

function dropEmptySteps(text) {
  let prev;
  do {
    prev = text;
    text = text.replace(/^[ \t]*(?:await\s+)?test\.step\([^\n]*\{[ \t]*\n(?:[ \t]*(?:\/\/[^\n]*)?\n)*[ \t]*\}\);?[ \t]*\n?/gm, '');
  } while (text !== prev);
  return text.replace(/\n[ \t]*\n([ \t]*\}\);?[ \t]*(\n|$))/g, '\n$1');
}

function looksLikeSelector(s) {
  return /^(#|\.|\[|\/\/|xpath=|css=|text=)/.test(s) || /^[a-z][a-z0-9]*(\[|\.|#|:|\s*>)/i.test(s) || /^(input|button|select|textarea|form|a|div|span|label|h[1-6])$/i.test(s);
}

module.exports = { guardTestCode, describeSelector, tidyTest, fixShape, dropEmptySteps };
