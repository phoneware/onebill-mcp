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

  it('masks payment identifiers under container keys and card numbers wherever they appear', () => {
    expect(redactSensitive({ card: { number: '12345' }, bank: { account: '12345' }, memo: 'paid 4111-1111-1111-1111', ref: 4111111111111111 })).toEqual({
      card: { number: REDACTED }, bank: { account: REDACTED }, memo: REDACTED, ref: REDACTED,
    });
  });

  it('keeps the billing values that answer questions and address later calls', () => {
    const row = {
      invoiceNumber: 'IN-PW10005938', orderName: 'OB-PW10000042', elementId: '2118014964408031356', id: 2116546215419406,
      invoiceDate: '2026-12-02T00:00:00-08:00', quantity: '21.0000000000', value: '6025550147', externalReference: '10000000042',
      name: 'Basic Inbound Fax-Retail', helptext: 'RPP Account Number', description: 'Seats <10 per site',
      charge: 'SUB2706-Simple/Basic/Adv User Calling Plan-PHNW',
      message: 'Invoice IN-PW10005938 dated 2026-12-02 is paid', product: 'Password Reset Fee',
    };
    expect(redactSensitive(row)).toEqual(row);
  });

  it('still withholds credentials and labelled financial numbers in free text', () => {
    for (const text of [
      'Authorization: Basic dXNlcjpwYXNz',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.c2lnbmF0dXJl',
      'key 9f8c2b7a1d4e4c0fa3b6d5e7f1029384',
      'Call https://billing.example.com/registration.do?token=e7e1e838-5662-4c47',
      'Account number is 12345678',
      'IBAN GB33BUKB20201555555555',
      'Invalid password hunter2',
      "secret 'abc' rejected",
      'card 4111  1111\t1111  1111',
    ]) expect(redactSensitive(text)).toBe(REDACTED);
    expect(redactSensitive({ memo: 'refund to 123456789', errorMessage: 'rejected 021000021' }))
      .toEqual({ memo: REDACTED, errorMessage: REDACTED });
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
