import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const enterpriseUsername = z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{2,31}$/).toLowerCase();
export const enterprisePassword = z.string().min(8).max(128).regex(/\S/);

// Version the work factor with the stored value. Use the asynchronous API to
// avoid blocking unrelated requests while checking a password.
const scheme = 'scrypt-v1';
const cost = { N: 32768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 };
const derive = (password: string, salt: Buffer) => new Promise<Buffer>((resolve, reject) => {
  scrypt(password, salt, 32, cost, (error, result) => error ? reject(error) : resolve(result));
});

export async function hashEnterprisePassword(password: string) {
  const salt = randomBytes(16);
  const hash = await derive(password, salt);
  return [scheme, salt.toString('base64'), hash.toString('base64')].join('$');
}

export async function matchesEnterprisePassword(password: string, stored?: string) {
  const [version, salt, hash] = stored?.split('$') ?? [];
  // Do the same expensive work even when no such account exists.
  const actual = await derive(password, salt ? Buffer.from(salt, 'base64') : Buffer.alloc(16));
  const expected = Buffer.from(hash ?? '', 'base64');
  return version === scheme && expected.length === actual.length && timingSafeEqual(expected, actual);
}
