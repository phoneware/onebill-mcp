import { describe, expect, it } from 'vitest';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { OneBillAuthProvider } from '../auth/onebill-auth-provider.js';
import { StoreUnavailableError } from '../auth/kit/errors.js';
import { FirestoreCodeStore } from '../auth/stores.js';
import { FakeFirestore } from '../../test-support/fake-firestore.js';
import {
  type Backing,
  DAY_MS,
  OneBillDouble,
  PKCE_VERIFIER,
  REDIRECT_URI,
  TEST_CLIENT,
  authorizationCodeFor,
  buildProvider,
  clockAt,
  firestoreBacking,
  memoryBacking,
} from './helpers/oauth-flow.js';

const CODE_TTL_MS = 5 * 60_000;

function exchange(provider: OneBillAuthProvider, code: string, redirectUri = REDIRECT_URI) {
  return provider.exchangeAuthorizationCode(TEST_CLIENT, code, PKCE_VERIFIER, redirectUri);
}

describe('authorization codes are single-use', () => {
  it('a code exchanges once and a second presentation is refused', async () => {
    const clock = clockAt();
    const provider = buildProvider(memoryBacking(clock), { clock, upstream: new OneBillDouble() });
    const code = await authorizationCodeFor(provider);

    await expect(exchange(provider, code)).resolves.toMatchObject({ token_type: 'Bearer' });
    await expect(exchange(provider, code)).rejects.toThrow(/already been used/);
  });

  it('concurrent exchanges of one code: exactly one succeeds', async () => {
    const clock = clockAt();
    const provider = buildProvider(firestoreBacking(clock), { clock, upstream: new OneBillDouble() });
    const code = await authorizationCodeFor(provider);

    const results = await Promise.allSettled([
      exchange(provider, code),
      exchange(provider, code),
      exchange(provider, code),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  });

  it('a replayed code revokes the family its first exchange issued', async () => {
    const clock = clockAt();
    const provider = buildProvider(memoryBacking(clock), { clock, upstream: new OneBillDouble() });
    const code = await authorizationCodeFor(provider);
    const first = await exchange(provider, code);

    await expect(exchange(provider, code)).rejects.toThrow(/already been used/);

    await expect(provider.verifyAccessToken(first.access_token)).rejects.toThrow();
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, first.refresh_token!)).rejects.toThrow();
  });

  it('a code presented with another redirect_uri is refused, and is not spent by the attempt', async () => {
    const clock = clockAt();
    const provider = buildProvider(memoryBacking(clock), { clock, upstream: new OneBillDouble() });
    const code = await authorizationCodeFor(provider);

    await expect(exchange(provider, code, 'https://attacker.example/callback')).rejects.toThrow(/redirect_uri/);
    await expect(exchange(provider, code)).resolves.toMatchObject({ token_type: 'Bearer' });
  });

  it('a code presented by another client is refused, and is not spent by the attempt', async () => {
    const clock = clockAt();
    const provider = buildProvider(memoryBacking(clock), { clock, upstream: new OneBillDouble() });
    const code = await authorizationCodeFor(provider);
    const otherClient = { client_id: 'some-other-client', redirect_uris: [REDIRECT_URI] } as unknown as OAuthClientInformationFull;

    await expect(provider.exchangeAuthorizationCode(otherClient, code, PKCE_VERIFIER, REDIRECT_URI)).rejects.toThrow(
      /different client/,
    );
    await expect(exchange(provider, code)).resolves.toMatchObject({ token_type: 'Bearer' });
  });

  it('an expired code is refused', async () => {
    const clock = clockAt();
    const provider = buildProvider(memoryBacking(clock), { clock, upstream: new OneBillDouble() });
    const code = await authorizationCodeFor(provider);

    clock.now += CODE_TTL_MS + 1;
    await expect(exchange(provider, code)).rejects.toThrow(/invalid or expired/);
  });

  it('a code store outage fails closed: no tokens are issued', async () => {
    const clock = clockAt();
    const backing = memoryBacking(clock);
    const outage: Backing = {
      ...backing,
      codes: {
        claim: async () => {
          throw new StoreUnavailableError('code store is down');
        },
        familyFor: async () => undefined,
      },
    };
    const provider = buildProvider(outage, { clock, upstream: new OneBillDouble() });
    const code = await authorizationCodeFor(provider);

    await expect(exchange(provider, code)).rejects.toMatchObject({ errorCode: 'temporarily_unavailable' });
    expect(await backing.tokens.getByAccessToken('anything')).toBeUndefined();
  });

  it('the Firestore code store claims each code exactly once', async () => {
    const fake = new FakeFirestore();
    const store = new FirestoreCodeStore(fake as never);

    expect(await store.claim('code-1', { familyId: 'family-a', expiresAt: DAY_MS })).toBe(true);
    expect(await store.claim('code-1', { familyId: 'family-b', expiresAt: DAY_MS })).toBe(false);
    expect(await store.familyFor('code-1')).toBe('family-a');
    expect(await store.familyFor('never-claimed')).toBeUndefined();
  });
});
