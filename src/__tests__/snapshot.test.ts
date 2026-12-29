import { describe, expect, it } from 'vitest';
import { normalizeResponseSnapshot } from '../api/snapshot.js';
import { digestRequest } from '../api/confirmation.js';

describe('response snapshot normalization', () => {
  it('sorts unique-ID records at any depth and contact points by unique type', () => {
    const first = { address: [{ id: '2', city: 'Mesa' }, { id: '1', city: 'Phoenix' }], contact: [{ id: '4', communicationPoint: [{ type: 'PHONE', value: '111' }, { type: 'EMAIL', value: 'a@example.invalid' }] }] };
    const second = { address: [...first.address].reverse(), contact: [{ ...first.contact[0], communicationPoint: [...first.contact[0].communicationPoint].reverse() }] };
    expect(normalizeResponseSnapshot(first)).toEqual(normalizeResponseSnapshot(second));
    expect(normalizeResponseSnapshot(first)).not.toEqual(normalizeResponseSnapshot({ ...second, address: [{ id: '1', city: 'Changed' }, { id: '2', city: 'Mesa' }] }));
  });
  it('does not normalize request body arrays when producing a confirmation digest', () => {
    const first = { facts: normalizeResponseSnapshot({ address: [{ id: '2' }, { id: '1' }] }), body: [{ id: '2' }, { id: '1' }] };
    const second = { ...first, body: [...first.body].reverse() };
    expect(digestRequest(first)).not.toBe(digestRequest(second));
  });
  it('preserves the order of arrays without unique IDs or contact types', () => {
    const input = { lines: [{ id: '1', value: 'a' }, { id: '1', value: 'b' }], communicationPoint: [{ type: 'EMAIL', value: 'a' }, { type: 'EMAIL', value: 'b' }], scalars: ['b', 'a'] };
    expect(normalizeResponseSnapshot(input)).toEqual(input);
  });
});
