import { describe, expect, it } from 'vitest';
import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import { OneBillClient, hashPassword } from '../onebill-client.js';
import { OneBillError } from '../types.js';

interface Captured {
  method?: string;
  url?: string;
  headers: Record<string, string>;
  data: unknown;
}

/** Adapter that records the request and replies with a canned response. */
function stub(status: number, body: unknown) {
  const seen: Captured[] = [];
  const adapter = async (config: AxiosRequestConfig): Promise<AxiosResponse> => {
    seen.push({
      method: config.method?.toUpperCase(),
      url: `${config.baseURL ?? ''}${config.url ?? ''}`,
      headers: (config.headers ?? {}) as Record<string, string>,
      data: config.data,
    });
    return {
      data: body,
      status,
      statusText: String(status),
      headers: {},
      config: config as never,
    };
  };
  return { adapter, seen };
}

const CONFIG = {
  host: 'https://phoneware.mycloudbill.com',
  clientId: 'client-abc',
  clientSecret: 'secret-xyz',
  tenantId: 'phoneware',
};

describe('hashPassword', () => {
  it('produces the lowercase hex sha-256 OneBill expects', () => {
    // Fixed vector: sha256("hunter2")
    expect(hashPassword('hunter2')).toBe(
      'f52fbd32b2b3b86ff88ef6c490628285f482af15ddcb29541f94bcf526a3f6c7',
    );
  });
});

describe('authenticate', () => {
  it('sends the hashed password, credentials, and tenant header', async () => {
    const { adapter, seen } = stub(200, { access_token: 'ob-token', expires_in: 3600 });
    const client = new OneBillClient({ ...CONFIG, adapter });

    const session = await client.authenticate('csr.user', 'hunter2');

    const url = new URL(seen[0].url!);
    expect(url.pathname).toBe('/oauth/token');
    expect(url.searchParams.get('grant_type')).toBe('password');
    expect(url.searchParams.get('client_id')).toBe('client-abc');
    expect(url.searchParams.get('scope')).toBe('trust');
    expect(url.searchParams.get('password')).toBe(hashPassword('hunter2'));
    // The plaintext must never appear on the wire.
    expect(seen[0].url).not.toContain('hunter2');
    expect(seen[0].headers['X-OB-Tenant-Identifier']).toBe('phoneware');
    expect(session.accessToken).toBe('ob-token');
    expect(session.username).toBe('csr.user');
    expect(session.expiresAt).toBeGreaterThan(Date.now());
  });

  it('names the tenant and user when OneBill rejects the credential', async () => {
    const { adapter } = stub(400, { error: 'invalid_grant', error_description: 'Bad Credentials' });
    const client = new OneBillClient({ ...CONFIG, adapter });

    await expect(client.authenticate('csr.user', 'wrong')).rejects.toThrowError(
      /Bad Credentials.*phoneware.*csr\.user/s,
    );
  });

  it('treats a missing expires_in as a session with no known expiry', async () => {
    const { adapter } = stub(200, { access_token: 'ob-token' });
    const client = new OneBillClient({ ...CONFIG, adapter });
    const session = await client.authenticate('csr.user', 'hunter2');
    expect(session.expiresAt).toBeUndefined();
    expect(client.isSessionValid()).toBe(true);
  });
});

describe('a host that answers without an OAuth body', () => {
  it('names the HTTP status when a retired host refuses the refresh in plain text', async () => {
    const { adapter } = stub(405, 'Method Not Allowed');
    const client = new OneBillClient({ ...CONFIG, adapter });
    const session = { accessToken: 'old', refreshToken: 'r', username: 'csr.user' };

    await expect(client.refresh(session)).rejects.toThrowError(
      /HTTP 405: Method Not Allowed.*phoneware.*csr\.user/s,
    );
  });

  it('names the HTTP status when login gets an empty body', async () => {
    const { adapter } = stub(502, '');
    const client = new OneBillClient({ ...CONFIG, adapter });

    await expect(client.authenticate('csr.user', 'hunter2')).rejects.toThrowError(/HTTP 502\)/);
  });
});

describe('session validity', () => {
  it('is false once the expiry is inside the skew window', () => {
    const client = new OneBillClient({
      ...CONFIG,
      session: { accessToken: 't', username: 'u', expiresAt: Date.now() + 5_000 },
    });
    expect(client.isSessionValid(30_000)).toBe(false);
    expect(client.isSessionValid(1_000)).toBe(true);
  });

  it('is false with no session at all', () => {
    expect(new OneBillClient(CONFIG).isSessionValid()).toBe(false);
  });
});

