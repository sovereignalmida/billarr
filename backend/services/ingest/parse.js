/**
 * Email parsing for ingest (Phase 2, rules only): read a raw message, find
 * the original sender of a forwarded mail, classify it, and pull a
 * best-effort amount and due date. Everything here is a suggestion for the
 * user to confirm; nothing changes balances on its own.
 *
 * English and Portuguese phrasing are both understood (EU bills write
 * €1.234,56 and 15/01/2027).
 */
const crypto = require('crypto');
const { simpleParser } = require('mailparser');

const EXCERPT_CHARS = 4096;

/** Lowercase and strip accents, so "Confirmação" matches "confirmacao". */
const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

const domainOf = (address) => {
  const at = String(address || '').lastIndexOf('@');
  return at >= 0 ? String(address).slice(at + 1).toLowerCase() : '';
};

/** Read a raw RFC 5322 message into the fields ingest needs. */
async function parseRaw(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
  const mail = await simpleParser(buf, { skipImageLinks: true, skipTextToHtml: true });
  const from = (mail.from && mail.from.value && mail.from.value[0]) || {};
  const address = String(from.address || '').toLowerCase();
  const text = mail.text || (mail.html ? htmlToText(mail.html) : '');
  return {
    messageId: (mail.messageId || '').trim()
      || `<sha256-${crypto.createHash('sha256').update(buf).digest('hex')}@billarr.local>`,
    fromAddress: address,
    fromName: from.name || '',
    fromDomain: domainOf(address),
    subject: mail.subject || '',
    date: mail.date instanceof Date && !isNaN(mail.date) ? mail.date : null,
    text,
    html: mail.html || null,
    hasAttachments: (mail.attachments || []).some((a) => a.contentDisposition !== 'inline' || !a.related),
  };
}

