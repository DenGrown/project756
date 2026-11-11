import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from './password.js';

describe('local password hashing', () => {
  it('stores scrypt parameters and verifies the original password', async () => {
    const stored = await hashPassword('correct horse battery staple');
    expect(stored.startsWith('scrypt$16384$8$1$')).toBe(true);
    await expect(verifyPassword('correct horse battery staple', stored)).resolves.toBe(true);
  });

  it('rejects a wrong password and malformed hashes', async () => {
    const stored = await hashPassword('correct horse battery staple');
    await expect(verifyPassword('wrong password', stored)).resolves.toBe(false);
    await expect(verifyPassword('anything', 'plain-text')).resolves.toBe(false);
    await expect(verifyPassword('anything', 'scrypt$1$2$3$bad$bad')).resolves.toBe(false);
  });
});
