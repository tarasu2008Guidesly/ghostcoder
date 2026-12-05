// Plan-first test writing:
//   1. the model turns the test case into a structured plan (JSON) — an easier job for small models
//   2. GhostCoder checks the plan (counts like "two products", a final check, no invented error steps)
//   3. code is generated from the plan WITHOUT the model: always valid, exactly one test.step per plan step
// The plan is kept as plain-English steps, which can be edited and turned back into code ("Rebuild from steps").

const ACTIONS = ['open', 'fill', 'click', 'select', 'check', 'uncheck', 'press', 'hover',
  'expectVisible', 'expectHidden', 'expectText', 'expectContains', 'expectUrl', 'expectTitle', 'expectCount',
  'expectAccessible', 'expectScreenshot'];

const ACTION_ALIASES = {
  navigate: 'open', goto: 'open', visit: 'open', go: 'open', load: 'open', launch: 'open',
  type: 'fill', enter: 'fill', input: 'fill', set: 'fill', write: 'fill',
  tap: 'click', press_button: 'click', submit: 'click', add: 'click', choose: 'select', pick: 'select',
  tick: 'check', untick: 'uncheck', mouseover: 'hover',
  assertvisible: 'expectVisible', verifyvisible: 'expectVisible', visible: 'expectVisible', expect: 'expectVisible', verify: 'expectVisible', assert: 'expectVisible', see: 'expectVisible',
  hidden: 'expectHidden', notvisible: 'expectHidden', expectnotvisible: 'expectHidden',
  text: 'expectText', hastext: 'expectText', equals: 'expectText', expecttext: 'expectText', verifytext: 'expectText',
  contains: 'expectContains', containstext: 'expectContains', expectcontains: 'expectContains',
  url: 'expectUrl', expecturl: 'expectUrl', verifyurl: 'expectUrl', title: 'expectTitle', expecttitle: 'expectTitle',
  count: 'expectCount', expectcount: 'expectCount',
  accessibility: 'expectAccessible', ay: 'expectAccessible', a11y: 'expectAccessible', axe: 'expectAccessible', expectaccessibility: 'expectAccessible',
  screenshot: 'expectScreenshot', visual: 'expectScreenshot', snapshot: 'expectScreenshot', expectvisual: 'expectScreenshot',
};

// ---------- 1. prompt for the model ----------

function planPrompt(tc, { startUrl, knownTargets = [] } = {}) {
  const example = {
    title: 'login fails with wrong password',
    type: 'Negative',
    description: 'A user with a wrong password must not get in. The login page shows an error and stays on the login page.',
    preconditions: ['User is on the login page'],
    steps: [
      { action: 'open', target: '', value: startUrl || '/' },
      { action: 'fill', target: 'username input', value: 'standard_user' },
      { action: 'fill', target: 'password input', value: 'wrong_password' },
      { action: 'click', target: 'login button', value: '' },
      { action: 'expectContains', target: 'error message', value: 'do not match' },
    ],
  };
  const example2 = {
    title: 'add two products to the cart',
    type: 'Happy',
    description: 'A logged-in user adds two products and the cart shows 2.',
    preconditions: ['User is logged in'],
    steps: [
      { action: 'click', target: 'first product add to cart button', value: '' },
      { action: 'click', target: 'second product add to cart button', value: '' },
      { action: 'expectText', target: 'cart badge', value: '2' },
    ],
  };
  return [
    'You are a senior QA engineer. Turn the manual test case below into a precise, executable plan for a web UI test.',
    'Reply with JSON only, in this exact shape:',
    '{"title": string, "type": "Happy"|"Negative"|"Boundary", "description": "2-3 sentences", "preconditions": [string], "steps": [{"action": string, "target": string, "value": string}]}',
    `Allowed actions: ${ACTIONS.join(', ')}.`,
    'Rules:',
    '- One action per step, in the order a real user does them. The first step is "open".',
    '- Do exactly what the test case asks — no extra steps, no closing the browser, no error checks unless the test case is about an error.',
    '- Numbers matter: "two products" means two separate steps ("first product …", "second product …"); "three items" means three.',
    '- Use the data written in the test case (usernames, passwords, text). For a login that should PASS on saucedemo-like demo sites use the demo values given.',
    '- "target" is a short name of the element as a user sees it: "username input", "login button", "cart badge". No CSS or XPath.',
    '- Finish with at least one expect… step that proves the test case passed (expectText / expectContains / expectUrl / expectVisible / expectCount).',
    '- Use expectAccessible only when the test case asks for accessibility, expectScreenshot only when it asks for a visual / screenshot check.',
    knownTargets.length ? `- Prefer these existing element names when they fit: ${knownTargets.slice(0, 30).join(', ')}.` : '',
    '',
    'Example 1 test case: "login fails with wrong password"',
    JSON.stringify(example),
    'Example 2 test case: "add two products to the cart"',
    JSON.stringify(example2),
    '',
    `Start URL: ${startUrl || 'unknown (use "/")'}`,
    `Test case: "${tc.replace(/"/g, "'")}"`,
    'JSON:',
  ].filter((l) => l !== '').join('\n');
}

