// Finds dummy locators like page.locator('TODO: email input') and matches them to captured elements.

const TODO_RE = /\.locator\(\s*(['"`])TODO:\s*(.+?)\1\s*\)/g;

const ROLE_WORDS = {
  textbox: ['input', 'field', 'textbox', 'box', 'textarea', 'text'],
  button: ['button', 'btn'],
  link: ['link', 'anchor', 'href'],
  checkbox: ['checkbox', 'check', 'tick', 'toggle'],
  radio: ['radio', 'option'],
  combobox: ['dropdown', 'select', 'combo', 'combobox', 'picker'],
  alert: ['error', 'alert', 'message', 'toast', 'warning', 'validation', 'notification', 'banner'],
  heading: ['heading', 'title', 'header', 'h1'],
};

const SYNONYMS = [
  ['email', 'mail', 'e-mail'],
  ['password', 'pass', 'pwd', 'passcode'],
  ['username', 'user', 'userid', 'login'],
  ['signin', 'login', 'logon'],
  ['signup', 'register', 'registration', 'create'],
  ['submit', 'send', 'continue', 'next', 'save', 'confirm'],
  ['forgot', 'reset', 'recover'],
  ['phone', 'mobile', 'tel'],
  ['search', 'find', 'query'],
  ['remember', 'keep', 'stay'],
  ['product', 'products', 'item', 'items', 'inventory'],
  ['cart', 'basket', 'bag'],
];

const STOP = new Set(['the', 'a', 'an', 'on', 'of', 'for', 'to', 'in', 'page', 'my', 'and', 'or', 'with', 'is',
  // order words choose WHICH of several similar elements, they don't describe the element
  'first', 'second', 'third', 'fourth', 'last', '1st', '2nd', '3rd', '4th', 'one', 'two', 'three', 'another', 'next', 'other']);

function tokens(s) {
  return String(s || '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/sign\s+in/g, 'signin').replace(/log\s+in/g, 'login').replace(/sign\s+up/g, 'signup')
    .replace(/e-mail/g, 'email')
    .split(/[^a-z0-9]+/)
    .filter((t) => t && !STOP.has(t));
}

function expand(t) {
  const set = new Set([t]);
  for (const g of SYNONYMS) if (g.includes(t)) g.forEach((x) => set.add(x));
  return set;
}

function roleFromWords(words) {
  for (const [role, list] of Object.entries(ROLE_WORDS)) if (words.some((w) => list.includes(w))) return role;
  return null;
}

const words = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;

// Strong evidence: the element's own name/label/placeholder/test id/name/id/type.
function elementTokens(el) {
  const shortName = words(el.name) <= 6 ? el.name : null;
  const shortText = words(el.text) <= 6 ? el.text : null; // a big box's text is not its name
  return new Set([shortName, el.label, el.placeholder, el.testId, el.nameAttr, el.id, el.type, shortText].flatMap(tokens));
}

// Weak evidence: long text inside the element (containers) — counts a little.
function weakTokens(el) {
  return new Set([words(el.name) > 6 ? el.name : null, words(el.text) > 6 ? el.text : null].flatMap(tokens));
}

const CONTAINER_ROLES = new Set(['main', 'region', 'navigation', 'form', 'group', 'list', 'banner', 'contentinfo', 'generic', 'presentation', 'none', 'article', 'section', 'complementary', 'document', 'application', 'tabpanel', 'toolbar', 'grid', 'table', 'rowgroup']);
const isContainer = (el) => (!el.role || CONTAINER_ROLES.has(el.role)) && !['input', 'textarea', 'select', 'button', 'a'].includes(el.tag) &&
  (CONTAINER_ROLES.has(el.role) || /container|wrap|wrapper|section|panel|box|area|credentials|footer|header/i.test(el.testId || el.id || '') || words(el.text) > 6);

// Which element kinds an action can work on.
const ACTION_ROLES = {
  fill: ['textbox', 'searchbox', 'combobox', 'spinbutton'],
  type: ['textbox', 'searchbox', 'combobox', 'spinbutton'],
  pressSequentially: ['textbox', 'searchbox', 'combobox', 'spinbutton'],
  check: ['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'],
  uncheck: ['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'],
  selectOption: ['combobox', 'listbox'],
};
function compatible(el, action) {
  if (!action) return true;
  if (ACTION_ROLES[action]) return ACTION_ROLES[action].includes(el.role === 'searchbox' ? 'searchbox' : el.role);
  if (/^(click|dblclick|tap)$/.test(action)) return !isContainer(el);
  return true;
}

function classTokens(el) {
  const control = ['textbox', 'button', 'checkbox', 'radio', 'combobox', 'link', 'listbox', 'spinbutton', 'slider', 'searchbox'].includes(el.role);
  return new Set(control ? [] : tokens(el.cls));
}

function score(desc, el, opts = {}) {
  if (!compatible(el, opts.action)) return -99;
  // Clicking a dropdown is almost never what "click product / item" means.
  if (/^(click|dblclick|tap)$/.test(opts.action || '') && ['combobox', 'listbox'].includes(el.role) && !/sort|filter|dropdown|select|menu|option|order by/i.test(desc)) return -99;
  const words = tokens(desc);
  const wantRole = roleFromWords(words);
  const roleWordsAll = new Set(Object.values(ROLE_WORDS).flat());
  let content = words.filter((w) => !roleWordsAll.has(w));
  // descriptions made only of kind words (like: error message) still need something to compare
  if (!content.length) content = words.filter((w) => !['input', 'field', 'box', 'text', 'button', 'btn', 'link'].includes(w));
  const et = elementTokens(el);
  let s = 0;
  const ct = classTokens(el);
  const wt = weakTokens(el);
  let strongHits = 0;
  for (const w of content) {
    if ([...expand(w)].some((x) => et.has(x))) { s += 3; strongHits++; }
    else if ([...expand(w)].some((x) => ct.has(x) || wt.has(x))) s += 1; // class names / long text are weak evidence
  }
  // Every word of the description found in the element's own name → clearly the one.
  if (content.length && strongHits === content.length) s += 1;
  // Big wrappers are almost never what a test means, unless it says so.
  const wantsContainer = words.some((w) => /^(container|section|form|panel|area|wrapper|wrap|box|region|list|table)$/.test(w));
  if (isContainer(el) && !wantsContainer) s -= 2;
  // Password/email inputs often have their type as the strongest clue.
  if (el.type && content.includes(el.type)) s += 1;
  if (wantRole) {
    let elRole = el.role === 'searchbox' ? 'textbox' : el.role;
    const control = ['textbox', 'button', 'checkbox', 'radio', 'combobox', 'link', 'listbox', 'spinbutton', 'slider'].includes(elRole);
    if (wantRole === 'alert' && !control && [...et, ...ct].some((t) => /^(error|errors|alert|invalid|danger|warning|toast|message)$/.test(t))) elRole = 'alert';
    if (elRole === wantRole) s += 2;
    else s -= s > 0 ? 1 : 2;
  }
  if (el.testId) s += 0.5; // test ids are the most stable locators
  // For clicks, real clickable things (links, buttons, tabs…) beat text that merely mentions the word.
  if (/^(click|dblclick|tap)$/.test(opts.action || '')) {
    if (['button', 'link', 'tab', 'menuitem', 'checkbox', 'radio', 'option', 'switch'].includes(el.role)) s += 1;
    else if (!el.role || el.role === 'heading') s -= 1;
  }
  // Sharing only the kind ("button") is not a match: "add to cart button" must not become the Login button.
  if (content.length && strongHits === 0) s = Math.min(s, 2.5);
  if (el.confidence === 'live+code') s += 0.5;
  if (el.confidence === 'code') s -= 0.5;
  return s;
}

function findTodos(text) {
  const out = [];
  let m;
  TODO_RE.lastIndex = 0;
  while ((m = TODO_RE.exec(text))) out.push({ start: m.index, end: m.index + m[0].length, desc: m[2].trim(), raw: m[0] });
  return out;
}

// Rank elements for a description. Returns { best, ranked, confident }.
function rank(desc, elements, opts = {}) {
  const exclude = opts.exclude || new Set();
  const ranked = elements
    .filter((el) => !exclude.has(el.locator && el.locator.code))
    .map((el) => ({ el, s: score(desc, el, opts) }))
    .filter((r) => r.s > 0)
    .sort((a, b) => b.s - a.s);
  const best = ranked[0];
  const second = ranked[1];
  const confident = !!best && best.s >= 3 && (!second || best.s - second.s >= 2);
  return { best: best && best.el, ranked, confident };
}

module.exports = { findTodos, rank, tokens, TODO_RE, compatible, isContainer, score };
