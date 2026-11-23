import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REFRESH_IDLE_TTL_MS,
  assertSessionSecret,
  readRefreshIdleTtlMs,
  readSessionSecret,
} from '../config.js';
import { createStores } from '../auth/stores.js';
import { createApp } from '../http-server.js';
import { TEST_SESSION_SECRET } from './helpers/oauth-flow.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const SERVICE_ENV = {
  ONEBILL_HOST: 'https://phoneware.mycloudbill.com',
  ONEBILL_CLIENT_ID: 'client-abc',
  ONEBILL_CLIENT_SECRET: 'secret-xyz',
  ONEBILL_TENANT_ID: 'phoneware',
  MCP_BASE_URL: 'https://mcp.onebill.example',
};

describe('MCP_SESSION_SECRET', () => {
  it('is required: there is no ephemeral fallback key', () => {
    expect(() => readSessionSecret({})).toThrow(/MCP_SESSION_SECRET is required/);
  });

  it('must be at least 32 bytes', () => {
    expect(() => assertSessionSecret(TEST_SESSION_SECRET.slice(0, 31))).toThrow(/at least 32 bytes/);
  });

  it('refuses a known placeholder even when it is long enough', () => {
    expect(() => assertSessionSecret('test-session-secret-at-least-32-chars-long')).toThrow(/known placeholder/);
  });

  it('refuses a value too uniform to be random', () => {
    expect(() => assertSessionSecret('a'.repeat(40))).toThrow(/not random enough/);
  });

  it('accepts a random secret of 32 bytes or more', () => {
    expect(readSessionSecret({ MCP_SESSION_SECRET: TEST_SESSION_SECRET })).toBe(TEST_SESSION_SECRET);
  });
});

describe('REFRESH_TOKEN_IDLE_TTL_DAYS', () => {
  it('defaults to 90 days when unset', () => {
    expect(readRefreshIdleTtlMs({})).toBe(90 * DAY_MS);
    expect(DEFAULT_REFRESH_IDLE_TTL_MS).toBe(90 * DAY_MS);
  });

  it('accepts a positive whole number of days', () => {
    expect(readRefreshIdleTtlMs({ REFRESH_TOKEN_IDLE_TTL_DAYS: '30' })).toBe(30 * DAY_MS);
  });

  it('refuses anything else rather than silently changing the lifetime', () => {
    for (const value of ['0', '-1', '1.5', 'ninety', '', ' 30']) {
      expect(() => readRefreshIdleTtlMs({ REFRESH_TOKEN_IDLE_TTL_DAYS: value }), `value "${value}"`).toThrow(
        /positive whole number of days/,
      );
    }
  });
});

describe('OAuth state storage', () => {
  it('refuses the in-memory store on Cloud Run', async () => {
    await expect(createStores({ K_SERVICE: 'onebill-mcp' })).rejects.toThrow(/in-memory store is refused/);
  });

  it('uses the in-memory store off Cloud Run', async () => {
    const stores = await createStores({});
    expect(stores.codes).toBeDefined();
  });
});

describe('startup fails closed', () => {
  it('does not start without MCP_SESSION_SECRET', async () => {
    await expect(createApp({ ...SERVICE_ENV })).rejects.toThrow(/MCP_SESSION_SECRET is required/);
  });

  it('does not start on Cloud Run without Firestore', async () => {
    await expect(
      createApp({ ...SERVICE_ENV, MCP_SESSION_SECRET: TEST_SESSION_SECRET, K_SERVICE: 'onebill-mcp' }),
    ).rejects.toThrow(/in-memory store is refused/);
  });

  it('does not start with an unusable idle lifetime', async () => {
    await expect(
      createApp({ ...SERVICE_ENV, MCP_SESSION_SECRET: TEST_SESSION_SECRET, REFRESH_TOKEN_IDLE_TTL_DAYS: '0' }),
    ).rejects.toThrow(/positive whole number of days/);
  });

  it('starts with a valid configuration', async () => {
    const { app } = await createApp({ ...SERVICE_ENV, MCP_SESSION_SECRET: TEST_SESSION_SECRET });
    expect(app).toBeDefined();
  });
});
