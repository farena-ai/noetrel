// 5.3.0 Phase A: Formula-Audited Business Spreadsheets.
// Audits generated Excel (.xlsx) and CSV workbooks before delivery to catch Excel error literals
// (#REF!, #DIV/0!, #NAME?, #VALUE!, #N/A, #NUM!), unbalanced formula parentheses, self-referential
// circular references (e.g. C10 containing =SUM(C2:C10)), and broken cell ranges.
import { colName } from './xlsx.ts';
import { sheetsOf, type DocSpec } from './spec.ts';

export interface SpreadsheetAuditResult {
  ok: boolean;
  sheetsChecked: number;
  formulasChecked: number;
  errors: string[];
  warnings: string[];
}

const EXCEL_ERR_RE = /^(?:#REF!|#DIV\/0!|#VALUE!|#NAME\?|#N\/A|#NUM!|#NULL!)$/i;
const CELL_REF_RE = /\b([A-Z]{1,3})(\d{1,6})(?::([A-Z]{1,3})(\d{1,6}))?\b/g;

function colIndex(letters: string): number {
  let n = 0;
  for (let i = 0; i < letters.length; i++) {
    n = n * 26 + (letters.charCodeAt(i) - 64);
  }
  return n - 1;
}

function parensBalanced(expr: string): boolean {
  let depth = 0;
  let inQuote = false;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (inQuote) continue;
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0 && !inQuote;
}

export function auditSpreadsheetSpec(spec: DocSpec): SpreadsheetAuditResult {
  const sheets = sheetsOf(spec);
  const errors: string[] = [];
  const warnings: string[] = [];
  let formulasChecked = 0;

  for (const sheet of sheets) {
    const rows = sheet.rows ?? [];
    const maxCols = Math.max(0, ...rows.map((r) => r.length));
    const maxRows = rows.length;

    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      for (let c = 0; c < row.length; c++) {
        const val = row[c];
        if (typeof val !== 'string') continue;
        const trimmed = val.trim();
        const selfRef = `${colName(c)}${r + 1}`;

        if (EXCEL_ERR_RE.test(trimmed)) {
          errors.push(`${sheet.name}!${selfRef}: literal Excel error "${trimmed}"`);
          continue;
        }
        if (!trimmed.startsWith('=') || trimmed.length <= 1) continue;
        formulasChecked++;

        const body = trimmed.slice(1);
        if (!parensBalanced(body)) {
          errors.push(`${sheet.name}!${selfRef}: unbalanced parentheses or quotes in formula "${trimmed}"`);
        }
        if (/\/\s*0(?:\.0+)?(?:\D|$)/.test(body)) {
          errors.push(`${sheet.name}!${selfRef}: explicit division by zero in formula "${trimmed}"`);
        }

        // Check cell references & ranges for self-referential circular formulas or wild out-of-bounds ranges
        const stripped = body.replace(/"[^"]*"/g, '');
        let m: RegExpExecArray | null;
        CELL_REF_RE.lastIndex = 0;
        while ((m = CELL_REF_RE.exec(stripped)) !== null) {
          const c1 = colIndex(m[1]);
          const r1 = Number(m[2]) - 1;
          if (m[3] && m[4]) {
            const c2 = colIndex(m[3]);
            const r2 = Number(m[4]) - 1;
            const minC = Math.min(c1, c2);
            const maxC = Math.max(c1, c2);
            const minR = Math.min(r1, r2);
            const maxR = Math.max(r1, r2);
            if (c >= minC && c <= maxC && r >= minR && r <= maxR) {
              errors.push(`${sheet.name}!${selfRef}: circular self-reference in range ${m[0]} (${trimmed})`);
            }
            if (maxR >= maxRows + 5 || maxC >= maxCols + 5) {
              warnings.push(`${sheet.name}!${selfRef}: range ${m[0]} extends past populated sheet bounds (${colName(Math.max(0, maxCols - 1))}${maxRows})`);
            }
          } else {
            if (c === c1 && r === r1) {
              errors.push(`${sheet.name}!${selfRef}: circular self-reference to ${m[0]} (${trimmed})`);
            }
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    sheetsChecked: sheets.length,
    formulasChecked,
    errors: errors.slice(0, 10),
    warnings: warnings.slice(0, 6),
  };
}
