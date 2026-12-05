// Builds ranked locator candidates for a captured element and verifies them on the live page.

function q(s) {
  return "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
}

// Most stable first.
function candidates(el) {
  const c = [];
  if (el.testId) {
    if (el.testIdAttr === 'data-testid') {
      c.push({ strategy: 'testid', code: `getByTestId(${q(el.testId)})`, make: (p) => p.getByTestId(el.testId) });
    } else {
      const sel = `[${el.testIdAttr}="${el.testId}"]`;
      c.push({ strategy: 'testid', code: `locator(${q(sel)})`, make: (p) => p.locator(sel) });
    }
  }
  if (el.role && el.name && el.role !== 'alert') {
    c.push({
      strategy: 'role',
      code: `getByRole(${q(el.role)}, { name: ${q(el.name)} })`,
      make: (p) => p.getByRole(el.role, { name: el.name }),
    });
  }
  if (el.label) {
    c.push({ strategy: 'label', code: `getByLabel(${q(el.label)})`, make: (p) => p.getByLabel(el.label) });
  }
  if (el.placeholder) {
    c.push({ strategy: 'placeholder', code: `getByPlaceholder(${q(el.placeholder)})`, make: (p) => p.getByPlaceholder(el.placeholder) });
  }
  if (el.role === 'alert') {
    if (el.text) c.push({ strategy: 'role', code: `getByRole('alert').filter({ hasText: ${q(el.text)} })`, make: (p) => p.getByRole('alert').filter({ hasText: el.text }) });
    c.push({ strategy: 'role', code: `getByRole('alert')`, make: (p) => p.getByRole('alert') });
  }
  if (el.nameAttr) {
    const sel = `${el.tag}[name="${el.nameAttr}"]`;
    c.push({ strategy: 'css-name', code: `locator(${q(sel)})`, make: (p) => p.locator(sel) });
  }
  if (el.id) {
    const sel = `#${el.id}`;
    c.push({ strategy: 'css-id', code: `locator(${q(sel)})`, make: (p) => p.locator(sel) });
  }
  if (el.role && !el.name && el.role !== 'alert') {
    c.push({ strategy: 'role', code: `getByRole(${q(el.role)})`, make: (p) => p.getByRole(el.role) });
  }
  return c;
}

// Returns the first candidate that matches exactly one element on the page.
async function pickVerified(page, el) {
  const list = candidates(el);
  for (const cand of list) {
    try {
      const n = await cand.make(page).count();
      if (n === 1) return { code: cand.code, strategy: cand.strategy, verified: true };
    } catch {
      /* invalid selector for this page — try next */
    }
  }
  // Nothing unique: return best guess, flagged.
  if (list.length) return { code: list[0].code, strategy: list[0].strategy, verified: false };
  return null;
}

module.exports = { candidates, pickVerified, q };
