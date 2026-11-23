import { describe, expect, it } from 'vitest';
import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import { OneBillClient } from '../onebill-client.js';
import { OneBillError } from '../types.js';
import { classifyUpstreamTokenResponse } from '../auth/kit/errors.js';

/** An adapter that answers every request with the same status and body. */
function answer(status: number, body: unknown) {
  return async (config: AxiosRequestConfig): Promise<AxiosResponse> => ({
    data: body,
    status,
    statusText: String(status),
    headers: {},
    config: config as never,
  });
}

const CONFIG = {
  host: 'https://phoneware.mycloudbill.com',
  clientId: 'client-abc',
  clientSecret: 'secret-xyz',
  tenantId: 'phoneware',
};

const SESSION = { accessToken: 'old-access', refreshToken: 'old-refresh', username: 'csr.user' };

describe('a token answer without a bearer is never stored as a session', () => {
  it('a 200 refresh carrying an invalid_grant body is an error, and classifies as a refusal', async () => {
    const client = new OneBillClient({
      ...CONFIG,
      adapter: answer(200, { error: 'invalid_grant', error_description: 'Bad Credentials' }),
    });

    const error: unknown = await client.refresh(SESSION).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(OneBillError);
    const refusal = error as OneBillError;
    expect(classifyUpstreamTokenResponse(refusal.status ?? 0, refusal.body)).toBe('definitive');
  });

  it('a 200 refresh with an empty body is an error, and stays transient', async () => {
    const client = new OneBillClient({ ...CONFIG, adapter: answer(200, {}) });

    const error: unknown = await client.refresh(SESSION).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(OneBillError);
    const failure = error as OneBillError;
    expect(classifyUpstreamTokenResponse(failure.status ?? 0, failure.body)).toBe('transient');
  });

  it('a 200 refresh with a bearer is a session', async () => {
    const client = new OneBillClient({
      ...CONFIG,
      adapter: answer(200, { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }),
    });

    const session = await client.refresh(SESSION);
    expect(session.accessToken).toBe('new-access');
    expect(session.refreshToken).toBe('new-refresh');
  });

  it('a 200 login without a bearer is an error, not a signed-in session', async () => {
    const client = new OneBillClient({ ...CONFIG, adapter: answer(200, { error: 'invalid_grant' }) });

    await expect(client.authenticate('csr.user', 'hunter2')).rejects.toThrow(/returned no access token/);
  });
});
