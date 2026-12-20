/**
 * Which account an email belongs to (spec §6.4), in priority order:
 *   1. a sender rule for the exact address
 *   2. a sender rule for the domain ('@vendor.com', subdomains included)
 *   3. the account's last-4 reference in the subject/body AND a vendor-name
 *      word in the sender's name or domain
 * A rule shared by several accounts (one utility, several properties) is
 * narrowed by the last-4 reference; if that doesn't settle it, the mail stays
 * unmatched and the candidates are offered. Unmatched mail never creates or
 * changes anything.
 */
const { dbAll } = require('../../db');
const { fold } = require('./parse');

const GENERIC = new Set(['the', 'and', 'inc', 'llc', 'ltd', 'lda', 'sa', 'co', 'company', 'services', 'service', 'bill', 'billing']);

function vendorWords(name) {
  return fold(name).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !GENERIC.has(w));
}

const domainMatches = (domain, pattern) => {
  const d = pattern.replace(/^@/, '');
  return domain === d || domain.endsWith(`.${d}`);
};

function narrowByRef(accounts, haystack) {
  const withRef = accounts.filter((a) => a.account_ref && haystack.includes(a.account_ref));
  return withRef.length === 1 ? withRef[0] : null;
}

async function matchAccount(db, { address, domain, name, subject, text }) {
  const rules = await dbAll(
    db,
    `SELECT s.pattern, a.* FROM account_senders s JOIN accounts a ON a.id = s.account_id WHERE a.archived = 0`
  );
  const haystack = `${subject || ''}\n${text || ''}`;
  const addr = String(address || '').toLowerCase();
  const dom = String(domain || '').toLowerCase();

  for (const [method, hits] of [
    ['address', rules.filter((r) => r.pattern === addr)],
    ['domain', rules.filter((r) => r.pattern.startsWith('@') && domainMatches(dom, r.pattern))],
  ]) {
    const accounts = [...new Map(hits.map((r) => [r.id, r])).values()];
    if (accounts.length === 1) return { account_id: accounts[0].id, method, candidates: [] };
    if (accounts.length > 1) {
      const one = narrowByRef(accounts, haystack);
      if (one) return { account_id: one.id, method: `${method}+ref`, candidates: [] };
      return { account_id: null, method: null, candidates: accounts.map((a) => a.id) };
    }
  }

  // 3. Last-4 reference plus vendor name in the sender.
  const accounts = await dbAll(db, 'SELECT * FROM accounts WHERE archived = 0 AND account_ref IS NOT NULL');
  const sender = fold(`${name || ''} ${dom}`);
  const byRef = accounts.filter((a) => haystack.includes(a.account_ref)
    && vendorWords(`${a.vendor} ${a.name}`).some((w) => sender.includes(w)));
  if (byRef.length === 1) return { account_id: byRef[0].id, method: 'ref', candidates: [] };
  return { account_id: null, method: null, candidates: byRef.map((a) => a.id) };
}

module.exports = { matchAccount, domainMatches, vendorWords };
