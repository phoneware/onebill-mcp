import { describe, expect, it } from 'vitest';
import { SealedCode } from '../auth/sealed-code.js';
import { MemoryCodeStore } from '../auth/stores.js';
import { createConfirmationService } from '../api/confirmation.js';
import { redactSensitive, validateWriteInput } from '../api/redact.js';

describe('write confirmations', () => {
  it('binds the preview to the actor and exact request, and is single use', async () => {
    const service = createConfirmationService({ sealed: new SealedCode('test secret'), codes: new MemoryCodeStore() });
    const request = { method: 'DELETE', path: '/rest/subscribers/123', facts: { status: 'Active' } };
    const { token } = service.issue('alice', request);
    await expect(service.claim('bob', token, request)).rejects.toThrow();
    await expect(service.claim('alice', token, { ...request, path: '/rest/subscribers/1234' })).rejects.toThrow();
    await expect(service.claim('alice', token, { ...request, facts: { status: 'Closed' } })).rejects.toThrow();
    await service.claim('alice', token, request);
    await expect(service.claim('alice', token, request)).rejects.toThrow();
  });
  it('refuses writes when the claim store fails', async () => {
    const codes = { claim: async () => { throw new Error('store unavailable'); }, familyFor: async () => undefined };
    const service = createConfirmationService({ sealed: new SealedCode('test secret'), codes });
    const token = service.issue('alice', { id: 1 }).token;
    await expect(service.claim('alice', token, { id: 1 })).rejects.toThrow('store unavailable');
  });
  it('refuses card and bank fields, including encoded JSON, and masks passwords', () => {
    expect(() => validateWriteInput({ body: '{"cardNumber":"4111111111111111"}' })).toThrow();
    expect(() => validateWriteInput({ body: { bankAccountNumber: '123' } })).toThrow();
    expect(() => validateWriteInput({ body: { password: '[REDACTED]' } })).toThrow();
    const output = JSON.stringify(redactSensitive({ body: '{"password":"secret"}' }));
    expect(output).not.toContain('secret');
  });
});