// ---------- 2. read + check the model's plan ----------

function parseJsonLoose(raw) {
  if (!raw) return null;
  let s = String(raw).trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b < a) return null;
  s = s.slice(a, b + 1);
  try { return JSON.parse(s); } catch { /* try light repair */ }
  try { return JSON.parse(s.replace(/,\s*([}\]])/g, '$1').replace(/'/g, '"')); } catch { return null; }
}

function normAction(a, step) {
  let k = String(a || '').replace(/[^a-z]/gi, '').toLowerCase();
  const exact = ACTIONS.find((x) => x.toLowerCase() === k);
  if (exact) return exact;
  if (ACTION_ALIASES[k]) {
    let act = ACTION_ALIASES[k];
    // "verify X" with a value → text check
    if (act === 'expectVisible' && step && step.value && String(step.value).trim()) act = 'expectContains';
    return act;
  }
  if (/^(verify|assert|check|expect|should|validate)/.test(k)) return step && step.value ? 'expectContains' : 'expectVisible';
  return null;
}

const NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, both: 2, couple: 2 };
const ORD = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'];

// "two products" / "3 items" in the test case
function countsIn(tc) {
  const out = [];
  for (const m of String(tc).toLowerCase().matchAll(/\b(one|two|three|four|five|six|both|couple of|[1-6])\s+(?:different\s+|more\s+)?([a-z]+?)s?\b/g)) {
    const n = NUM[m[1].replace(' of', '')] || 0;
    const noun = m[2];
    if (n >= 2 && !/^(time|minute|second|hour|day|step|digit|char|character|letter|word|attempt)$/.test(noun)) out.push({ n, noun });
  }
  return out;
}

const nounRe = (noun) => new RegExp(`\\b(${noun}|${noun}s|item|items|product|products)\\b`, 'i');

