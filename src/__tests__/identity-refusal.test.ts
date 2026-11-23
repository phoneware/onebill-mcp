import { describe, expect, it } from 'vitest';
import {
  Backing,
  OneBillDouble,
  TEST_CLIENT,
  buildProvider,
  clockAt,
  firestoreBacking,
  memoryBacking,
  signIn,
  sleep,
  waitFor,
} from './helpers/oauth-flow.js';

/** The MCP family a refresh token belongs to. */
async function familyOf(backing: Backing, refreshToken: string): Promise<string> {
  const lookup = await backing.tokens.lookupRefresh(refreshToken);
  if (lookup.status !== 'active' && lookup.status !== 'retry') throw new Error(`no active family for ${lookup.status}`);
  return lookup.familyId;
}

describe('a user OneBill no longer accepts is refused without losing the sign-in', () => {
  it('a refused refresh is invalid_grant, not a transient failure', async () => {
    const clock = clockAt();
    const upstream = new OneBillDouble();
    const provider = buildProvider(memoryBacking(clock), { clock, upstream });
    const issued = await signIn(provider);

    upstream.mode = 'refusing';
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!)).rejects.toMatchObject({
      errorCode: 'invalid_grant',
    });
  });

  it('a refusal leaves the refresh token unconsumed, so it works once OneBill accepts the user again', async () => {
    const clock = clockAt();
    const upstream = new OneBillDouble();
    const provider = buildProvider(memoryBacking(clock), { clock, upstream });
    const issued = await signIn(provider);

    upstream.mode = 'refusing';
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!)).rejects.toThrow(/no longer accepts/);
    await expect(provider.verifyAccessToken(issued.access_token)).resolves.toMatchObject({ clientId: TEST_CLIENT.client_id });

    upstream.mode = 'healthy';
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!)).resolves.toMatchObject({
      token_type: 'Bearer',
    });
  });

  it('a refusal seen on /mcp keeps the MCP family, so the sign-in resumes after reactivation', async () => {
    const clock = clockAt();
    const upstream = new OneBillDouble();
    const backing = memoryBacking(clock);
    const provider = buildProvider(backing, { clock, upstream });
    const issued = await signIn(provider);

    upstream.mode = 'refusing';
    await expect(provider.sessionFor(issued.access_token, { forceRefresh: true })).resolves.toBeUndefined();
    expect(await backing.tokens.getByAccessToken(issued.access_token)).toBeDefined();

    upstream.mode = 'healthy';
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!)).resolves.toMatchObject({
      token_type: 'Bearer',
    });
  });

  it('an unavailable OneBill proceeds while the upstream grant is still valid (C4), and rotates the token', async () => {
    const clock = clockAt();
    const upstream = new OneBillDouble();
    const provider = buildProvider(memoryBacking(clock), { clock, upstream });
    const issued = await signIn(provider);

    upstream.mode = 'unavailable';
    const renewed = await provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!);
    expect(renewed.refresh_token).not.toBe(issued.refresh_token);
  });

  it('an unavailable OneBill once the grant has expired is temporarily_unavailable, and the token survives it', async () => {
    const clock = clockAt();
    const upstream = new OneBillDouble();
    const provider = buildProvider(memoryBacking(clock), { clock, upstream });
    const issued = await signIn(provider);

    clock.now += 2 * 3600_000;
    upstream.mode = 'unavailable';
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!)).rejects.toMatchObject({
      errorCode: 'temporarily_unavailable',
    });

    upstream.mode = 'healthy';
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!)).resolves.toMatchObject({
      token_type: 'Bearer',
    });
  });


  it('a grant record that is gone revokes the family, since nothing is left to renew', async () => {
    const clock = clockAt();
    const backing = memoryBacking(clock);
    const provider = buildProvider(backing, { clock, upstream: new OneBillDouble() });
    const issued = await signIn(provider);

    await backing.upstreamGrants!.delete(await familyOf(backing, issued.refresh_token!));
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!)).rejects.toThrow(
      /Upstream OneBill grant revoked/,
    );
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!)).rejects.toThrow(
      /Refresh token is invalid/,
    );
  });

  it('a waiter whose lease holder is refused does not rotate the token', async () => {
    const clock = clockAt();
    const upstream = new OneBillDouble();
    const backing = firestoreBacking(clock);
    const provider = buildProvider(backing, { clock, upstream });
    const issued = await signIn(provider);

    // The first refresh holds the lease while OneBill is still answering it.
    upstream.mode = 'refusing';
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    upstream.gate = gate;
    const holder = provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!).then(
      () => 'rotated',
      (err: Error & { errorCode?: string }) => err.errorCode,
    );
    await waitFor(() => upstream.refreshCalls === 1);

    // A second refresh arrives while the lease is held, and waits on it.
    const waiter = provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!).then(
      () => 'rotated',
      (err: Error & { errorCode?: string }) => err.errorCode,
    );
    await sleep(250);
    release();

    expect(await holder).toBe('invalid_grant');
    expect(await waiter).toBe('invalid_grant');

    upstream.mode = 'healthy';
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, issued.refresh_token!)).resolves.toMatchObject({
      token_type: 'Bearer',
    });
  });
});