function htmlToText(html) {
  return String(html)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

// ─── Forwarded mail ─────────────────────────────────────────────────────────

const FORWARD_MARKERS = [
  /-{3,}\s*forwarded message\s*-{3,}/i,          // Gmail
  /-{3,}\s*mensagem encaminhada\s*-{3,}/i,       // Gmail (pt)
  /begin forwarded message:/i,                   // Apple Mail
  /in[ií]cio da mensagem reencaminhada:/i,       // Apple Mail (pt)
  /-{3,}\s*original message\s*-{3,}/i,           // Outlook
  /-{3,}\s*mensagem original\s*-{3,}/i,
  /^_{10,}\s*$/m,                                // Outlook separator before From:/De:
];
const FROM_LINE = /^[>\s*]*(?:from|de|von)\s*:\s*\**\s*(.+)$/im;
const EMAIL_IN = /<?([a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,})>?/i;

/**
 * The original sender of a mail forwarded by hand: the first "From:"/"De:"
 * line after a forward marker. Auto-forwarding (Gmail filters, server rules)
 * keeps the original From header, so it needs no unwrapping.
 */
function unwrapForward({ subject, text }) {
  const body = String(text || '');
  let start = -1;
  for (const re of FORWARD_MARKERS) {
    const m = re.exec(body);
    if (m && (start < 0 || m.index < start)) start = m.index;
  }
  if (start < 0 && !/^\s*(fwd?|enc|tr)\s*:/i.test(subject || '')) return null;
  const rest = body.slice(Math.max(0, start));
  const line = FROM_LINE.exec(rest);
  if (!line) return null;
  const email = EMAIL_IN.exec(line[1]);
  if (!email) return null;
  const name = line[1].replace(EMAIL_IN, '').replace(/["*]/g, '').trim();
  return { address: email[1].toLowerCase(), name, domain: domainOf(email[1]) };
}

// ─── Classification ─────────────────────────────────────────────────────────

const PAYMENT = [
  /payment (has been )?received/, /thank you for your payment/, /thanks for your payment/,
  /payment confirmation/, /payment (was )?(successful|confirmed|complete)/, /we('ve| have)? received your payment/,
  /your payment of/, /autopay\b.{0,60}\b(processed|successful|complete)/, /receipt for your payment/,
  /pagamento (foi )?(recebido|efetuado|efectuado|confirmado|realizado)/, /recebemos o (seu )?pagamento/,
  /confirmacao de pagamento/, /obrigad[oa] pelo (seu )?pagamento/, /comprovativo de pagamento/,
];
const PAST_DUE = [
  /past due/, /overdue/, /disconnect/, /shut-?off/, /final notice/, /late fee/, /service (will be )?suspended/,
  /em atraso/, /fatura vencida/, /factura vencida/, /valor em divida/, /aviso de corte/, /corte (de|do) (fornecimento|servico)/,
  /suspensao (do|de) servico/, /ultimo aviso/, /juros de mora/, /pagamento em falta/,
];
const STATEMENT = [
  /statement is (now )?(ready|available)/, /your (new )?bill is (ready|available)/, /new bill/, /amount due/,
  /e-?bill/, /your (new )?invoice/, /invoice (is )?(ready|available)/, /balance due/, /total due/,
  /fatura/, /factura/, /valor a pagar/, /montante a pagar/, /total a pagar/, /referencia multibanco/,
  /data limite de pagamento/, /documento de cobranca/, /aviso de debito/,
];

const any = (list, s) => list.some((re) => re.test(s));

/** 'payment' | 'past_due' | 'statement' | 'unknown'. */
function classify({ subject, text }) {
  const s = fold(`${subject}\n${text}`);
  if (any(PAYMENT, s) && findAmounts(`${subject}\n${text}`).length) return 'payment';
  if (any(PAST_DUE, s)) return 'past_due';
  if (any(STATEMENT, s)) return 'statement';
  return 'unknown';
}

// ─── Amounts ────────────────────────────────────────────────────────────────

const CUR = '(?:€|eur|euros?|\\$|usd|us\\$|£|gbp|r\\$|brl)';
const NUM = '(?:\\d{1,3}(?:[.,\\u00a0 ]\\d{3})+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?)';
const MONEY = new RegExp(`(?:${CUR}\\s?(-?${NUM})|(-?${NUM})\\s?${CUR})`, 'gi');

/** "1.234,56" / "1,234.56" / "1 234,56" / "12,5" → number. */
function parseNumber(str) {
  let s = String(str).replace(/[  ]/g, '');
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    const dec = lastDot > lastComma ? '.' : ',';
    const thou = dec === '.' ? ',' : '.';
    s = s.split(thou).join('').replace(dec, '.');
  } else if (lastComma >= 0 || lastDot >= 0) {
    const sep = lastComma >= 0 ? ',' : '.';
    const parts = s.split(sep);
    const tail = parts[parts.length - 1];
    // One separator followed by exactly three digits is a thousands separator.
    s = parts.length === 2 && tail.length !== 3 ? parts.join('.') : parts.join('');
  }
  const n = Number(s);
  return isNaN(n) ? null : Math.round(n * 100) / 100;
}

function findAmounts(text) {
  const out = [];
  const s = String(text || '');
  MONEY.lastIndex = 0;
  for (let m; (m = MONEY.exec(s));) {
    const n = parseNumber(m[1] || m[2]);
    if (n !== null && n > 0 && n < 1e7) out.push({ value: n, index: m.index, end: m.index + m[0].length });
  }
  return out;
}

const AMOUNT_KEYS = [
  'amount due', 'total due', 'balance due', 'payment of', 'amount of', 'new balance', 'total amount', 'amount paid',
  'please pay', 'minimum payment', 'total',
  'valor a pagar', 'montante a pagar', 'total a pagar', 'valor da fatura', 'valor da factura', 'montante',
  'importancia', 'valor pago', 'valor', 'total da fatura',
];

// ─── Dates ──────────────────────────────────────────────────────────────────

const MONTHS = {
  jan: 1, january: 1, janeiro: 1, feb: 2, february: 2, fev: 2, fevereiro: 2, mar: 3, march: 3, marco: 3,
  apr: 4, april: 4, abr: 4, abril: 4, may: 5, mai: 5, maio: 5, jun: 6, june: 6, junho: 6, jul: 7, july: 7, julho: 7,
  aug: 8, august: 8, ago: 8, agosto: 8, sep: 9, sept: 9, september: 9, set: 9, setembro: 9,
  oct: 10, october: 10, out: 10, outubro: 10, nov: 11, november: 11, novembro: 11,
  dec: 12, december: 12, dez: 12, dezembro: 12,
};
const MONTH_RE = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|');

const pad = (n) => String(n).padStart(2, '0');
function isoDate(y, m, d) {
  if (y < 100) y += 2000;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

const DATE_PATTERNS = [
  { re: /(\d{4})-(\d{1,2})-(\d{1,2})/, read: (m) => isoDate(+m[1], +m[2], +m[3]) },
  {
    re: /(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})\b/,
    read: (m, euro) => {
      const a = +m[1]; const b = +m[2]; const y = +m[3];
      if (a > 12) return isoDate(y, b, a);
      if (b > 12) return isoDate(y, a, b);
      return euro ? isoDate(y, b, a) : isoDate(y, a, b);
    },
  },
  { re: new RegExp(`(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:de\\s+)?(${MONTH_RE})\\.?,?\\s+(?:de\\s+)?(\\d{4})`, 'i'), read: (m) => isoDate(+m[3], MONTHS[m[2].toLowerCase()], +m[1]) },
  { re: new RegExp(`(${MONTH_RE})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})`, 'i'), read: (m) => isoDate(+m[3], MONTHS[m[1].toLowerCase()], +m[2]) },
];

function findDate(text, euro) {
  let best = null;
  for (const { re, read } of DATE_PATTERNS) {
    const m = re.exec(text);
    if (m) {
      const iso = read(m, euro);
      if (iso && (!best || m.index < best.index)) best = { iso, index: m.index };
    }
  }
  return best ? best.iso : null;
}

const DUE_KEYS = [
  'payment due', 'due date', 'due by', 'due on', 'pay by', 'please pay by', 'due',
  'data limite de pagamento', 'data limite', 'data de vencimento', 'vencimento', 'pagar ate', 'a pagar ate',
  'prazo de pagamento', 'pagamento ate', 'debito em',
];

/** First keyword hit in folded text; returns the index in the original text. */
function keywordHits(folded, keys) {
  const hits = [];
  for (const k of keys) {
    const re = new RegExp(`\\b${k.replace(/ /g, '\\s+')}\\b`, 'g');
    for (let m; (m = re.exec(folded));) hits.push({ index: m.index, end: m.index + m[0].length, key: k });
  }
  return hits.sort((a, b) => a.index - b.index);
}

/**
 * Best-effort amount and due date for the form. The amount is the first
 * currency figure just after an amount keyword (else the first one at all);
 * the due date the first date just after a "due" keyword.
 */
function suggest({ subject, text }) {
  // NFC first: fold() keeps string length only for precomposed text.
  const full = `${subject || ''}\n${text || ''}`.normalize('NFC');
  // fold() keeps string length for Latin text, so indexes line up.
  const folded = fold(full);
  const euro = /€|\beur\b|\beuros?\b/i.test(full) || /\b(fatura|factura|valor|pagamento|vencimento)\b/.test(folded);
  const amounts = findAmounts(full);

  let amount = null;
  let amountSource = null;
  for (const hit of keywordHits(folded, AMOUNT_KEYS)) {
    const a = amounts.find((x) => x.index >= hit.index && x.index - hit.end <= 80);
    if (a) { amount = a.value; amountSource = 'keyword'; break; }
  }
  if (amount === null && amounts.length) { amount = amounts[0].value; amountSource = 'first'; }

  let dueDate = null;
  for (const hit of keywordHits(folded, DUE_KEYS)) {
    const d = findDate(full.slice(hit.end, hit.end + 60), euro);
    if (d) { dueDate = d; break; }
  }

  const currency = /€|\beur\b/i.test(full) ? 'EUR' : /£|\bgbp\b/i.test(full) ? 'GBP' : /\$/.test(full) ? 'USD' : null;
  return { amount, amount_source: amountSource, due_date: dueDate, currency };
}

const excerpt = (text) => String(text || '').slice(0, EXCERPT_CHARS);

module.exports = {
  parseRaw, unwrapForward, classify, suggest, findAmounts, parseNumber, findDate, htmlToText, excerpt, fold, domainOf,
};
