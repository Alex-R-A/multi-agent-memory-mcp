import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync } from 'node:crypto';
import { fail } from './database.js';

const SALT = 16;
const IV = 12;
const TAG = 16;

function keyFor(salt) {
  if (!process.env.MEMORY_KEY) {
    fail('MEMORY_KEY is not set in this environment, so secrets cannot be opened or saved. Nothing was done.', 'LOCKED');
  }
  return scryptSync(process.env.MEMORY_KEY, salt, 32);
}

export function seal(text) {
  const salt = randomBytes(SALT);
  const iv = randomBytes(IV);
  const cipher = createCipheriv('aes-256-gcm', keyFor(salt), iv);
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([salt, iv, cipher.getAuthTag(), data]);
}

export function unseal(sealed) {
  const salt = sealed.subarray(0, SALT);
  const iv = sealed.subarray(SALT, SALT + IV);
  const tag = sealed.subarray(SALT + IV, SALT + IV + TAG);
  const decipher = createDecipheriv('aes-256-gcm', keyFor(salt), iv, { authTagLength: TAG });
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(sealed.subarray(SALT + IV + TAG)), decipher.final()]).toString('utf8');
  } catch {
    return fail('MEMORY_KEY is not the key this secret was saved with.', 'WRONG_KEY');
  }
}

// Recognises a repeated call. A plain hash would let anyone holding the database test guesses of a short password,
// so the key goes into it, stretched as slowly as for the secrets themselves.
let stretched = { from: '', key: '' };
export function fingerprint(call) {
  const from = process.env.MEMORY_KEY ?? '';
  if (stretched.from !== from) stretched = { from, key: from && scryptSync(from, 'memoria-maxima call', 32) };
  return createHmac('sha256', stretched.key).update(call).digest('hex');
}

// Name, summary, tags and reason stay readable and searchable, so a password must not be repeated there. Any word of at
// least 8 characters with a digit may be one, wherever it stands: password=X, {"token":"X"}, user:X, X. Addresses, paths
// and dates may be repeated, unless the word before them says that they are the password.
const LABEL = /(?:pass\w*|pwd|token|secret|key)$/i;
const PATH = /^(?:[a-z][\w+.-]*:\/\/|~?\.{0,2}\/)/i;
const ADDRESS = /^(?:[\w.+-]+@[\w.-]+(?::.*)?|(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?(?:\/.*)?|\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/.*)?|[\w-]+:\d{1,5}|\d{4}-\d\d-\d\d(?:T.*)?)$/;

function possiblePasswords(content) {
  const whole = content.split(/\s+/).filter((word) => !/[:/@]/.test(word) && !ADDRESS.test(word));
  const parts = content.split(/[\s"'`*=,;(){}<>[\]|]+/).map((part) => part.replace(/[.:!?]+$/, '')).filter(Boolean);
  const inside = parts.flatMap((part, k) => {
    const label = parts[k - 1]?.toLowerCase() === 'is' ? parts[k - 2] : parts[k - 1];
    if (PATH.test(part)) return /:\/\/[^:/@]*:([^@]+)@/.exec(part)?.slice(1) ?? [];
    return ADDRESS.test(part) && parts.length > 1 && !LABEL.test(label ?? '') ? [] : [part, ...part.split(':')];
  });
  return [...whole, ...inside].filter((word) => word.length >= 8 && /\d/.test(word));
}

export function exposes(content, visible) {
  const shown = visible.toLowerCase();
  return possiblePasswords(content).some((word) => shown.includes(word.toLowerCase()));
}

export function refuseExposed(content, visible) {
  if (exposes(content, visible)) fail('Part of the secret is in name, about, tags or why, which are not encrypted. Nothing was saved.');
}

// Passwords and keys as they appear in notes about servers. It finds the usual forms, not every possible one.
const CREDENTIALS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY/,
  /\b(?:sk-[\w-]{16,}|gh[pousr]_\w{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[\w-]{10,}|AIza[\w-]{30,}|eyJ[\w-]{20,}\.[\w-]{10,})/,
  /\bsshpass\s+-p\s*["']?[^\s<$`"']/,
  /\s(?:-u|--user)[\s=]+["']?[\w.@-]+:[^\s<$"'`]{3,}/,
  /\b\w+:\/\/[^\s:/@<$`]+:[^\s:/@<>{}$*`]{3,}@/,
  /\b[A-Z][A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|KEY)\s*=\s*["']?(?=[^\s"'`]*\d)(?=[^\s"'`]*[a-zA-Z])[^\s"'`<$]{8,}/,
  /\b(?:password|passwd|passphrase|pwd|api[_ -]?key|secret)\b["'`*]*\s*(?:[:=]|\bis\b)\s*["'`]*(?=[^\s"'`,;)]*\d)(?=[^\s"'`,;)]*[a-z])[^\s"'`,;)<$]{6,}/i,
];
export const holdsCredential = (text) => CREDENTIALS.some((pattern) => pattern.test(text));

export const looksSecret = (file) =>
  /(^|\/)(\.env(\..*)?|id_(rsa|ed25519|ecdsa)|.*\.(pem|key|p12|pfx)|credentials(\.json)?|\.netrc|\.npmrc)$/i.test(file);
