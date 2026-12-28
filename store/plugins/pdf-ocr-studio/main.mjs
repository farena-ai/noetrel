import { plugin } from './sara-plugin.mjs';

function cleanOcr(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/([a-z])-\n([a-z])/g, '$1$2')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseDocument(raw) {
  const cleaned = cleanOcr(raw);
  const lines = cleaned.split('\n');
  const sections = [];
  const fields = {};
  const tables = [];
  const dates = [...new Set([...cleaned.matchAll(/\b(?:20\d{2}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/20\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+20\d{2})\b/gi)].map((m) => m[0]))];
  const amounts = [...new Set([...cleaned.matchAll(/(?:USD|EUR|GBP|\$|€|£)\s?\d[\d,]*(?:\.\d{2})?/g)].map((m) => m[0]))];

  let cur = { id: 'S1', heading: 'Document Start', lines: [] };
  let tableBuf = [];
  const flushTable = () => {
    if (tableBuf.length >= 2) tables.push(tableBuf.map((r) => r.split(/\s{2,}|\t|\|/).map((c) => c.trim()).filter(Boolean)));
    tableBuf = [];
  };

  for (const line of lines) {
    const t = line.trim();
    if (!t) { flushTable(); continue; }
    if (/^#{1,4}\s+/.test(t) || (/^[A-Z0-9][A-Z0-9\s:&/-]{3,60}$/.test(t) && !/[.!?]$/.test(t))) {
      flushTable();
      if (cur.lines.length) sections.push({ id: cur.id, heading: cur.heading, excerpt: cur.lines.join(' ').slice(0, 320), lineCount: cur.lines.length });
      cur = { id: `S${sections.length + 1}`, heading: t.replace(/^#{1,4}\s+/, ''), lines: [] };
      continue;
    }
    const kv = /^([A-Za-z][A-Za-z0-9\s#/-]{1,32}):\s+(.{1,200})$/.exec(t);
    if (kv && !kv[1].includes('http')) fields[kv[1].trim()] = kv[2].trim();
    if ((t.includes('|') && t.split('|').length >= 3) || (t.includes('\t') && t.split('\t').length >= 2) || /\S\s{3,}\S/.test(t)) {
      tableBuf.push(t);
    } else {
      flushTable();
    }
    cur.lines.push(t);
  }
  flushTable();
  if (cur.lines.length) sections.push({ id: cur.id, heading: cur.heading, excerpt: cur.lines.join(' ').slice(0, 320), lineCount: cur.lines.length });

  const markdownTables = tables.map((rows) => {
    const cols = Math.max(...rows.map((r) => r.length));
    const pad = (r) => [...r, ...Array(Math.max(0, cols - r.length)).fill('')];
    const head = `| ${pad(rows[0]).join(' | ')} |`;
    const sep = `| ${Array(cols).fill('---').join(' | ')} |`;
    const body = rows.slice(1).map((r) => `| ${pad(r).join(' | ')} |`);
    return [head, sep, ...body].join('\n');
  });

  return { cleanedLength: cleaned.length, sections, fields, dates, amounts, tablesCount: tables.length, markdownTables };
}

async function run(args) {
  const text = String(args?.text ?? '');
  if (!text.trim() || text.length > 120_000) throw new Error('text must be 1-120000 characters.');
  const result = parseDocument(text);
  return {
    content: JSON.stringify(result),
    card: { title: 'Document & OCR Studio', lines: [`${result.sections.length} section(s) · ${Object.keys(result.fields).length} key-value field(s) · ${result.tablesCount} table(s)`, ...(result.amounts.length ? [`Amounts: ${result.amounts.slice(0, 5).join(', ')}`] : [])] },
  };
}

plugin({
  tools: [{
    name: 'docparse',
    description: 'Clean OCR/PDF text and extract sections, Markdown tables, key-value metadata, dates and amounts locally.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: { type: 'string' },
      },
    },
    run,
  }],
});
