#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const overrides = JSON.parse(await readFile(new URL('scripts/api-overrides.json', root), 'utf8'));
const check = process.argv.includes('--check');
const input = process.argv.indexOf('--input');
const guides = [
  { system: 'bss', host: 'https://dev.onebillsoftware.com/' },
  { system: 'oss', host: 'https://ossdev.onebillsoftware.com/' },
];

async function fetchGuide(guide, index) {
  if (input >= 0) {
    const path = process.argv[input + 1 + index];
    if (!path) throw new Error('--input requires the BSS and OSS collection files');
    return JSON.parse(await readFile(path, 'utf8'));
  }
  const page = await fetch(guide.host, { headers: { 'user-agent': 'Mozilla/5.0' } });
  if (!page.ok) throw new Error(`Guide fetch failed: ${guide.host} ${page.status}`);
  const html = await page.text();
  function meta(name) {
    const tag = [...html.matchAll(/<meta\b[^>]*>/gi)].map(m => m[0]).find(t => new RegExp(`(?:name|property)=["']${name}["']`, 'i').test(t));
    const value = tag?.match(/content=["']([^"']+)["']/i)?.[1];
    if (!value) throw new Error(`Missing ${name} in ${guide.host}`);
    return value;
  }
  const response = await fetch(`https://documenter.gw.postman.com/api/collections/${encodeURIComponent(meta('ownerId'))}/${encodeURIComponent(meta('publishedId'))}?segregateAuth=true&versionTag=latest`);
  if (!response.ok) throw new Error(`Collection fetch failed: ${guide.host} ${response.status}`);
  return response.json();
}

const sensitive = /(?:password|passwd|secret|authorization|bearer|access.?token|refresh.?token|api.?key|card.?number|cvv|cvc|bank.?account|routing.?number)/i;
function scrubText(s) {
  return String(s)
    // The vendor guide's sample account numbers are "SR…"; this tenant's are plain numbers.
    .replace(/\b(?:OBD-)?SR\d{3,}\b/g, '12345')
    .replace(/\b(?:Bearer|Basic)\s+[^\s"'<>]+/gi, '[REDACTED]')
    .replace(/(["']?(?:password|passwd|secret|client_?secret|access_?token|refresh_?token|api_?key|card_?number|cvv|cvc|bank_?account_?number|routing_?number)["']?\s*[:=]\s*["']?)[^"'\s,}&<]+/gi, '$1[REDACTED]');
}
function scrub(value) {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sensitive.test(k) ? '[REDACTED]' : scrub(v)]));
  return typeof value === 'string' ? scrubText(value) : value;
}
function text(value) {
  return scrubText(typeof value === 'string' ? value : value?.content || '')
    .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}
function pathOf(url) {
  const raw = typeof url === 'string' ? url : url?.raw;
  if (!raw) return '';
  // Trimmed: the guide has at least one URL with a trailing space, which no request can match.
  return raw.replace(/^\{\{[^}]+\}\}/, '').replace(/^https?:\/\/[^/]+/i, '').split('?')[0].trim().replace(/\/$/, '') || '/';
}
function queryOf(url) {
  const raw = typeof url === 'string' ? url : url?.raw || '';
  const query = raw.split('?').slice(1).join('?');
  return [...new Set(query.split('&').filter(Boolean).map(x => decodeURIComponent(x.split('=')[0].replace(/\+/g, ' '))))].sort();
}
function bodyExample(body, label) {
  if (!body) return undefined;
  if (body.mode && body.mode !== 'raw') throw new Error(`Unsupported body mode ${body.mode}: ${label}`);
  if (typeof body.raw !== 'string' || !body.raw.trim()) return undefined;
  try { return scrub(JSON.parse(body.raw)); } catch { return scrubText(body.raw); }
}
function pathParams(path) { return [...path.matchAll(/\{([^{}]+)\}/g)].map(m => m[1]); }
function idFor(method, path) {
  return [method.toLowerCase(), ...path.split('/').filter(p => p && p !== 'rest' && p !== 'v1').map(p => p.replace(/^\{([^{}]+)\}$/, 'by_$1').replace(/[^a-zA-Z0-9]+/g, '_').toLowerCase())].join('_');
}
function exampleMatches(template, actual) {
  const parts = template.split('/'), other = actual.split('/');
  return parts.length === other.length && parts.every((p, i) => /^\{[^{}]+\}$/.test(p) || p === other[i]);
}
const operations = new Map();
const sourceIndex = [];
function add({ sourceId, system, folder, name, method, path, queryParams = [], body, description = '', notes = [] }) {
  if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method) || !path.startsWith('/')) throw new Error(`Invalid operation: ${sourceId}`);
  const key = `${system} ${method} ${path.replace(/\{[^{}]+\}/g, '{}')}`;
  const access = path === '/oauth/token' || path === '/proactive/rest/authentication/login' ? 'session' : method === 'GET' || path === '/rest/OrderService/v1/order/validate' ? 'read' : 'write';
  let op = operations.get(key);
  if (!op) {
    op = { id: idFor(method, path), method, path, system, access, pathParams: pathParams(path), queryParams: [], documentsBody: false, notes: [], variants: [] };
    operations.set(key, op);
  }
  op.queryParams = [...new Set([...op.queryParams, ...queryParams])].sort();
  op.documentsBody ||= body !== undefined;
  op.notes = [...new Set([...op.notes, ...notes])];
  const variant = { sourceId, folder, name, description };
  if (body !== undefined) variant.bodyExample = body;
  op.variants.push(variant);
  return op.id;
}

