import { describe, expect, it } from 'vitest';
import { DEFAULT_REFRESH_IDLE_TTL_MS } from '../config.js';
import type { OneBillSession } from '../types.js';
import {
  DAY_MS,
  OneBillDouble,
  TEST_CLIENT,
  buildProvider,
  clockAt,
  firestoreBacking,
  memoryBacking,
  signIn,
} from './helpers/oauth-flow.js';

const ACCESS_TTL_MS = 3600_000;

describe('refresh tokens expire after a period without use', () => {
  it('a refresh token unused for the whole idle lifetime is refused, and its family is removed', async () => {
    const clock = clockAt();
    const provider = buildProvider(memoryBacking(clock), { clock, upstream: new OneBillDouble() });
    const issued = await signIn(provider);

    clock.now += DEFAULT_REFRESH_IDLE_TTL_MS;
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!)).rejects.toThrow(
      /expired after a period without use/,
    );
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!)).rejects.toThrow(
      /Refresh token is invalid/,
    );
  });

  it('a refresh one day before the limit succeeds and restarts the window', async () => {
    const clock = clockAt();
    const provider = buildProvider(memoryBacking(clock), { clock, upstream: new OneBillDouble() });
    const issued = await signIn(provider);

    clock.now += DEFAULT_REFRESH_IDLE_TTL_MS - DAY_MS;
    const renewed = await provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!);

    // 178 days after sign-in, but only 89 after the last use: the window slid.
    clock.now += DEFAULT_REFRESH_IDLE_TTL_MS - DAY_MS;
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, renewed.refresh_token!)).resolves.toMatchObject({
      token_type: 'Bearer',
    });
  });

  it('the idle lifetime is configurable', async () => {
    const clock = clockAt();
    const provider = buildProvider(memoryBacking(clock), {
      clock,
      upstream: new OneBillDouble(),
      refreshIdleTtlMs: 7 * DAY_MS,
    });
    const issued = await signIn(provider);

    clock.now += 7 * DAY_MS;
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!)).rejects.toThrow(/expired/);
  });

  it('a token minted before last-use tracking counts as used now: accepted, and its window starts at that use', async () => {
    const clock = clockAt();
    const backing = memoryBacking(clock);
    const provider = buildProvider(backing, { clock, upstream: new OneBillDouble() });
    const session: OneBillSession = { accessToken: 'ob-legacy', refreshToken: 'ob-refresh-legacy', username: 'csr.user' };
    const legacy = await backing.tokens.issue({
      accessToken: 'legacy-access',
      refreshToken: 'legacy-refresh',
      clientId: TEST_CLIENT.client_id,
      expiresAt: clock.now + ACCESS_TTL_MS,
      session,
    });
    await backing.upstreamGrants!.put(legacy.refreshFamilyId!, session, clock.now + ACCESS_TTL_MS);

    // Far past the lifetime measured from the grant's write: the legacy token is still accepted.
    clock.now += DEFAULT_REFRESH_IDLE_TTL_MS + DAY_MS;
    const renewed = await provider.exchangeRefreshToken(TEST_CLIENT, 'legacy-refresh');

    // The window runs from that use now: 89 days later it is still open, 90 days later it is spent.
    clock.now += DEFAULT_REFRESH_IDLE_TTL_MS - DAY_MS;
    const again = await provider.exchangeRefreshToken(TEST_CLIENT, renewed.refresh_token!);
    clock.now += DEFAULT_REFRESH_IDLE_TTL_MS;
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, again.refresh_token!)).rejects.toThrow(/expired/);
  });

  it('a legacy token used within the window is accepted, then tracks its own last use', async () => {
    const clock = clockAt();
    const backing = memoryBacking(clock);
    const provider = buildProvider(backing, { clock, upstream: new OneBillDouble() });
    const session: OneBillSession = { accessToken: 'ob-legacy', refreshToken: 'ob-refresh-legacy', username: 'csr.user' };
    const legacy = await backing.tokens.issue({
      accessToken: 'legacy-access',
      refreshToken: 'legacy-refresh',
      clientId: TEST_CLIENT.client_id,
      expiresAt: clock.now + ACCESS_TTL_MS,
      session,
    });
    await backing.upstreamGrants!.put(legacy.refreshFamilyId!, session, clock.now + ACCESS_TTL_MS);

    clock.now += 30 * DAY_MS;
    const renewed = await provider.exchangeRefreshToken(TEST_CLIENT, 'legacy-refresh');
    expect(renewed.refresh_token).toBeTruthy();
  });

  it('an access token that has expired, and was verified, does not end its refresh token', async () => {
    const clock = clockAt();
    const provider = buildProvider(memoryBacking(clock), { clock, upstream: new OneBillDouble() });
    const issued = await signIn(provider);

    clock.now += 2 * ACCESS_TTL_MS;
    await expect(provider.verifyAccessToken(issued.access_token)).rejects.toThrow(/expired/);
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!)).resolves.toMatchObject({
      token_type: 'Bearer',
    });
  });

  it('the same holds on the Firestore backing', async () => {
    const clock = clockAt();
    const provider = buildProvider(firestoreBacking(clock), { clock, upstream: new OneBillDouble() });
    const issued = await signIn(provider);

    clock.now += 2 * ACCESS_TTL_MS;
    await expect(provider.verifyAccessToken(issued.access_token)).rejects.toThrow(/expired/);
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!)).resolves.toMatchObject({
      token_type: 'Bearer',
    });
  });
});
