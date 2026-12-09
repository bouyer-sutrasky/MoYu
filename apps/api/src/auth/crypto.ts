import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt } from 'node:crypto';

/** Unambiguous alphabet: no 0/O, 1/I/L, so a printed code is easy to re-enter. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 12;
const CIPHER_PREFIX = 'v1';

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function hashSecret(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function deriveAesKey(secret: string): Buffer {
  return createHash('sha256').update(`moyu:aes-256-gcm:v1:${secret}`, 'utf8').digest();
}

/** Encrypts a sensitive credential at rest with AES-256-GCM. */
export function encryptSecret(plaintext: string, secret: string): string {
  const key = deriveAesKey(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    CIPHER_PREFIX,
    iv.toString('base64url'),
    tag.toString('base64url'),
    encrypted.toString('base64url'),
  ].join(':');
}

/** Decrypts a credential produced by `encryptSecret`. */
export function decryptSecret(ciphertext: string, secret: string): string {
  const parts = ciphertext.split(':');
  if (parts.length !== 4 || parts[0] !== CIPHER_PREFIX) {
    throw new Error('Stored credential ciphertext has an unsupported format');
  }
  const key = deriveAesKey(secret);
  const iv = Buffer.from(parts[1] ?? '', 'base64url');
  const tag = Buffer.from(parts[2] ?? '', 'base64url');
  const payload = Buffer.from(parts[3] ?? '', 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(payload), decipher.final()]).toString('utf8');
}

/** Produces a non-sensitive display preview such as `github_pat_...abcd`. */
export function maskTokenPreview(token: string): string {
  const trimmed = token.trim();
  const tail = trimmed.slice(-4);
  if (trimmed.startsWith('github_pat_')) return `github_pat_...${tail}`;
  if (trimmed.startsWith('ghp_')) return `ghp_...${tail}`;
  if (trimmed.startsWith('gho_')) return `gho_...${tail}`;
  if (trimmed.startsWith('ghu_')) return `ghu_...${tail}`;
  return `***...${tail}`;
}

/**
 * Generates a 12-character (~59 bit) one-time binding code, grouped for reading.
 * Only its SHA-256 digest is persisted.
 */
export function generateBootstrapCode(): string {
  let raw = '';
  for (let index = 0; index < CODE_LENGTH; index += 1) {
    raw += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

export function normalizeBootstrapCode(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function safeEqualText(left: string, right: string): boolean {
  if (left.length !== right.length) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}
