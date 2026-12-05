'use strict';
// Extra imports needed by code GhostCoder writes (beyond @playwright/test).
const EXTRA = [
  { use: /\bnew\s+AxeBuilder\b/, has: /['"]@axe-core\/playwright['"]/, esm: "import AxeBuilder from '@axe-core/playwright';", cjs: "const AxeBuilder = require('@axe-core/playwright').default;" },
];
function missing(text, style) {
  return EXTRA.filter((e) => e.use.test(text) && !e.has.test(text)).map((e) => (style === 'cjs' ? e.cjs : e.esm));
}
module.exports = { missing };
