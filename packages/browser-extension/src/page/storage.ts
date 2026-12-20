// Page scripts used by page-storage.ts. Each export must stand alone.

export function webStorage(origin: string, arg: number | null | [string, string][], scoped?: [string, string][]) {
  if (location.origin !== origin) return null;
  if (Array.isArray(arg)) {
    for (const [k, v] of arg) localStorage.setItem(k, v);
    for (const [k, v] of scoped ?? []) sessionStorage.setItem(k, v);
    return { localStorage: arg.length, sessionStorage: scoped?.length ?? 0 };
  }
  const read = (s: Storage) => {
    const entries: [string, string][] = [], count = s.length;
    for (let i = 0; i < Math.min(count, arg ?? count); i++) {
      const k = s.key(i), v = k === null ? null : s.getItem(k);
      if (k !== null && v !== null) entries.push([k, v]);
    }
    return { entries, truncated: arg !== null && count > arg };
  };
  return { localStorage: read(localStorage), sessionStorage: read(sessionStorage) };
}