describe('authenticated requests', () => {
  it('carries the bearer and tenant header', async () => {
    const { adapter, seen } = stub(200, { accountNumber: 'SR1707' });
    const client = new OneBillClient({
      ...CONFIG,
      adapter,
      session: { accessToken: 'ob-token', username: 'csr.user' },
    });

    await client.getSubscriber('SR1707');

    expect(seen[0].headers.Authorization).toBe('Bearer ob-token');
    expect(seen[0].headers['X-OB-Tenant-Identifier']).toBe('phoneware');
    expect(seen[0].url).toContain('/rest/SubscriberService/v1/subscribers/SR1707');
  });

  it('url-encodes account numbers so a slash cannot escape the path', async () => {
    const { adapter, seen } = stub(200, {});
    const client = new OneBillClient({ ...CONFIG, adapter });
    await client.getSubscriber('SR/1707');
    expect(seen[0].url).toContain('SR%2F1707');
  });

  it('maps paging onto OneBill startCount and resultCount', async () => {
    const { adapter, seen } = stub(200, {});
    const client = new OneBillClient({ ...CONFIG, adapter });

    await client.getInvoices('SR1707', { offset: 20, limit: 5 });

    const url = new URL(seen[0].url!);
    expect(url.searchParams.get('accountNumber')).toBe('SR1707');
    expect(url.searchParams.get('startCount')).toBe('20');
    expect(url.searchParams.get('resultCount')).toBe('5');
  });

  it('defaults subscriber search to companyName, asks for a count, and sends no fieldType', async () => {
    const { adapter, seen } = stub(200, {});
    const client = new OneBillClient({ ...CONFIG, adapter });

    await client.searchSubscribers({ query: 'Acme' });

    const url = new URL(seen[0].url!);
    expect(url.searchParams.get('searchString')).toBe('Acme');
    expect(url.searchParams.get('searchBy')).toBe('companyName');
    expect(url.searchParams.get('countRequired')).toBe('true');
    expect(url.searchParams.get('resultCount')).toBe('10');
    // OneBill answers 404 to any search carrying fieldType.
    expect(url.searchParams.has('fieldType')).toBe(false);
  });

  it('raises OneBillError carrying status, path, and upstream body', async () => {
    const { adapter } = stub(404, { message: 'No such subscriber' });
    const client = new OneBillClient({ ...CONFIG, adapter });

    const err = await client.getSubscriber('NOPE').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OneBillError);
    const oneBillError = err as OneBillError;
    expect(oneBillError.status).toBe(404);
    expect(oneBillError.path).toContain('/rest/SubscriberService/v1/subscribers/NOPE');
    expect(oneBillError.body).toEqual({ message: 'No such subscriber' });
    expect(oneBillError.isAuthFailure).toBe(false);
  });

  it('flags 401 and 403 as auth failures so the caller can prompt a re-login', async () => {
    const { adapter } = stub(401, {});
    const client = new OneBillClient({ ...CONFIG, adapter });
    const err = (await client.getSubscriber('SR1707').catch((e: unknown) => e)) as OneBillError;
    expect(err.isAuthFailure).toBe(true);
  });
});

describe('invoice modification', () => {
  it('reprint keeps the number but not the dates', async () => {
    const { adapter, seen } = stub(200, {});
    const client = new OneBillClient({ ...CONFIG, adapter });

    await client.modifyInvoice('INV-1', 'reprint');

    const body = seen[0].data as string;
    const parsed = JSON.parse(body);
    expect(parsed.modificationType).toBe('reprint');
    expect(parsed.retainInvoiceNumber).toBe(true);
    expect(parsed.retainDueDate).toBe(false);
    expect(parsed.retainInvoiceDate).toBe(false);
  });

  it('regenerate preserves the whole envelope', async () => {
    const { adapter, seen } = stub(200, {});
    const client = new OneBillClient({ ...CONFIG, adapter });

    await client.modifyInvoice('INV-1', 'regenerate');

    const parsed = JSON.parse(seen[0].data as string);
    expect(parsed.modificationType).toBe('regenerate');
    expect(parsed.retainInvoiceNumber).toBe(true);
    expect(parsed.retainDueDate).toBe(true);
    expect(parsed.retainInvoiceDate).toBe(true);
    expect(parsed.retainPreviousDue).toBe(true);
  });

  it('lets the caller override a retain flag', async () => {
    const { adapter, seen } = stub(200, {});
    const client = new OneBillClient({ ...CONFIG, adapter });
    await client.modifyInvoice('INV-1', 'regenerate', { dueDate: false });
    expect(JSON.parse(seen[0].data as string).retainDueDate).toBe(false);
  });
});

