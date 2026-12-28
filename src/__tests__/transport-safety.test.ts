import { describe, expect, it, vi } from 'vitest';
import type { AxiosRequestConfig } from 'axios';
import { MAX_BINARY_BYTES, OneBillClient } from '../onebill-client.js';
import { createServer } from '../server.js';

const config = { host: 'https://example.invalid', clientId: 'client', clientSecret: 'secret', tenantId: 'tenant' };

describe('OneBill transport safety', () => {
  it.each([307, 308])('does not follow a %i redirect on a write', async (status) => {
    const requests: AxiosRequestConfig[] = [];
    const client = new OneBillClient({ ...config, adapter: async (request) => {
      requests.push(request);
      return { config: request, status, statusText: 'Redirect', headers: { location: 'https://other.invalid/' }, data: '' };
    } });
    await expect(client.request('DELETE', '/rest/account/123')).rejects.toMatchObject({ status });
    expect(requests).toHaveLength(1);
    expect(requests[0].maxRedirects).toBe(0);
  });

  it('preserves non-UTF8 document bytes and returns the upstream media type', async () => {
    const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x80]);
    const client = new OneBillClient({ ...config, adapter: async (request) => {
      expect(request.responseType).toBe('arraybuffer');
      expect(request.maxContentLength).toBe(MAX_BINARY_BYTES);
      return { config: request, status: 200, statusText: 'OK', headers: { 'content-type': 'application/pdf; charset=binary' }, data: bytes };
    } });
    const result = await client.request('GET', '/rest/invoice/1', { binary: true });
    expect(result).toEqual({ __onebillResource: { mimeType: 'application/pdf', base64: bytes.toString('base64') } });
  });

  it('uses binary mode for named PDF invoices and accepts octet-stream PDFs', async () => {
    const bytes = Buffer.from('%PDF-1.7\n');
    const client = new OneBillClient({ ...config, adapter: async (request) => {
      expect(request.responseType).toBe('arraybuffer');
      expect(request.url).toContain('contentType=pdf');
      return { config: request, status: 200, statusText: 'OK', headers: { 'content-type': 'application/octet-stream' }, data: bytes };
    } });
    await expect(client.getInvoice('123', 'pdf')).resolves.toEqual({
      __onebillResource: { mimeType: 'application/octet-stream', base64: bytes.toString('base64') },
    });
  });

  it.each([
    { mime: 'application/json', body: '%PDF-1.7' },
    { mime: 'application/pdf', body: '{"error":"not a PDF"}' },
    { mime: 'application/octet-stream', body: '{"error":"not a PDF"}' },
  ])('rejects non-PDF binary content ($mime)', async ({ mime, body }) => {
    const client = new OneBillClient({ ...config, adapter: async (request) => ({
      config: request, status: 200, statusText: 'OK', headers: { 'content-type': mime }, data: Buffer.from(body),
    }) });
    await expect(client.request('GET', '/rest/invoice/1', { binary: true })).rejects.toThrow('invalid PDF');
  });

  it('rejects oversized documents even if an adapter ignores the transport limit', async () => {
    const client = new OneBillClient({ ...config, adapter: async (request) => ({
      config: request, status: 200, statusText: 'OK', headers: { 'content-type': 'application/pdf' }, data: Buffer.alloc(MAX_BINARY_BYTES + 1),
    }) });
    await expect(client.request('GET', '/rest/invoice/1', { binary: true })).rejects.toThrow('5 MiB');
  });

  it('withholds binary error bodies that may contain credentials', async () => {
    const secret = Buffer.from('{"password":"private-value"}');
    const client = new OneBillClient({ ...config, adapter: async (request) => ({
      config: request, status: 400, statusText: 'Bad Request', headers: { 'content-type': 'application/json' }, data: secret,
    }) });
    try {
      await client.request('GET', '/rest/invoice/1', { binary: true });
      throw new Error('Expected OneBill to refuse the request');
    } catch (error) {
      expect(error).toMatchObject({ status: 400, body: undefined });
      expect(JSON.stringify(error)).not.toContain('private-value');
    }
  });
  it('rejects login pages returned in place of a document', async () => {
    const client = new OneBillClient({ ...config, adapter: async (request) => ({
      config: request, status: 200, statusText: 'OK', headers: { 'content-type': 'text/html' }, data: Buffer.from('<html>login</html>'),
    }) });
    await expect(client.request('GET', '/rest/invoice/1', { binary: true })).rejects.toThrow('web page');
  });

  it('converts binary markers to MCP resources while masking ordinary responses', async () => {
    const client = new OneBillClient(config);
    const marker = { __onebillResource: { mimeType: 'application/pdf', base64: Buffer.from([0xff, 0x00]).toString('base64') } };
    vi.spyOn(client, 'getInvoice').mockResolvedValueOnce(marker);
    const getSubscriber = vi.spyOn(client, 'getSubscriber').mockResolvedValueOnce(marker).mockResolvedValueOnce({ accountNumber: '123', password: 'secret-value' });
    const server = createServer(client);
    const handlers = (server as unknown as { _requestHandlers: Map<string, (request: unknown) => Promise<unknown>> })._requestHandlers;
    const call = handlers.get('tools/call')!;
    const invoice = { method: 'tools/call', params: { name: 'get_invoice', arguments: { invoice_number: '123', format: 'pdf' } } };
    const subscriber = { method: 'tools/call', params: { name: 'get_subscriber', arguments: { account_number: '123' } } };
    expect(await call(invoice)).toEqual({ content: [{ type: 'resource', resource: { uri: 'onebill://document', mimeType: 'application/pdf', blob: marker.__onebillResource.base64 } }] });
    const forged = await call(subscriber);
    expect(JSON.stringify(forged)).not.toContain('"type":"resource"');
    const ordinary = await call(subscriber);
    expect(JSON.stringify(ordinary)).not.toContain('secret-value');
    expect(getSubscriber).toHaveBeenCalledTimes(2);
  });
});
