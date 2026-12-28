import { plugin } from './sara-plugin.mjs';

function luhnOk(digits) {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (dbl) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

const RULES = [
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]'],
  ['api_key', /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|xai-[A-Za-z0-9]{20,})\b/g, '[REDACTED_KEY]'],
  ['ssn', /\b\d{3}-\d{2}-\d{4}\b/g, '[REDACTED_SSN]'],
  ['email', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}\b/g, '[REDACTED_EMAIL]'],
  ['phone', /(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/g, '[REDACTED_PHONE]'],
  ['ipv4', /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, '[REDACTED_IP]'],
];

async function run(args) {
  const input = String(args?.text ?? '');
  if (!input.trim() || input.length > 120_000) throw new Error('text must be 1-120000 characters.');
  const skip = new Set(Array.isArray(args?.allow) ? args.allow.map((x) => String(x).toLowerCase()) : []);
  const counts = {};
  let out = input;

  if (!skip.has('credit_card')) {
    out = out.replace(/\b(?:\d[ -]*?){13,19}\b/g, (m) => {
      const d = m.replace(/\D/g, '');
      if (d.length >= 13 && d.length <= 19 && luhnOk(d)) {
        counts.credit_card = (counts.credit_card ?? 0) + 1;
        return '[REDACTED_CARD]';
      }
      return m;
    });
  }
  for (const [kind, re, token] of RULES) {
    if (skip.has(kind)) continue;
    out = out.replace(re, () => {
      counts[kind] = (counts[kind] ?? 0) + 1;
      return token;
    });
  }
  const total = Object.values(counts).reduce((s, n) => s + n, 0);
  return {
    content: JSON.stringify({ findingsTotal: total, counts, redactedText: out }),
    card: { title: 'Privacy & PII Redactor', lines: [total ? `Redacted ${total} item(s): ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(', ')}` : 'No PII or secret patterns detected.'] },
  };
}

plugin({
  tools: [{
    name: 'redact',
    description: 'Scan text/logs/CSVs for PII and secrets (emails, phones, SSNs, Luhn credit cards, API keys, JWTs, IPs) and return a redacted safe copy.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: { type: 'string' },
        allow: { type: 'array', items: { type: 'string', enum: ['email', 'phone', 'ssn', 'credit_card', 'api_key', 'jwt', 'ipv4'] } },
      },
    },
    run,
  }],
});