describe('reports', () => {
  const session = { accessToken: 'ob-token' } as never;

  it('posts the Subscription Report exactly as the web app does, with the bearer and tenant', async () => {
    const { adapter, seen } = stub(200, { rows: [] });
    const client = new OneBillClient({ ...CONFIG, adapter, session });

    await client.subscriptionReport('2938', { startCount: 50, resultCount: 50 });

    expect(seen[0].method).toBe('POST');
    expect(seen[0].url).toBe('https://phoneware.mycloudbill.com/ui-rest/GatewayService/report/displayReports');
    expect(seen[0].headers.Authorization).toBe('Bearer ob-token');
    expect(seen[0].headers['X-OB-Tenant-Identifier']).toBe('phoneware');
    expect(JSON.parse(seen[0].data as string)).toEqual({
      reportDTO: { reportName: 'Subscription Report' },
      reportParameterDTOLst: [
        { parameterName: 'report_account_number', parameterValue: '2938' },
        { parameterName: 'report_subscription_status', parameterValue: '%25' },
        { parameterName: 'report_partner_filter', parameterValue: '%25' },
        { parameterName: 'report_seller_type', parameterValue: '%25' },
        { parameterName: 'report_partyRoleId', parameterValue: null },
        { parameterName: 'report_startCount', parameterValue: 50 },
        { parameterName: 'report_resultCount', parameterValue: 50 },
        { parameterName: 'report_accountSubType', parameterValue: '%25' },
        { parameterName: 'report_provisioningAttributesForCancelledPendingSubscriptions', parameterValue: false },
      ],
      isTriggerProcedure: true,
      isExportCall: false,
      isOneView: true,
    });
  });

  it('never asks for an export, whatever the caller passes', async () => {
    const { adapter, seen } = stub(200, {});
    const client = new OneBillClient({ ...CONFIG, adapter, session });
    await client.runReport('Any Report', { report_x: 1 });
    expect(JSON.parse(seen[0].data as string)).toMatchObject({ isExportCall: false });
  });

  it('names the report path and status when the gateway refuses the bearer', async () => {
    const { adapter } = stub(401, {});
    const client = new OneBillClient({ ...CONFIG, adapter, session });
    await expect(client.subscriptionReport('2938')).rejects.toMatchObject({
      status: 401,
      path: '/ui-rest/GatewayService/report/displayReports',
    });
  });
});

describe('channel partner proxying', () => {
  it('omits the proxy header when acting as the tenant itself', async () => {
    const { adapter, seen } = stub(200, {});
    const client = new OneBillClient({ ...CONFIG, adapter });
    await client.getUserRoles();
    expect(seen[0].headers.proxy_accountNumber).toBeUndefined();
  });

  it('sends proxy_accountNumber when acting for a dealer brand', async () => {
    const { adapter, seen } = stub(200, {});
    const client = new OneBillClient({ ...CONFIG, proxyAccountNumber: 'TVC001', adapter });
    await client.getUserRoles();
    expect(seen[0].headers.proxy_accountNumber).toBe('TVC001');
  });
});

describe('config normalisation', () => {
  it('strips a trailing slash from the host', async () => {
    const { adapter, seen } = stub(200, {});
    const client = new OneBillClient({ ...CONFIG, host: 'https://x.example.com//', adapter });
    await client.getUserRoles();
    expect(seen[0].url).toBe('https://x.example.com/rest/UserService/v1/users/roles');
  });

  it('falls back to the client id when no tenant is given', async () => {
    const { adapter, seen } = stub(200, {});
    const client = new OneBillClient({ ...CONFIG, tenantId: '', adapter });
    await client.getUserRoles();
    expect(seen[0].headers['X-OB-Tenant-Identifier']).toBe('client-abc');
  });
});
