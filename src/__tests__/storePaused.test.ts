import { describe, it, expect, afterEach } from 'vitest';
import { storePaused, STORE_KEYS } from '../modules/pricewatch/stores';

describe('stores that are not read', () => {
  afterEach(() => { delete process.env.PRICE_WATCH_AMAZON; });
  it('Amazon.in is off unless switched on; every other store is read', () => {
    expect(STORE_KEYS.filter(storePaused)).toEqual(['amazon']);
    process.env.PRICE_WATCH_AMAZON = 'on';
    expect(STORE_KEYS.filter(storePaused)).toEqual([]);
  });
});
