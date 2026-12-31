import { describe, expect, it } from 'vitest';
import {
  generateOpaqueToken,
  hashOpaqueToken,
  signAccessToken,
  verifyAccessToken,
} from '../../src/utils/tokens.js';

const SECRET = 'unit-test-access-secret-0123456789abcdef0123456789abcdef';

describe('token utilities', () => {
  it('generates 256-bit opaque tokens with unique values', () => {
    const a = generateOpaqueToken();
    const b = generateOpaqueToken();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThanOrEqual(40);
  });

  it('hashes opaque tokens deterministically (sha256)', () => {
    const token = generateOpaqueToken();
    expect(hashOpaqueToken(token)).toBe(hashOpaqueToken(token));
    expect(hashOpaqueToken(token)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('signs and verifies an access token roundtrip', async () => {
    const token = await signAccessToken({
      claims: {
        sub: '11111111-1111-1111-1111-111111111111',
        org: '22222222-2222-2222-2222-222222222222',
        branch: null,
        session: '33333333-3333-3333-3333-333333333333',
        method: 'password',
        isSuperAdmin: false,
      },
      secret: SECRET,
      ttlSeconds: 60,
    });
    const claims = await verifyAccessToken(token, SECRET);
    expect(claims).not.toBeNull();
    expect(claims.sub).toBe('11111111-1111-1111-1111-111111111111');
    expect(claims.org).toBe('22222222-2222-2222-2222-222222222222');
    expect(claims.session).toBe('33333333-3333-3333-3333-333333333333');
    expect(claims.method).toBe('password');
  });

  it('rejects tampered/expired tokens and wrong secrets', async () => {
    const token = await signAccessToken({
      claims: {
        sub: 'u',
        org: 'o',
        branch: null,
        session: 's',
        method: 'password',
        isSuperAdmin: false,
      },
      secret: SECRET,
      ttlSeconds: -1, // already expired
    });
    expect(await verifyAccessToken(token, SECRET)).toBeNull();
    expect(await verifyAccessToken('garbage.token.value', SECRET)).toBeNull();

    const fresh = await signAccessToken({
      claims: {
        sub: 'u',
        org: 'o',
        branch: null,
        session: 's',
        method: 'pin',
        isSuperAdmin: false,
      },
      secret: SECRET,
      ttlSeconds: 60,
    });
    expect(await verifyAccessToken(fresh, 'wrong-secret-value-0123456789abcdef0123456789')).toBeNull();
  });
});
