// Reads .xlsx sheets (no dependencies) → [{ name, rows: [[cell, ...], ...] }]

const zlib = require('zlib');

function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a valid .xlsx file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    out[name] = method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&amp;/g, '&');
const xmlText = (x) => [...x.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decode(m[1])).join('');

function readSheets(buf) {
  const files = unzip(buf);
  const text = (n) => (files[n] ? files[n].toString('utf8') : '');
  const shared = (text('xl/sharedStrings.xml').match(/<si>[\s\S]*?<\/si>/g) || []).map(xmlText);
  const wb = text('xl/workbook.xml');
  const rels = text('xl/_rels/workbook.xml.rels');
  const sheets = [...wb.matchAll(/<sheet\b[^>]*name="([^"]*)"[^>]*r:id="([^"]*)"/g)].map((m) => {
    const rel = new RegExp('Id="' + m[2] + '"[^>]*Target="([^"]+)"').exec(rels) || new RegExp('Target="([^"]+)"[^>]*Id="' + m[2] + '"').exec(rels);
    return { name: decode(m[1]), file: 'xl/' + (rel ? rel[1].replace(/^\/?(xl\/)?/, '') : '') };
  });
  return sheets.map((sh) => {
    const grid = [];
    for (const rowXml of text(sh.file).match(/<row\b[\s\S]*?<\/row>|<row\b[^>]*\/>/g) || []) {
      const r = Number((/\br="(\d+)"/.exec(rowXml) || [])[1] || grid.length + 1) - 1;
      const row = [];
      for (const c of rowXml.match(/<c\b[^>]*\/>|<c\b[\s\S]*?<\/c>/g) || []) {
        const ref = (/\br="([A-Z]+)\d+"/.exec(c) || [])[1] || '';
        const col = ref.split('').reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
        const t = (/\bt="(\w+)"/.exec(c) || [])[1];
        const v = (/<v>([\s\S]*?)<\/v>/.exec(c) || [])[1];
        let val = '';
        if (t === 's') val = shared[Number(v)] ?? '';
        else if (t === 'inlineStr') val = xmlText(c);
        else if (t === 'b') val = v === '1' ? 'true' : 'false';
        else if (v !== undefined) val = decode(v);
        row[col >= 0 ? col : row.length] = val;
      }
      grid[r] = Array.from(row, (x) => x ?? '');
    }
    return { name: sh.name, rows: grid.filter(Boolean) };
  });
}

module.exports = { readSheets };
