import { createHash } from 'crypto';

// ── Only what changed ──────────────────────────────────────────────────────
// The Market Prices list is large and its screen asks for it again and again: sending it whole
// each time uses up the server's monthly data allowance (Dec 2026, server suspended). Every item
// carries the number of the build in which it last changed; a screen that says which build it
// has gets only the items changed since then.
export function makeListVersions(boot = Date.now().toString(36)) {
  let build = 0, orderNo = 0, orderKey = '';
  const seen = new Map<string, { hash: string; no: number }>();
  const sha = (s: string) => createHash('sha1').update(s).digest('base64');
  return {
    /** A new list was built. */
    note(list: any[]) {
      build++;
      const ids = new Set<string>();
      for (const i of list) {
        ids.add(i.id);
        const hash = sha(JSON.stringify(i));
        if (seen.get(i.id)?.hash !== hash) seen.set(i.id, { hash, no: build });
      }
      for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
      const key = sha(list.map(i => i.id).join());
      if (key !== orderKey) { orderKey = key; orderNo = build; }
    },
    /** The last noted list: whole ({ items }), or { changed, order? } since the build the screen has. */
    since(list: any[], have: string | null): { version: string; items?: any[]; changed?: any[]; order?: string[] } {
      const version = `${boot}.${build}`;
      const m = /^([a-z0-9]+)\.(\d+)$/.exec(have ?? '');
      if (!m || m[1] !== boot || Number(m[2]) > build) return { items: list, version };
      const from = Number(m[2]);
      return { version, changed: list.filter(i => (seen.get(i.id)?.no ?? build) > from), ...(orderNo > from ? { order: list.map(i => i.id) } : {}) };
    },
  };
}
