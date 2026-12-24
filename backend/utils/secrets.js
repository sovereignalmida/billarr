/**
 * Secrets at rest (IMAP password, later API keys): AES-256-GCM with a key
 * derived from env BILLKEEP_SECRET_KEY (legacy name BILLARR_SECRET_KEY
 * still accepted). Stored as "v1:<iv>:<tag>:<ciphertext>"
 * (base64 parts). Without the env key nothing can be stored or read, and
 * features that need a secret refuse to start.
 */
const crypto = require('crypto');
const { brandEnv } = require('./env');

const validSecretKey = (v) => v.length >= 16;

function key() {
  const raw = brandEnv('SECRET_KEY', validSecretKey);
  if (!raw) return null;
  return crypto.createHash('sha256').update(raw).digest();
}

const secretKeyConfigured = () => key() !== null;

function encryptSecret(plain) {
  const k = key();
  if (!k) throw new Error('BILLKEEP_SECRET_KEY is not set (16+ characters)');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', k, iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}

function decryptSecret(stored) {
  if (!stored) return null;
  const k = key();
  if (!k) throw new Error('BILLKEEP_SECRET_KEY is not set (16+ characters)');
  const [v, iv, tag, ct] = String(stored).split(':');
  if (v !== 'v1' || !iv || !tag || ct === undefined) throw new Error('Stored secret has an unknown format');
  const decipher = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  try {
    return Buffer.concat([decipher.update(Buffer.from(ct, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('Stored secret could not be decrypted (was BILLKEEP_SECRET_KEY changed?)');
  }
}

module.exports = { encryptSecret, decryptSecret, secretKeyConfigured, validSecretKey };