function normalize(raw, tc, { startUrl, title: titleOverride } = {}) {
  const j = typeof raw === 'string' ? parseJsonLoose(raw) : raw;
  if (!j || !Array.isArray(j.steps)) return null;
  const notes = [];
  let steps = j.steps
    .map((st) => {
      if (!st || typeof st !== 'object') return null;
      let action = normAction(st.action || st.type || st.do, st);
      if (!action) return null;
      const tgt = String(st.target || st.element || st.locator || '');
      // "check the error message" means verify, not tick a checkbox
      if ((action === 'check' || action === 'uncheck') && !/checkbox|check box|tick|toggle|switch|remember|agree|accept|terms|option|radio/i.test(tgt)) {
        action = st.value ? 'expectContains' : action === 'uncheck' ? 'expectHidden' : 'expectVisible';
      }
      return {
        action,
        target: String(st.target || st.element || st.locator || '').replace(/^(the|a|an)\s+/i, '').replace(/['"`]/g, '').trim().slice(0, 60),
        value: st.value === undefined || st.value === null ? '' : String(st.value),
      };
    })
    .filter(Boolean)
    .filter((st) => ['open', 'expectUrl', 'expectTitle', 'expectAccessible', 'expectScreenshot'].includes(st.action) || st.target);

  // open first; a relative or placeholder path can't run without baseURL → the known start URL
  if (!steps.length || steps[0].action !== 'open') steps.unshift({ action: 'open', target: '', value: startUrl || '/' });
  if (startUrl && (!/^https?:/i.test(steps[0].value) || /example\.com|your-?(site|app|domain)/i.test(steps[0].value))) steps[0].value = startUrl;
  // sorting / filtering only when the test case talks about it
  if (!/sort|filter|order by|dropdown|price \(|low to high|high to low|a to z|z to a/i.test(tc)) {
    const before = steps.length;
    steps = steps.filter((st) => !/sort|filter|dropdown|order by/i.test(st.target));
    if (steps.length < before) notes.push('removed a sort/filter step the test case did not ask for');
  }
  // no "close browser", no duplicate consecutive steps
  steps = steps.filter((st) => !/close|quit|exit/i.test(st.target + ' ' + st.value) || st.action.startsWith('expect'));
  steps = steps.filter((st, i) => !(i > 0 && JSON.stringify(st) === JSON.stringify(steps[i - 1])));
  // error checks the TC never asked for
  if (!/error|fail|invalid|wrong|incorrect|locked|empty|missing|required|denied/i.test(tc)) {
    const before = steps.length;
    steps = steps.filter((st) => !(st.action.startsWith('expect') && /error|invalid/i.test(st.target) && st.action !== 'expectHidden'));
    if (steps.length < before) notes.push('removed an error check the test case did not ask for');
  }

  // counts: "two products" → two separate steps
  for (const { n, noun } of countsIn(tc)) {
    const re = nounRe(noun);
    const acts = steps.filter((st) => /^(click|check|fill|select)$/.test(st.action) && re.test(st.target));
    if (acts.length && acts.length < n) {
      const last = acts[acts.length - 1];
      const idx = steps.lastIndexOf(last);
      const base = last.target.replace(/\b(first|second|third|fourth|fifth|1st|2nd|3rd|another|next|other)\b\s*/gi, '').trim();
      // give the existing ones ordinals, then add the missing ones right after the last
      acts.forEach((st, i) => { st.target = `${ORD[i]} ${base}`; });
      const extra = [];
      for (let i = acts.length; i < n; i++) extra.push({ ...last, target: `${ORD[i]} ${base}` });
      steps.splice(idx + 1, 0, ...extra);
      notes.push(`"${n} ${noun}s" in the test case → ${n} steps`);
    } else if (!acts.length && n >= 2 && /add|click|select|open|choose|pick/i.test(tc)) {
      // nothing at all for the counted thing: add n clicks before the final checks
      const at = steps.findIndex((st) => st.action.startsWith('expect'));
      const add = [];
      const verb = /add.*cart|cart/i.test(tc) ? `${noun} add to cart button` : noun;
      for (let i = 0; i < n; i++) add.push({ action: 'click', target: `${ORD[i]} ${verb}`, value: '' });
      steps.splice(at < 0 ? steps.length : at, 0, ...add);
      notes.push(`added ${n} "${noun}" steps the plan was missing`);
    }
  }
  // "add to cart" with N products and no cart check → check the badge
 if (/\badd(ed|s)?\b[^.]*?\b(to|in|into)\s+(the\s+|a\s+)?(cart|basket|bag)\b|add to cart/i.test(tc) && !steps.some((st) => st.action.startsWith('expect') && /cart/i.test(st.target))) {
    const n = (countsIn(tc).find((c) => /product|item/.test(c.noun)) || {}).n;
    if (n) { steps.push({ action: 'expectText', target: 'cart badge', value: String(n) }); notes.push('added a cart badge check'); }
  }
  if (!steps.some((st) => st.action.startsWith('expect'))) notes.push('no check found — add an expect step');

  const title = String(titleOverride || String(tc || '').split('\n')[0] || j.title || '').replace(/^(TC[-_ ]?\d+\s*[:\-–]\s*)/i, '').trim();
  const tl = title.toLowerCase();
  const type = /\b(pass|passes|success|successful|valid|correct)\b/.test(tl) && !/\b(invalid|incorrect|wrong)\b/.test(tl) ? 'Happy'
    : /\b(fail|fails|invalid|wrong|incorrect|error|empty|without|missing|denied|locked|cannot|blank)\b/.test(tl) ? 'Negative'
    : /\b(max|min|maximum|minimum|limit|length|boundary)\b/.test(tl) ? 'Boundary'
    : (['Happy', 'Negative', 'Boundary'].includes(j.type) ? j.type : 'Happy');
  let description = String(j.description || '').trim();
  if (description.length < 20) description = `Verifies that ${title.charAt(0).toLowerCase() + title.slice(1)}.`;
  let pre = Array.isArray(j.preconditions) ? j.preconditions.map(String).filter((p) => p.trim().length > 3).slice(0, 5) : [];
  const open = steps.find((st) => st.action === 'open');
  if (!pre.length && open && open.value) pre = [`User can open ${open.value}`];
  return { title, type, description, preconditions: pre, steps, notes };
}

// ---------- 3. plain-English steps (editable) ----------

function sentence(st) {
  const t = st.target;
  const v = st.value;
  switch (st.action) {
    case 'open': return `Open ${v || '/'}`;
    case 'fill': return `Enter "${v}" in the ${t}`;
    case 'click': return `Click the ${t}`;
    case 'select': return `Select "${v}" in the ${t}`;
    case 'check': return `Check the ${t}`;
    case 'uncheck': return `Uncheck the ${t}`;
    case 'press': return `Press ${v || 'Enter'} in the ${t}`;
    case 'hover': return `Hover over the ${t}`;
    case 'expectVisible': return `Verify the ${t} is visible`;
    case 'expectHidden': return `Verify the ${t} is not visible`;
    case 'expectText': return `Verify the ${t} shows "${v}"`;
    case 'expectContains': return `Verify the ${t} contains "${v}"`;
    case 'expectUrl': return `Verify the page URL contains "${v}"`;
    case 'expectTitle': return `Verify the page title is "${v}"`;
    case 'expectCount': return `Verify there are ${v} ${t}`;
    case 'expectAccessible': return 'Verify the page has no accessibility violations';
    case 'expectScreenshot': return 'Verify the page matches the saved screenshot';
    default: return `${st.action} ${t} ${v}`.trim();
  }
}

// Read an edited sentence back into a step (lenient).
function parseSentence(line) {
  let s = String(line).trim().replace(/^\d+[.)]\s*/, '').replace(/^[-*•]\s*/, '').replace(/\.$/, '').trim();
  const q = '["“”\'`]';
  const val = `${q}(.*?)${q}`;
  const tgt = '(?:the\\s+)?(.+?)';
  const R = (re) => s.match(new RegExp('^' + re + '$', 'i'));
  let m;
  if ((m = R(`(?:open|go to|navigate to|visit)\\s+(.+)`))) return { action: 'open', target: '', value: m[1].replace(/^["']|["']$/g, '') };
  if ((m = R(`(?:enter|type|fill(?: in)?|input)\\s+${val}\\s+(?:in|into|on)\\s+${tgt}`))) return { action: 'fill', target: m[2], value: m[1] };
  if ((m = R(`(?:select|choose|pick)\\s+${val}\\s+(?:in|from|on)\\s+${tgt}`))) return { action: 'select', target: m[2], value: m[1] };
  if ((m = R(`press\\s+(\\w+)\\s+(?:in|on)\\s+${tgt}`))) return { action: 'press', target: m[2], value: m[1] };
  if ((m = R(`(?:uncheck|untick)\\s+${tgt}`))) return { action: 'uncheck', target: m[1], value: '' };
  if ((m = R(`(?:check|tick)\\s+${tgt}`)) && !/^check (that|if|whether)/i.test(s)) return { action: 'check', target: m[1], value: '' };
  if ((m = R(`hover(?: over)?\\s+${tgt}`))) return { action: 'hover', target: m[1], value: '' };
  if ((m = R(`(?:click|tap)(?: on)?\\s+${tgt}`))) return { action: 'click', target: m[1], value: '' };
  // checks: "Verify the X shows "Y"" or the translator's "The X shows "Y""
  const v = s.replace(/^(?:verify|check|assert|expect|ensure)\s+(?:that\s+)?/i, '');
  const R2 = (re) => v.match(new RegExp('^' + re + '$', 'i'));
  if (/^(?:the\s+)?page has no accessibility (?:violations|issues|errors)$/i.test(v)) return { action: 'expectAccessible', target: '', value: '' };
  if (/^(?:the\s+)?page (?:matches|looks like) the (?:saved )?screenshot$/i.test(v)) return { action: 'expectScreenshot', target: '', value: '' };
  if ((m = R2(`(?:the\\s+)?page url (?:contains|is|matches|includes)\\s+(.+)`))) return { action: 'expectUrl', target: '', value: m[1].replace(/^["']|["']$/g, '').replace(/^\/|\/$/g, '') };
  if ((m = R2(`(?:the\\s+)?page title (?:is|shows)\\s+${val}`))) return { action: 'expectTitle', target: '', value: m[1] };
  if ((m = R2(`there (?:are|is)\\s+(\\d+)\\s+${tgt}`))) return { action: 'expectCount', target: m[2], value: m[1] };
  if ((m = R2(`${tgt}\\s+(?:shows|has text|equals|is)\\s+${val}`))) return { action: 'expectText', target: m[1], value: m[2] };
  if ((m = R2(`${tgt}\\s+(?:contains|includes)\\s+${val}`))) return { action: 'expectContains', target: m[1], value: m[2] };
  if ((m = R2(`${tgt}\\s+is (?:not visible|hidden|gone)`))) return { action: 'expectHidden', target: m[1], value: '' };
  if ((m = R2(`${tgt}\\s+(?:is visible|is shown|is displayed|appears)`))) return { action: 'expectVisible', target: m[1], value: '' };
  return null;
}

// ---------- 4. code from the plan (no model involved) ----------

const jq = (s) => "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
// "$APP_PASSWORD" / "env:APP_PASSWORD" → read from the environment at run time (secrets never in code).
const valCode = (v) => { const m = /^\s*(?:\$|env:)\{?([A-Z_][A-Z0-9_]*)\}?\s*$/.exec(String(v)); return m ? `process.env.${m[1]} ?? ''` : jq(v); };
const reEsc = (s) => String(s).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

function toCode(plan, { known = {}, indent = '' } = {}) {
  const I = indent;
  const loc = (t) => `page.${known[t] || `locator(${jq('TODO: ' + t)})`}`;
  const L = [];
  L.push(`${I}test(${jq(plan.title)}, async ({ page }) => {`);
  plan.steps.forEach((st, i) => {
    let line;
    switch (st.action) {
      case 'open': line = `await page.goto(${jq(st.value || '/')});`; break;
      case 'fill': line = `await ${loc(st.target)}.fill(${valCode(st.value)});`; break;
      case 'click': line = `await ${loc(st.target)}.click();`; break;
      case 'select': line = `await ${loc(st.target)}.selectOption(${jq(st.value)});`; break;
      case 'check': line = `await ${loc(st.target)}.check();`; break;
      case 'uncheck': line = `await ${loc(st.target)}.uncheck();`; break;
      case 'press': line = `await ${loc(st.target)}.press(${jq(st.value || 'Enter')});`; break;
      case 'hover': line = `await ${loc(st.target)}.hover();`; break;
      case 'expectVisible': line = `await expect(${loc(st.target)}).toBeVisible();`; break;
      case 'expectHidden': line = `await expect(${loc(st.target)}).toBeHidden();`; break;
      case 'expectText': line = `await expect(${loc(st.target)}).toHaveText(${jq(st.value)});`; break;
      case 'expectContains': line = `await expect(${loc(st.target)}).toContainText(${jq(st.value)});`; break;
      case 'expectUrl': line = `await expect(page).toHaveURL(/${reEsc(st.value)}/);`; break;
      case 'expectTitle': line = `await expect(page).toHaveTitle(${jq(st.value)});`; break;
      case 'expectCount': line = `await expect(${loc(st.target)}).toHaveCount(${parseInt(st.value, 10) || 0});`; break;
      case 'expectAccessible': line = `const a11y = await new AxeBuilder({ page }).analyze();\n${I}    expect(a11y.violations).toEqual([]);`; break;
      case 'expectScreenshot': line = `await expect(page).toHaveScreenshot();`; break;
      default: return;
    }
    if (i > 0) L.push('');
    L.push(`${I}  await test.step(${jq(sentence(st))}, async () => {`, `${I}    ${line}`, `${I}  });`);
  });
  L.push(`${I}});`);
  return L.join('\n');
}

// Plain-English TC block for the plan (kept as the reference above the test).
function planBlock(plan, { id, mark }) {
  const acts = plan.steps.filter((st) => !st.action.startsWith('expect'));
  const checks = plan.steps.filter((st) => st.action.startsWith('expect'));
  const data = plan.steps.filter((st) => /^(fill|select)$/.test(st.action)).map((st) => `${st.target}: "${st.value}"`);
  const type = plan.type || 'Happy';
  const L = (s = '') => (' * ' + s).replace(/\s+$/, '');
  return [
    '/**',
    L(`${id}: ${plan.title}`),
    L(`Type: ${type} | Priority: ${type === 'Happy' ? 'L0' : 'L1'} | Automated: Yes`),
    L(`Description: ${plan.description || 'Verifies that ' + plan.title + '.'}`),
    L('Preconditions:'),
    ...(plan.preconditions.length ? plan.preconditions : ['User can open the application.']).map((p) => L(`  - ${p}`)),
    L('Test data:'),
    ...(data.length ? data : ['None']).map((d) => L(`  - ${d}`)),
    L('Steps:'),
    ...acts.map((st, i) => L(`  ${i + 1}. ${sentence(st)}.`)),
    L('Expected result:'),
    ...(checks.length ? checks : [{ action: 'note' }]).map((st) => L(`  - ${st.action === 'note' ? '(no check — add one)' : sentence(st).replace(/^Verify /, '') + '.'}`)),
    L(`(${mark} — edit the Steps/Expected lines and click "↻ Rebuild from steps" to regenerate the code)`),
    ' */',
  ].join('\n');
}

// Edited TC block → plan (for "Rebuild from steps").
function planFromBlock(blockText, title) {
  const lines = blockText.split('\n').map((l) => l.replace(/^\s*\/?\*+\/?\s?/, '').replace(/\s*\*\/\s*$/, ''));
  const grab = (name) => {
    const i = lines.findIndex((l) => l.trim().toLowerCase() === name.toLowerCase() + ':');
    if (i < 0) return [];
    const out = [];
    for (let j = i + 1; j < lines.length; j++) {
      const t = lines[j].trim();
      if (!t || /^[A-Z][\w ]+:$/.test(t) || t.startsWith('(')) break;
      out.push(t);
    }
    return out;
  };
  const steps = [];
  const failed = [];
  for (const l of grab('Steps')) { const st = parseSentence(l); if (st) steps.push(st); else failed.push(l); }
  for (const l of grab('Expected result')) {
    const t = l.replace(/^[-*•]\s*/, '');
    if (/^\(no check/i.test(t)) continue;
    const st = parseSentence(/^verify/i.test(t) ? t : 'Verify ' + t);
    if (st) steps.push(st); else failed.push(l);
  }
  const desc = (lines.find((l) => /^Description:/.test(l.trim())) || '').replace(/^\s*Description:\s*/, '');
  const pre = grab('Preconditions').map((l) => l.replace(/^[-*•]\s*/, ''));
  const meta = lines.find((l) => /^Type:/.test(l.trim())) || '';
  const type = (meta.match(/Type:\s*(\w+)/) || [])[1] || null;
  return { title, type, description: desc, preconditions: pre, steps, failed, notes: [] };
}

// Steps the tester already wrote clearly ("1. Click the login button", "Expected: the cart badge shows 2")
// → a plan without asking the model. Returns null when the lines are free-form.
function planFromDetails(title, details, { startUrl } = {}) {
  const steps = [];
  let unread = 0;
  for (let line of details) {
    let l = line.replace(/^\s*(\d+[.)]|[-*•])\s*/, '').replace(/^(given|when|then|and|but)\s+/i, '').trim();
    if (!l || /^(steps?|test steps?|preconditions?|description)\s*:?\s*$/i.test(l)) continue;
    if (/^(preconditions?|description|test data|data)\s*:/i.test(l)) continue; // context, not an action
    const exp = l.match(/^(?:expected(?: result)?|result|expect)\s*:\s*(.+)$/i);
    const st = exp ? parseSentence(/^verify/i.test(exp[1]) ? exp[1] : 'Verify ' + exp[1]) : parseSentence(l);
    if (st) steps.push(st); else unread++;
  }
  if (steps.length < 2 || unread > Math.max(1, steps.length / 3)) return null;
  if (steps[0].action !== 'open') steps.unshift({ action: 'open', target: '', value: startUrl || '/' });
  else if (startUrl && !/^https?:/i.test(steps[0].value)) steps[0].value = startUrl;
  return { steps, unread };
}

// Negative / boundary siblings of a plan (deterministic, editable afterwards).
function variants(plan) {
  const steps = plan.steps;
  const fills = steps.map((st, i) => ({ st, i })).filter((x) => x.st.action === 'fill');
  if (!fills.length) return [];
  const lastFill = fills[fills.length - 1].i;
  const submitIdx = steps.findIndex((st, i) => i > lastFill && st.action === 'click');
  const upto = submitIdx >= 0 ? submitIdx : lastFill;
  const base = steps.slice(0, upto + 1);
  const errorCheck = { action: 'expectVisible', target: 'error message', value: '' };
  const stay = steps[0] && steps[0].action === 'open' && /^https?:/.test(steps[0].value) ? [] : [];
  const out = [];
  const mk = (title, type, change) => {
    const s2 = base.map((st, i) => (change[i] ? { ...st, ...change[i] } : { ...st }));
    out.push({ title, type, description: `${type} case of "${plan.title}".`, preconditions: plan.preconditions || [], steps: [...s2, errorCheck, ...stay], notes: [] });
  };
  const pass = fills.find((f) => /pass|pwd|pin|otp|secret/i.test(f.st.target));
  if (pass) mk(`${plan.title} — wrong ${pass.st.target.replace(/ (input|field|box)$/, '')}`, 'Negative', { [pass.i]: { value: 'wrong_' + (pass.st.value || 'value').slice(0, 20) } });
  for (const f of fills) {
    const name = f.st.target.replace(/ (input|field|box)$/, '');
    mk(`${plan.title} — empty ${name}`, 'Negative', { [f.i]: { value: '' } });
  }
  for (const f of fills) {
    if (/pass|pwd|pin|otp/i.test(f.st.target)) continue;
    const name = f.st.target.replace(/ (input|field|box)$/, '');
    mk(`${plan.title} — ${name} too long (256 characters)`, 'Boundary', { [f.i]: { value: 'a'.repeat(256) } });
  }
  return out;
}

module.exports = { variants, planFromDetails, planPrompt, normalize, parseJsonLoose, sentence, parseSentence, toCode, planBlock, planFromBlock, countsIn, ACTIONS };
