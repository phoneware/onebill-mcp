import { createRequire } from 'node:module';
import type catalogShape from './catalog.generated.json';

const catalog = createRequire(import.meta.url)('./catalog.generated.json') as typeof catalogShape;

export interface ApiOperation {
  id: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  system: 'bss' | 'oss';
  access: 'read' | 'write' | 'session';
  pathParams: string[];
  queryParams: string[];
  documentsBody: boolean;
  notes: string[];
  variants: Array<{
    sourceId: string;
    folder: string;
    name: string;
    description: string;
    bodyExample?: unknown;
  }>;
}

export const OPERATIONS = catalog as ApiOperation[];
const byId = new Map(OPERATIONS.map(operation => [operation.id, operation]));

export function lookupOperation(id: string): ApiOperation | undefined {
  return byId.get(id);
}

export function searchOperations(
  query: string,
  access?: ApiOperation['access'],
  limit = 15,
): { total: number; matches: ApiOperation[] } {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const scored = OPERATIONS.flatMap(operation => {
    if (access && operation.access !== access) return [];
    const names = operation.variants.map(v => v.name.toLowerCase()).join(' ');
    const rest = [operation.id, operation.method, operation.path, ...operation.notes,
      ...operation.variants.flatMap(v => [v.folder, v.description])].join(' ').toLowerCase();
    if (!terms.every(term => names.includes(term) || rest.includes(term))) return [];
    return [{ operation, score: terms.reduce((score, term) => score + (names.includes(term) ? 3 : 1), 0) }];
  });
  scored.sort((a, b) => b.score - a.score || a.operation.id.localeCompare(b.operation.id));
  return { total: scored.length, matches: scored.slice(0, Math.max(0, Math.floor(limit))).map(item => item.operation) };
}

export function buildOperationPath(operation: ApiOperation, params: Record<string, string>): string {
  const expected = new Set(operation.pathParams);
  for (const key of Object.keys(params)) {
    if (!expected.has(key)) throw new Error(`Unexpected path parameter: ${key}`);
  }
  const isDevice = operation.system === 'oss' && operation.path.startsWith('/proactive/rest/api/deviceManagement/');
  return operation.path.replace(/\{([^{}]+)\}/g, (_, key: string) => {
    const value = params[key];
    if (typeof value !== 'string' || (!value && !(isDevice && key !== 'tenant')) || value === '.' || value === '..') {
      throw new Error(`Invalid or missing path parameter: ${key}`);
    }
    return encodeURIComponent(value);
  });
}
