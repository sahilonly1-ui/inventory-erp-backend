/** The Market Prices list sent as "only what changed": putting the pieces together must give the whole list. */
import { describe, expect, test } from 'vitest';
import { gzipSync, gunzipSync } from 'zlib';
import { makeListVersions } from '../modules/pricewatch/listVersions';
let rows: any[] = [];

const merge = (have: any[], d: any) => {
  const by = new Map(have.map(i => [i.id, i]));
  for (const i of d.changed ?? []) by.set(i.id, i);
  return d.order ? d.order.map((id: string) => by.get(id)) : have.map(i => by.get(i.id));
};

describe('list versions', () => {
  test('first ask is whole, then only changes, removals and new order', () => {
    const v = makeListVersions('boot1');
    rows = [{ id: 'a', p: 1 }, { id: 'b', p: 2 }, { id: 'c', p: 3 }];
    v.note(rows);
    const first = v.since(rows, null);
    expect(first.items).toEqual(rows);
    // nothing changed
    v.note(rows);
    const same = v.since(rows, first.version);
    expect(same.changed).toEqual([]); expect(same.order).toBeUndefined();
    // one price changed
    const r2 = [{ id: 'a', p: 1 }, { id: 'b', p: 9 }, { id: 'c', p: 3 }];
    v.note(r2);
    const d2 = v.since(r2, same.version);
    expect(d2.changed.map((i: any) => i.id)).toEqual(['b']);
    expect(merge(rows, d2)).toEqual(r2);
    // one removed, one added, order changed; asked from the very first version
    const r3 = [{ id: 'd', p: 4 }, { id: 'c', p: 3 }, { id: 'a', p: 1 }];
    v.note(r3);
    expect(merge(rows, v.since(r3, first.version))).toEqual(r3);
    expect(merge(r2, v.since(r3, d2.version))).toEqual(r3);
  });
  test('a version from another start of the server, or nonsense, gets the whole list', () => {
    const v = makeListVersions('boot2');
    v.note([{ id: 'a' }]);
    for (const s of ['boot1.1', 'boot2.99', 'x', '', 'boot2.']) expect(v.since([{ id: 'a' }], s).items).toHaveLength(1);
  });
  test('an item that goes and comes back is sent again', () => {
    const v = makeListVersions('b3');
    const both = [{ id: 'a' }, { id: 'b' }];
    v.note(both); v.note([both[0]]);
    const gone = v.since([both[0]], 'b3.1');
    v.note(both);
    expect(merge(merge(both, gone), v.since(both, gone.version))).toEqual(both);
  });
  test('saved copy round trip', () => {
    const t = JSON.stringify([{ id: 'a', name: '₹ – Poco' }]);
    expect(gunzipSync(Buffer.from(gzipSync(t).toString('base64'), 'base64')).toString('utf8')).toBe(t);
  });
});
