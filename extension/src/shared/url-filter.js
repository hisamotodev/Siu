// Domain exclusion helpers (history/tabs privacy filter).

export function normalizeDomainPattern(value) {
  let s = String(value || '').trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/^[a-z]+:\/\//, '').split('/')[0].replace(/:\d+$/, '');
  if (s.startsWith('*.')) s = s.slice(2);
  if (!s || s.length > 253 || !/^[a-z0-9.-]+$/.test(s)) return '';
  return s;
}

export function parseExcludedDomains(list) {
  const raw = Array.isArray(list) ? list : String(list || '').split(/[\n,]+/);
  return [...new Set(raw.map(normalizeDomainPattern).filter(Boolean))];
}

export function hostMatchesDomain(hostname, pattern) {
  const h = String(hostname || '').toLowerCase();
  const p = String(pattern || '').toLowerCase();
  if (!h || !p) return false;
  return h === p || h.endsWith('.' + p);
}

export function isExcludedHost(hostname, patterns) {
  if (!patterns || patterns.length === 0) return false;
  return patterns.some((p) => hostMatchesDomain(hostname, p));
}

export function isExcludedUrl(url, patterns) {
  if (!patterns || patterns.length === 0) return false;
  try {
    return isExcludedHost(new URL(url).hostname, patterns);
  } catch {
    return false;
  }
}

export function filterUrlList(items, patterns, getUrl = (x) => x?.url) {
  if (!patterns || patterns.length === 0) return items;
  return (items || []).filter((item) => !isExcludedUrl(getUrl(item), patterns));
}
