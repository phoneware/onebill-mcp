import { describe, expect, it } from 'vitest';
import { REDACTED, redactSensitive, validateFreeTextReason, validateWriteInput } from '../api/redact.js';

describe('redactSensitive', () => {
  it('withholds XML, malformed JSON, bearer credentials and sensitive errors', () => {
    for (const text of [
      '<result><password>hunter2</password><cardNumber>4111111111111111</cardNumber></result>',
      '{"password":"hunter2"',
      'Bearer abc.def.ghi',
      'Upstream error: password is hunter2',
      'Bad access_token=abc123',
      'Bank account 1234-5678-9012 rejected',
    ]) expect(redactSensitive(text)).toBe(REDACTED);
  });

  it('recursively masks fields and embedded JSON while retaining safe text', () => {
    const input = {
      message: 'Subscriber was closed successfully.',
      password: 'abc',
      authorization: 'Bearer abc',
      nested: JSON.stringify({ bank_account_number: '123456789', note: 'Manual review required.' }),
      details: [{ cardNumber: '4111111111111111' }, { error: 'Server unavailable, please retry.' }],
    };
    const result = redactSensitive(input) as Record<string, unknown>;
    expect(result.message).toBe(input.message);
    expect(result.password).toBe(REDACTED);
    expect(result.authorization).toBe(REDACTED);
    expect(JSON.parse(result.nested as string)).toEqual({ bank_account_number: REDACTED, note: 'Manual review required.' });
    expect(result.details).toEqual([{ cardNumber: REDACTED }, { error: 'Server unavailable, please retry.' }]);
    expect(input.password).toBe('abc');
  });

  it('masks password fields but permits them in writes', () => {
    const body = { password: '{not-json', nested: { newPassword: '"quoted password' } };
    expect(() => validateWriteInput(body)).not.toThrow();
    expect(redactSensitive(body)).toEqual({ password: REDACTED, nested: { newPassword: REDACTED } });
  });

  it('refuses payment fields even within repeatedly encoded JSON', () => {
    for (const body of [
      { card_number: '4111111111111111' },
      { payload: JSON.stringify({ bankAccountNumber: '123456789' }) },
      { payload: JSON.stringify(JSON.stringify({ routing_number: '123456789' })) },
      { payload: [{ cvv: '123' }] },
      { card: { number: '4111111111111111' } },
      { bank: JSON.stringify({ account: '12345' }) },
      { card: '4111111111111111' },
      { bankAccount: 12345 },
      { card: JSON.stringify('4111111111111111') },
    ]) expect(() => validateWriteInput(body)).toThrow(/Card and bank-number fields/);
  });

  it('preserves customer identifiers outside payment context without exposing confirmation tokens', () => {
    const token = 'opaque';
    expect(redactSensitive({
      confirmation_token: token,
      accountNumber: '123456789',
      bank: { accountNumber: '123456789', confirmation_token: token },
    })).toEqual({
      confirmation_token: REDACTED,
      accountNumber: '123456789',
      bank: { accountNumber: REDACTED, confirmation_token: REDACTED },
    });
  });

  it('masks payment identifiers under container keys and long numeric values', () => {
    expect(redactSensitive({ card: { number: '12345' }, bank: { account: '12345' }, errorCode: 123456789 })).toEqual({
      card: { number: REDACTED }, bank: { account: REDACTED }, errorCode: REDACTED,
    });
  });

  it('rejects unsafe structured input and redaction placeholders', () => {
    expect(() => validateWriteInput({ data: '{broken' })).toThrow(/valid JSON/);
    expect(() => validateWriteInput({ password: REDACTED })).toThrow(/placeholders/);
  });
});

describe('validateFreeTextReason', () => {
  it('accepts and trims ordinary reasons', () => {
    expect(validateFreeTextReason('  Customer requested closure.  ')).toBe('Customer requested closure.');
  });

  it('refuses credentials, payment details and unparseable markup', () => {
    for (const reason of [
      'Close using Bearer abc.def.ghi',
      'Password: hunter2 for this account',
      'Close card number 4111 1111 1111 1111',
      'Routing number 123456789 supplied',
      '<note>close account</note>',
    ]) expect(() => validateFreeTextReason(reason)).toThrow();
  });
});
