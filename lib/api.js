'use strict';
// API tests from a curl command or an OpenAPI (JSON / YAML) spec → Playwright `request` tests.
// Secrets (Authorization, API keys, -u user:pass) are never written into code: they become process.env reads.

const jq = (s) => "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";

// ---------- curl ----------

function shellWords(s) {
  const out = [];
  let cur = '', q = null, any = false;
  s = String(s).replace(/\\\r?\n/g, ' ').replace(/\^\r?\n/g, ' ').replace(/`\r?\n/g, ' ');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === q) q = null;
      else if (ch === '\\' && q === '"' && i + 1 < s.length) cur += s[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") { q = ch; any = true; }
    else if (/\s/.test(ch)) { if (cur || any) out.push(cur); cur = ''; any = false; }
    else if (ch === '\\' && i + 1 < s.length) cur += s[++i];
    else cur += ch;
  }
  if (cur || any) out.push(cur);
  return out;
}

function parseCurl(text) {
  const w = shellWords(String(text).replace(/^\s*(?:\/\/|#)\s?/gm, '').trim());
  const at = w.findIndex((x) => /^curl(\.exe)?$/i.test(x));
  if (at < 0) return null;
  const req = { method: '', url: '', headers: {}, body: null, auth: null, form: null };
  const data = [];
  for (let i = at + 1; i < w.length; i++) {
    const a = w[i];
    const next = () => w[++i];
    if (a === '-X' || a === '--request') req.method = String(next()).toUpperCase();
    else if (a === '-H' || a === '--header') { const h = next() || ''; const k = h.indexOf(':'); if (k > 0) req.headers[h.slice(0, k).trim()] = h.slice(k + 1).trim(); }
    else if (/^(-d|--data|--data-raw|--data-binary|--data-ascii|--data-urlencode)$/.test(a)) data.push(next());
    else if (a === '--json') { data.push(next()); req.headers['Content-Type'] = req.headers['Content-Type'] || 'application/json'; }
    else if (a === '-F' || a === '--form') { req.form = req.form || {}; const f = next() || ''; const k = f.indexOf('='); if (k > 0) req.form[f.slice(0, k)] = f.slice(k + 1); }
    else if (a === '-u' || a === '--user') req.auth = next();
    else if (a === '--url') req.url = next();
    else if (/^-[A-Za-z]$|^--(compressed|insecure|location|silent|verbose|include|globoff|http1\.1|http2)$/.test(a)) { if (/^-(o|A|e|b|c|m|w)$/.test(a)) i++; }
    else if (/^-/.test(a)) { /* unknown flag: ignore */ }
    else if (!req.url) req.url = a;
  }
  if (!req.url) return null;
  if (data.length) req.body = data.join('&');
  if (!req.method) req.method = req.body || req.form ? 'POST' : 'GET';
  return req;
}

const SECRET_HEADER = /^(authorization|x-api-key|api-key|apikey|x-auth-token|x-access-token|cookie|x-csrf-token)$/i;
const envName = (h) => ({ authorization: 'API_TOKEN', cookie: 'API_COOKIE' }[h.toLowerCase()] || h.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^X_/, 'API_'));

function headerCode(name, value, env) {
  if (!SECRET_HEADER.test(name)) return `${jq(name)}: ${jq(value)}`;
  const m = /^(Bearer|Token|Basic)\s+/i.exec(value);
  const n = envName(name);
  env.add(n);
  return m ? `${jq(name)}: \`${m[1]} \${process.env.${n} ?? ''}\`` : `${jq(name)}: process.env.${n} ?? ''`;
}

function bodyCode(body, headers) {
  const ct = Object.entries(headers).find(([k]) => /content-type/i.test(k));
  try {
    const obj = JSON.parse(body);
    return { key: 'data', code: JSON.stringify(obj, null, 2) };
  } catch (_) { /* not JSON */ }
  if (/=/.test(body) && !/[{}]/.test(body) && (!ct || /form-urlencoded/i.test(ct[1]))) {
    const form = {};
    for (const kv of body.split('&')) { const k = kv.indexOf('='); if (k > 0) form[decodeURIComponent(kv.slice(0, k))] = decodeURIComponent(kv.slice(k + 1)); }
    return { key: 'form', code: JSON.stringify(form, null, 2) };
  }
  return { key: 'data', code: jq(body) };
}

function pathOf(url) { try { return new URL(url).pathname; } catch (_) { return url; } }

function curlToTest(req, { title, indent = '' } = {}) {
  const env = new Set();
  const I = indent;
  const opts = [];
  const hs = Object.entries(req.headers).map(([k, v]) => headerCode(k, v, env));
  if (req.auth) { env.add('API_USER'); env.add('API_PASSWORD'); hs.push(`'Authorization': 'Basic ' + Buffer.from(\`\${process.env.API_USER ?? ''}:\${process.env.API_PASSWORD ?? ''}\`).toString('base64')`); }
  if (hs.length) opts.push(`headers: {\n${hs.map((h) => `${I}      ${h},`).join('\n')}\n${I}    }`);
  if (req.body != null) { const b = bodyCode(req.body, req.headers); opts.push(`${b.key}: ${b.code.split('\n').join('\n' + I + '    ')}`); }
  if (req.form) opts.push(`multipart: ${JSON.stringify(req.form, null, 2).split('\n').join('\n' + I + '    ')}`);
  const m = req.method.toLowerCase();
  const fn = ['get', 'post', 'put', 'patch', 'delete', 'head'].includes(m) ? m : 'fetch';
  const name = title || `${req.method} ${pathOf(req.url)} responds successfully`;
  const call = fn === 'fetch'
    ? `await request.fetch(${jq(req.url)}, { method: ${jq(req.method)}${opts.length ? ', ' + opts.join(', ') : ''} })`
    : `await request.${fn}(${jq(req.url)}${opts.length ? `, {\n${I}    ${opts.join(`,\n${I}    `)},\n${I}  }` : ''})`;
  const L = [
    `${I}test(${jq(name)}, async ({ request }) => {`,
    `${I}  const response = ${call};`,
    `${I}  expect(response.ok(), \`HTTP \${response.status()}: \${await response.text()}\`).toBeTruthy();`,
  ];
  if (fn !== 'head' && fn !== 'delete') L.push(`${I}  const body = await response.text();`, `${I}  expect(body.length).toBeGreaterThan(0);`);
  L.push(`${I}});`);
  return { code: L.join('\n'), env: [...env] };
}

// ---------- tiny YAML (enough for OpenAPI files) ----------

function parseYaml(src) {
  const lines = String(src).replace(/\r\n/g, '\n').split('\n')
    .map((raw) => ({ raw, ind: raw.match(/^ */)[0].length, t: raw.replace(/\s+#.*$/, '').trim() }))
    .filter((l) => l.t && !l.t.startsWith('#') && l.t !== '---');
  let i = 0;
  const scalar = (v) => {
    v = v.trim();
    if (v === '' || v === '~' || v === 'null') return null;
    if (/^['"]/.test(v)) return v.slice(1, -1).replace(/''/g, "'");
    if (v === 'true' || v === 'false') return v === 'true';
    if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
    if (/^\[.*\]$/.test(v)) return v.slice(1, -1).split(',').map((x) => x.trim()).filter(Boolean).map(scalar);
    if (/^\{.*\}$/.test(v)) { const o = {}; v.slice(1, -1).split(',').forEach((kv) => { const k = kv.indexOf(':'); if (k > 0) o[scalar(kv.slice(0, k))] = scalar(kv.slice(k + 1)); }); return o; }
    return v;
  };
  const keyOf = (t) => { const m = t.match(/^((?:"[^"]*"|'[^']*'|[^:])+?):(?:\s+(.*)|$)/); return m ? [scalar(m[1]), m[2] === undefined ? '' : m[2]] : null; };
  function block(ind) {
    if (i >= lines.length) return null;
    if (lines[i].t.startsWith('- ') || lines[i].t === '-') {
      const arr = [];
      while (i < lines.length && lines[i].ind === ind && (lines[i].t.startsWith('- ') || lines[i].t === '-')) {
        const rest = lines[i].t.replace(/^-\s?/, '');
        if (!rest) { i++; arr.push(i < lines.length && lines[i].ind > ind ? block(lines[i].ind) : null); continue; }
        const kv = keyOf(rest);
        if (kv && !/^['"]/.test(rest)) {
          // "- key: value" → map whose first key sits on the dash line
          lines[i] = { ...lines[i], ind: ind + 2, t: rest };
          arr.push(block(ind + 2));
        } else { i++; arr.push(scalar(rest)); }
      }
      return arr;
    }
    const obj = {};
    while (i < lines.length && lines[i].ind === ind) {
      const kv = keyOf(lines[i].t);
      if (!kv) { i++; continue; }
      const [k, v] = kv;
      i++;
      if (v === '' ) obj[k] = i < lines.length && lines[i].ind > ind ? block(lines[i].ind) : (i < lines.length && lines[i].ind === ind && lines[i].t.startsWith('- ') ? block(ind) : null);
      else if (/^[|>][-+]?$/.test(v)) { const parts = []; while (i < lines.length && lines[i].ind > ind) parts.push(lines[i++].t); obj[k] = parts.join(v[0] === '|' ? '\n' : ' '); }
      else obj[k] = scalar(v);
    }
    return obj;
  }
  return lines.length ? block(lines[0].ind) : {};
}

function parseSpec(text) {
  const t = String(text).trim();
  let spec = null;
  if (/^[{[]/.test(t)) { try { spec = JSON.parse(t); } catch (_) { return null; } } else spec = parseYaml(t);
  return spec && (spec.openapi || spec.swagger) && spec.paths ? spec : null;
}

// ---------- OpenAPI → tests ----------

function deref(spec, o, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 8) return o;
  if (o.$ref) {
    const parts = o.$ref.replace(/^#\//, '').split('/').map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
    let cur = spec;
    for (const p of parts) cur = cur && cur[p];
    return deref(spec, cur, depth + 1);
  }
  return o;
}

function sample(spec, schema, depth = 0) {
  schema = deref(spec, schema);
  if (!schema || depth > 5) return null;
  if (schema.example !== undefined) return schema.example;
  if (schema.default !== undefined) return schema.default;
  if (schema.enum && schema.enum.length) return schema.enum[0];
  if (schema.allOf) return Object.assign({}, ...schema.allOf.map((s) => sample(spec, s, depth + 1)).filter((x) => x && typeof x === 'object'));
  if (schema.oneOf || schema.anyOf) return sample(spec, (schema.oneOf || schema.anyOf)[0], depth + 1);
  const type = schema.type || (schema.properties ? 'object' : schema.items ? 'array' : 'string');
  switch (type) {
    case 'object': {
      const o = {};
      const req = new Set(schema.required || []);
      for (const [k, v] of Object.entries(schema.properties || {})) {
        const d = deref(spec, v) || {};
        if (d.readOnly) continue;
        if (req.size && !req.has(k) && depth > 0) continue;
        o[k] = sample(spec, v, depth + 1);
      }
      return o;
    }
    case 'array': return [sample(spec, schema.items, depth + 1)].filter((x) => x !== null);
    case 'integer': return schema.minimum != null ? schema.minimum : 1;
    case 'number': return schema.minimum != null ? schema.minimum : 1.5;
    case 'boolean': return true;
    default:
      if (schema.format === 'email') return 'qa.tester@example.com';
      if (schema.format === 'date') return '2026-01-15';
      if (schema.format === 'date-time') return '2026-01-15T10:00:00Z';
      if (schema.format === 'uuid') return '00000000-0000-4000-8000-000000000001';
      if (schema.format === 'uri' || schema.format === 'url') return 'https://example.com';
      return 'test';
  }
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

function openApiToTests(spec, { only } = {}) {
  const env = new Set(['API_BASE_URL']);
  const servers = spec.servers && spec.servers[0] && spec.servers[0].url;
  const base = servers || (spec.host ? `${(spec.schemes && spec.schemes[0]) || 'https'}://${spec.host}${spec.basePath || ''}` : 'http://localhost:3000');
  const schemes = spec.components && spec.components.securitySchemes || spec.securityDefinitions || {};
  const tests = [];
  for (const [p, item] of Object.entries(spec.paths || {})) {
    for (const m of METHODS) {
      const op = item && item[m];
      if (!op) continue;
      if (only && !only.includes(`${m.toUpperCase()} ${p}`)) continue;
      const params = [...(item.parameters || []), ...(op.parameters || [])].map((x) => deref(spec, x)).filter(Boolean);
      let url = p;
      const query = {};
      const headers = [];
      for (const prm of params) {
        const v = prm.example !== undefined ? prm.example : sample(spec, prm.schema || { type: prm.type || 'string' });
        if (prm.in === 'path') url = url.replace(`{${prm.name}}`, encodeURIComponent(v == null ? '1' : (v === 'test' ? '1' : v)));
        else if (prm.in === 'query' && prm.required) query[prm.name] = v;
        else if (prm.in === 'header' && prm.required) headers.push(headerCode(prm.name, String(v ?? ''), env));
      }
      const sec = (op.security || spec.security || []).flatMap((s) => Object.keys(s));
      for (const sname of sec) {
        const sch = deref(spec, schemes[sname]) || {};
        if (sch.type === 'http' && /bearer/i.test(sch.scheme || '')) headers.push(headerCode('Authorization', 'Bearer x', env));
        else if (sch.type === 'http' && /basic/i.test(sch.scheme || '')) { env.add('API_USER'); env.add('API_PASSWORD'); headers.push(`'Authorization': 'Basic ' + Buffer.from(\`\${process.env.API_USER ?? ''}:\${process.env.API_PASSWORD ?? ''}\`).toString('base64')`); }
        else if (sch.type === 'apiKey' && sch.in === 'header') headers.push(headerCode(sch.name, 'x', env));
        else if (sch.type === 'oauth2' || sch.type === 'openIdConnect') headers.push(headerCode('Authorization', 'Bearer x', env));
      }
      let data = null;
      const rb = deref(spec, op.requestBody);
      if (rb && rb.content) {
        const ct = rb.content['application/json'] || Object.values(rb.content)[0];
        if (ct) data = ct.example !== undefined ? ct.example : ct.examples ? deref(spec, Object.values(ct.examples)[0]).value : sample(spec, ct.schema);
      } else {
        const bp = params.find((x) => x.in === 'body');
        if (bp) data = sample(spec, bp.schema);
      }
      const codes = Object.keys(op.responses || {}).filter((c) => /^2\d\d$/.test(c));
      const status = codes.length ? Number(codes[0]) : null;
      const okResp = deref(spec, op.responses && op.responses[codes[0]]);
      const isJson = okResp && (okResp.content ? !!okResp.content['application/json'] : !!okResp.schema);
      const title = `${m.toUpperCase()} ${p}${op.summary ? ' — ' + op.summary : ''}`;
      const opts = [];
      if (Object.keys(query).length) opts.push(`params: ${JSON.stringify(query)}`);
      if (headers.length) opts.push(`headers: {\n${headers.map((h) => `      ${h},`).join('\n')}\n    }`);
      if (data != null) opts.push(`data: ${JSON.stringify(data, null, 2).split('\n').join('\n    ')}`);
      const L = [
        `test(${jq(title.replace(/\s+/g, ' ').slice(0, 120))}, async ({ request }) => {`,
        `  const response = await request.${m}(\`\${BASE}${url.replace(/`/g, '\\`')}\`${opts.length ? `, {\n    ${opts.join(',\n    ')},\n  }` : ''});`,
        status ? `  expect(response.status(), await response.text()).toBe(${status});` : `  expect(response.ok(), await response.text()).toBeTruthy();`,
      ];
      if (isJson && status !== 204) L.push('  const body = await response.json();', '  expect(body).toBeTruthy();');
      L.push('});');
      tests.push({ id: `${m.toUpperCase()} ${p}`, title, code: L.join('\n') });
    }
  }
  const header = [
    "import { test, expect } from '@playwright/test';",
    '',
    `// API tests generated by GhostCoder from ${spec.info && spec.info.title ? `"${spec.info.title}"` : 'the OpenAPI spec'}.`,
    '// Set these when you run the tests (GhostCoder never writes secrets into code):',
    ...[...env].map((e) => `//   ${e}`),
    `const BASE = process.env.API_BASE_URL ?? ${jq(String(base).replace(/\/$/, ''))};`,
    '',
  ].join('\n');
  return { header, tests, env: [...env], file: header + '\n' + tests.map((t) => t.code).join('\n\n') + '\n' };
}

module.exports = { parseCurl, curlToTest, parseYaml, parseSpec, openApiToTests, sample, shellWords };
