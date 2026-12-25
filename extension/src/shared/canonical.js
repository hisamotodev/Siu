// Deterministic JSON serialisation used to compare encrypted payloads without
// uploading unchanged files and to detect concurrent edits in unit tests.

export function stableStringify(value) {
  return JSON.stringify(canonicalise(value));
}

function canonicalise(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalise);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    if (v === undefined) continue;
    out[key] = canonicalise(v);
  }
  return out;
}
