import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { OPERATIONS, buildOperationPath } from '../api/catalog.js';

const source = createRequire(import.meta.url)('../api/source-index.json') as Array<{ sourceId: string; operationId: string }>;

describe('documented operation catalog', () => {
  it('accounts for every source entry without duplicate operation IDs', () => {
    const ids = new Set(OPERATIONS.map((operation) => operation.id));
    expect(ids.size).toBe(OPERATIONS.length);
    expect(source.length).toBe(258);
    for (const entry of source) {
      const matches = OPERATIONS.filter((operation) => operation.id === entry.operationId && operation.variants.some((variant) => variant.sourceId === entry.sourceId));
      expect(matches, entry.sourceId).toHaveLength(1);
    }
  });
  it('constructs every operation path and corrects the documented price-plan charge path', () => {
    for (const operation of OPERATIONS) {
      const params = Object.fromEntries(operation.pathParams.map((key) => [key, 'example']));
      const path = buildOperationPath(operation, params);
      expect(path).toMatch(/^\//);
      expect(path).not.toMatch(/[{}]/);
    }
    const charge = OPERATIONS.find((operation) => operation.variants.some((variant) => variant.name === 'Delete Priceplan Charge'));
    expect(charge?.path).toMatch(/priceplan\/charge\/\{[^}]+\}/i);
  });
});
