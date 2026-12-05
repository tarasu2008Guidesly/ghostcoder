// Runs INSIDE the browser page (passed to page.evaluate). Must be self-contained.
// Returns a list of meaningful elements with everything needed to build stable locators.

function extractElements() {
  const TESTID_ATTRS = ['data-testid', 'data-test-id', 'data-test', 'data-qa', 'data-cy'];
  const out = [];
  const seen = new Set();

  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim().slice(0, 80);

  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none' && st.opacity !== '0';
  };

  const implicitRole = (el) => {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'button') return 'button';
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'select') return el.multiple ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      if (['submit', 'button', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      if (['hidden', 'file', 'color', 'date', 'datetime-local', 'month', 'time', 'week'].includes(type)) return null;
      return 'textbox';
    }
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'img' && el.getAttribute('alt')) return 'img';
    return null;
  };

  const labelText = (el) => {
    if (el.labels && el.labels.length) return clean(el.labels[0].innerText);
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean).map((n) => n.innerText).join(' ');
      if (clean(t)) return clean(t);
    }
    return '';
  };

  const accessibleName = (el, role) => {
    const aria = clean(el.getAttribute('aria-label'));
    if (aria) return aria;
    const lbl = labelText(el);
    if (lbl) return lbl;
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (['submit', 'button', 'reset'].includes(type)) return clean(el.value) || (type === 'submit' ? 'Submit' : '');
      if (type === 'image') return clean(el.getAttribute('alt'));
      return clean(el.getAttribute('title')) || clean(el.getAttribute('placeholder'));
    }
    if (tag === 'img') return clean(el.getAttribute('alt'));
    if (['button', 'link', 'heading', 'tab', 'menuitem', 'option', 'checkbox', 'radio'].includes(role) || tag === 'a' || tag === 'button') {
      return clean(el.innerText || el.textContent) || clean(el.getAttribute('title'));
    }
    return clean(el.getAttribute('title'));
  };

  const looksGenerated = (id) =>
    !id || /\d{3,}|[a-f0-9]{6,}|^(ember|react|mui|radix|headlessui|ng-|:r)/i.test(id) || id.length > 40;

  const selector =
    'input, textarea, select, button, a[href], h1, h2, h3, [role], img[alt], label, ' +
    TESTID_ATTRS.map((a) => `[${a}]`).join(', ') +
    ', [aria-live], .error, .alert, .invalid-feedback, .help-block';

  const nodes = Array.from(document.querySelectorAll(selector));
  for (const el of nodes) {
    if (seen.has(el)) continue;
    seen.add(el);
    const tag = el.tagName.toLowerCase();
    if (tag === 'label') continue; // labels are used for names, not as targets
    const visible = isVisible(el);
    if (!visible) continue;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'input' && type === 'hidden') continue;

    let role = el.getAttribute('role') || implicitRole(el);
    const cls = (el.className && typeof el.className === 'string') ? el.className : '';
    if (!role && (el.getAttribute('aria-live') || /\b(error|alert|invalid-feedback|help-block)\b/i.test(cls))) role = 'alert';
    const name = accessibleName(el, role);

    let testIdAttr = null, testId = null;
    for (const a of TESTID_ATTRS) {
      if (el.hasAttribute(a)) { testIdAttr = a; testId = el.getAttribute(a); break; }
    }

    // Skip structural noise: elements with no role, no test id, no name.
    if (!role && !testId) continue;
    if (role === 'heading' && !name) continue;
    if (['presentation', 'none', 'generic', 'group', 'region', 'main', 'navigation', 'banner', 'contentinfo', 'form', 'list', 'listitem'].includes(role) && !testId) continue;

    const id = el.id && !looksGenerated(el.id) ? el.id : null;
    out.push({
      tag,
      type: type || null,
      role,
      name,
      label: labelText(el) || null,
      placeholder: clean(el.getAttribute('placeholder')) || null,
      testIdAttr,
      testId,
      nameAttr: el.getAttribute('name') || null,
      id,
      text: role === 'alert' || role === 'heading' || testId ? clean(el.innerText).slice(0, 80) || null : null,
      cls: (cls.match(/\b[\w-]*(error|alert|invalid|danger|warning|toast|message)[\w-]*\b/gi) || []).slice(0, 3).join(' ') || null,
      required: el.required || el.getAttribute('aria-required') === 'true' || false,
      minLength: el.minLength > 0 ? el.minLength : null,
      maxLength: el.maxLength > 0 && el.maxLength < 100000 ? el.maxLength : null,
      pattern: el.getAttribute('pattern') || null,
    });
  }
  return out;
}

module.exports = { extractElements };
