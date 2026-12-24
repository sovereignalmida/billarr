/**
 * Branded environment variables. The app was renamed from Billarr to Billkeep;
 * BILLKEEP_<NAME> is the current spelling and BILLARR_<NAME> still works so
 * existing installs keep running unchanged. When both are set, BILLKEEP_ wins.
 * An empty value counts as unset. With `valid`, a value that fails it is
 * skipped too, so a placeholder BILLKEEP_ value cannot hide a working legacy one.
 */
const PREFIX = 'BILLKEEP_';
const LEGACY_PREFIX = 'BILLARR_';

function brandEnv(name, valid = Boolean) {
  for (const v of [process.env[PREFIX + name], process.env[LEGACY_PREFIX + name]]) {
    if (v && valid(v)) return v;
  }
  return undefined;
}

/** Branded vars whose BILLKEEP_ value is set but fails `valid`. */
function invalidEnv(checks) {
  return Object.entries(checks).filter(([n, valid]) => process.env[PREFIX + n] && !valid(process.env[PREFIX + n])).map(([n]) => n);
}

/** Names of branded vars that are set only under the legacy prefix. */
function legacyOnlyEnv(names) {
  return names.filter((n) => !process.env[PREFIX + n] && process.env[LEGACY_PREFIX + n]);
}

module.exports = { brandEnv, legacyOnlyEnv, invalidEnv };