for (const [index, guide] of guides.entries()) {
  const collection = await fetchGuide(guide, index);
  function walk(items, folders = []) {
    for (const item of items || []) {
      if (item.item) { walk(item.item, [...folders, item.name]); continue; }
      const request = item.request || {};
      const sourceId = item.id;
      if (!sourceId) throw new Error(`Missing source ID: ${item.name}`);
      const override = overrides.entries[sourceId];
      const sourcePath = pathOf(request.url);
      const path = guide.system === 'oss' ? overrides.ossDevicePath : override?.path || sourcePath;
      const method = override?.method || request.method;
      if (!sourcePath && !override?.path) throw new Error(`Missing URL: ${sourceId} ${item.name}`);
      const rawBody = bodyExample(request.body, item.name);
      const exampleBody = (item.response || []).map(r => bodyExample(r.originalRequest?.body, item.name)).find(x => x !== undefined);
      const body = rawBody === undefined ? exampleBody : rawBody;
      if (guide.system !== 'oss' && !override) {
        for (const example of item.response || []) {
          const actual = pathOf(example.originalRequest?.url);
          if (actual && !exampleMatches(path, actual)) throw new Error(`Example path mismatch: ${sourceId} ${item.name}`);
        }
      }
      const notes = override?.reason ? [override.reason] : [];
      if (guide.system === 'oss') notes.push('OSS has its own sign-in, made when this connector is connected; it works only for a user OneBill has granted OSS access.');
      const operationId = add({ sourceId, system: guide.system, folder: folders.join('/'), name: item.name, method, path, queryParams: queryOf(request.url), body, description: text(request.description), notes });
      sourceIndex.push({ sourceId, system: guide.system, folder: folders.join('/'), name: item.name, operationId });
    }
  }
  walk(collection.item);
}
for (const extra of overrides.additional) add({ sourceId: extra.id, system: extra.system, folder: extra.folder, name: extra.name, method: extra.method, path: extra.path, notes: [extra.reason] });
const list = [...operations.values()].sort((a, b) => a.id.localeCompare(b.id, 'en'));
if (new Set(list.map(o => o.id)).size !== list.length) throw new Error('Operation IDs collide');
if (new Set(sourceIndex.map(o => o.sourceId)).size !== sourceIndex.length) throw new Error('Source IDs collide');
for (const [path, value] of [['src/api/source-index.json', sourceIndex], ['src/api/catalog.generated.json', list]]) {
  const target = new URL(path, root), content = JSON.stringify(value, null, 2) + '\n';
  if (check) {
    if (await readFile(target, 'utf8') !== content) throw new Error(`Generated file differs: ${fileURLToPath(target)}`);
  } else await writeFile(target, content);
}
console.log(`${sourceIndex.length} source entries, ${list.length} operations`);
