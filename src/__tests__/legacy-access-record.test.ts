import { describe, expect, it, vi } from 'vitest';
import { FakeFirestore } from '../../test-support/fake-firestore.js';
import { createStores } from '../auth/stores.js';
import { OneBillAuthProvider } from '../auth/onebill-auth-provider.js';
import { OneBillDouble, TEST_CLIENT, TEST_SESSION_SECRET, clockAt } from './helpers/oauth-flow.js';

/**
 * The Firestore client that createStores constructs is swapped for the repo's fake, so this
 * test exercises the production token mapping and collection names, not a copy of them.
 */
const seam = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@google-cloud/firestore', () => ({
  Firestore: class FirestoreForLegacyShape {
    constructor() {
      return seam.db as object;
    }
  },
}));

describe('a legacy access-token record that still carries its refresh token', () => {
  it('is migrated into a durable refresh record on first refresh, and the session carries on', async () => {
    const fake = new FakeFirestore();
    seam.db = fake;
    const clock = clockAt(Date.now());
    const upstream = new OneBillDouble();
    const stores = await createStores({ GOOGLE_CLOUD_PROJECT: 'legacy-shape-test' });

    // The shape before refresh families existed: the access-token record holds the refresh token and
    // the OneBill session. There is no refresh record and no refreshFamilyId.
    await fake.collection('onebill_mcp_tokens').doc('legacy-access-token').set({
      accessToken: 'legacy-access-token',
      refreshToken: 'legacy-refresh-token',
      clientId: TEST_CLIENT.client_id,
      expiresAt: clock.now + 3600_000,
      session: { accessToken: 'ob-legacy-access', refreshToken: 'ob-legacy-refresh', username: 'csr.user' },
    });

    const provider = new OneBillAuthProvider({
      config: {
        host: 'https://phoneware.mycloudbill.com',
        clientId: 'client-abc',
        clientSecret: 'secret-xyz',
        tenantId: 'phoneware',
        adapter: upstream.adapter,
      },
      tokens: stores.tokens,
      clients: stores.clients,
      codes: stores.codes,
      upstreamGrants: stores.upstreamGrants,
      sessionSecret: TEST_SESSION_SECRET,
      now: () => clock.now,
    });

    const renewed = await provider.exchangeRefreshToken(TEST_CLIENT, 'legacy-refresh-token');
    expect(renewed.refresh_token).toBeTruthy();

    // The record is now a durable refresh record in its own family.
    const migrated = await stores.tokens.lookupRefresh(renewed.refresh_token!);
    expect(migrated.status).toBe('active');

    // The rotation retired the legacy access-token record.
    expect(await stores.tokens.getByAccessToken('legacy-access-token')).toBeUndefined();

    // The successor keeps working.
    await expect(provider.exchangeRefreshToken(TEST_CLIENT, renewed.refresh_token!)).resolves.toMatchObject({
      token_type: 'Bearer',
    });
  });
});
