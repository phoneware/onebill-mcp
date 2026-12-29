/** Canonicalize identified unordered OneBill response collections, never request bodies. */
export function normalizeResponseSnapshot<T>(value: T, collection = ''): T {
  if (Array.isArray(value)) {
    const items = value.map((item) => normalizeResponseSnapshot(item));
    for (const key of collection === 'communicationPoint' ? ['id', 'type'] : ['id']) {
      const identifiers = items.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
        const id = (item as Record<string, unknown>)[key];
        return typeof id === 'string' || typeof id === 'number' ? String(id) : null;
      });
      if (identifiers.every((id) => id !== null) && new Set(identifiers).size === identifiers.length) {
        const indexed = items.map((item, index) => ({ item, id: identifiers[index]! }));
        indexed.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        return indexed.map(({ item }) => item) as T;
      }
    }
    return items as T;
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, normalizeResponseSnapshot(field, key)])) as T;
  }
  return value;
}
