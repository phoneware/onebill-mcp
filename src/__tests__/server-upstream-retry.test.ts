import { describe, expect, it, vi } from 'vitest';
import { createServer } from '../server.js';
import { OneBillClient } from '../onebill-client.js';
import { OneBillError } from '../types.js';
import type { OneBillSession } from '../types.js';
import { createConfirmationService } from '../api/confirmation.js';
import { SealedCode } from '../auth/sealed-code.js';
import { MemoryCodeStore } from '../auth/stores.js';

describe('Tool failure log', () => {
  it('records a fixed reason and none of the account or arguments', async () => {
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => written.push(String(chunk)) > 0);
    try {
      const client = new OneBillClient({
        host: 'https://phoneware.mycloudbill.com',
        clientId: 'c',
        clientSecret: 's',
        tenantId: 't',
        session: { accessToken: 'a', username: 'csr.user' },
        adapter: async (config) => ({
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: config.url?.endsWith('/subscriptions')
            ? { status: 'OK', subscriptions: [] }
            : { status: 'OK', accountNumber: '3078', accountStatus: 'Active', accountBalance: { totalAmount: 5 } },
        }),
      });
      const confirmations = createConfirmationService({ sealed: new SealedCode('test secret'), codes: new MemoryCodeStore() });
      const server = createServer(client, { env: { ONEBILL_ENABLE_WRITES: 'true' }, confirmation: confirmations });
      const call = (server as unknown as { _requestHandlers: Map<string, (req: unknown) => Promise<unknown>> })._requestHandlers.get('tools/call')!;

      await call({
        method: 'tools/call',
        params: {
          name: 'execute_onebill_change',
          arguments: {
            operation_id: 'delete_subscriberservice_subscribers_by_accountnumber',
            path_params: { accountNumber: '3078' },
            reason: 'Account closed in provider',
            confirmation_token: 'stale',
            confirm: true,
          },
        },
      });

      const failure = written.find((line) => line.includes('Tool call failed'))!;
      expect(JSON.parse(failure).context).toEqual({ tool: 'execute_onebill_change', reason: 'balance_confirmation_required' });
    } finally {
      stderr.mockRestore();
    }
  });
});

describe('Server upstream 401 retry', () => {
  it('updates the client session upon upstream 401 and retries with new session bearer', async () => {
    let callCount = 0;
    const initialSession: OneBillSession = {
      accessToken: 'old-dead-token',
      refreshToken: 'old-refresh',
      username: 'csr.user',
    };
    const refreshedSession: OneBillSession = {
      accessToken: 'new-fresh-token',
      refreshToken: 'new-refresh',
      username: 'csr.user',
    };

    const client = new OneBillClient({
      host: 'https://phoneware.mycloudbill.com',
      clientId: 'c',
      clientSecret: 's',
      tenantId: 't',
      session: initialSession,
      adapter: async (config) => {
        callCount++;
        const authHeader = config.headers?.Authorization;
        if (callCount === 1) {
          expect(authHeader).toBe('Bearer old-dead-token');
          return {
            status: 401,
            statusText: 'Unauthorized',
            headers: {},
            config,
            data: { error: 'invalid_token', error_description: 'Token expired' },
          };
        }
        expect(authHeader).toBe('Bearer new-fresh-token');
        return {
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
          data: { subscriber: { accountNumber: 'SR1707', accountName: 'Acme' } },
        };
      },
    });

    const onUpstream401 = vi.fn().mockImplementation(async () => {
      return refreshedSession;
    });

    const server = createServer(client, {
      onUpstream401,
    });

    // Invoke tool call via server request handler directly
    const handlers = (server as unknown as { _requestHandlers: Map<string, (req: unknown) => Promise<unknown>> })._requestHandlers;
    const callToolHandler = handlers.get('tools/call');
    expect(callToolHandler).toBeDefined();

    const response = (await callToolHandler!({
      method: 'tools/call',
      params: {
        name: 'get_subscriber',
        arguments: { account_number: 'SR1707' },
      },
    })) as { isError?: boolean; content: Array<{ type: string; text: string }> };

    expect(onUpstream401).toHaveBeenCalledTimes(1);
    expect(callCount).toBe(2);
    expect(client.currentSession?.accessToken).toBe('new-fresh-token');
    expect(response.isError).toBeUndefined();
    expect(response.content[0].text).toContain('SR1707');
  });

  it('fails tool call without retry if onUpstream401 is not provided', async () => {
    let callCount = 0;
    const initialSession: OneBillSession = {
      accessToken: 'old-dead-token',
      refreshToken: 'old-refresh',
      username: 'csr.user',
    };

    const client = new OneBillClient({
      host: 'https://phoneware.mycloudbill.com',
      clientId: 'c',
      clientSecret: 's',
      tenantId: 't',
      session: initialSession,
      adapter: async (config) => {
        callCount++;
        return {
          status: 401,
          statusText: 'Unauthorized',
          headers: {},
          config,
          data: { error: 'invalid_token' },
        };
      },
    });

    const server = createServer(client);
    const handlers = (server as unknown as { _requestHandlers: Map<string, (req: unknown) => Promise<unknown>> })._requestHandlers;
    const callToolHandler = handlers.get('tools/call');

    const response = (await callToolHandler!({
      method: 'tools/call',
      params: {
        name: 'get_subscriber',
        arguments: { account_number: 'SR1707' },
      },
    })) as { isError?: boolean; content: Array<{ type: string; text: string }> };

    expect(callCount).toBe(1);
    expect(response.isError).toBe(true);
    expect(response.content[0].text).toContain('rejected');
  });
});
