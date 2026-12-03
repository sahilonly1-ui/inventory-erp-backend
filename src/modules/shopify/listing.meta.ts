/**
 * Metafields for a new website listing, filled the way the store's hand-made products
 * are (Samsung Galaxy A17 5G, Nothing Phone (4a) Pro…):
 *  - specs.*       the theme's filter fields (RAM, storage, screen size bucket, processor…)
 *  - shopify.*     Shopify category fields (colour, OS, network, SIM…) pointing at the
 *                  store's existing category entries
 *  - SEO title / description, and Google Shopping condition per variant
 * Only values that can be read with certainty from the store page are written;
 * nothing is guessed.
 */

export type Row = [string, string];
export interface MetaInput { namespace: string; key: string; type: string; value: string }

const clean = (s: unknown) => String(s ?? '').replace(/[ ​-‍﻿]/g, ' ').replace(/\s+/g, ' ').trim();
const num = (s: string) => { const m = s.match(/(\d+(?:\.\d+)?)/); return m ? Number(m[1]) : null; };

/** Looks a row up by label (first match of any pattern), across every section. */
function finder(rows: Row[]) {
  return (...labels: RegExp[]): string | null => {
    for (const re of labels) { const r = rows.find(([k]) => re.test(k)); if (r && clean(r[1])) return clean(r[1]); }
    return null;
  };
}

const yesNo = (v: string | null) => (v == null ? null : /^(no|not (supported|available)|none|n\/a)\b/i.test(v) ? 'No' : 'Yes');
const gbLabel = (n: number) => (n >= 1024 && n % 1024 === 0 ? `${n / 1024} TB` : `${n} GB`);
const isPhone = (cat: string | null) => /smart\s*phone|mobile|phone/i.test(cat ?? '') && !/accessor|case|cover|charger|cable/i.test(cat ?? '');

/** The store's own screen-size and battery buckets (as used on its existing phones). */
export function screenBucket(inch: number | null): string | null {
  if (inch == null || !(inch > 3 && inch < 10)) return null;
  const r = Math.round(inch * 10) / 10;
  return r < 6.5 ? 'Below 6.5 inch' : r <= 6.7 ? '6.5 - 6.7 inch' : '6.8 inch & above';
}
export function batteryBucket(mah: number | null): string | null {
  if (mah == null || !(mah >= 1000 && mah < 20000)) return null;
  return mah < 5000 ? 'Below 5000 mAh' : mah < 6000 ? '5000 - 5999 mAh' : mah < 7000 ? '6000 - 6999 mAh' : '7000 mAh & above';
}
export function processorBrand(text: string | null): string | null {
  const t = (text ?? '').toLowerCase();
  if (!t) return null;
  if (/snapdragon|qualcomm/.test(t)) return 'Qualcomm Snapdragon';
  if (/dimensity/.test(t)) return 'MediaTek Dimensity';
  if (/helio/.test(t)) return 'MediaTek Helio';
  if (/exynos/.test(t)) return 'Samsung Exynos';
  if (/tensor/.test(t)) return 'Google Tensor';
  if (/unisoc|\bt\d{3,4}\b/.test(t)) return 'Unisoc';
  if (/apple|bionic|\ba\d{2}\b/.test(t)) return 'Apple A-series';
  if (/mediatek/.test(t)) return 'MediaTek';
  return null;
}
const cameraCount = (s: string | null) => (s ? s.split('+').map(x => x.trim()).filter(x => /\d+\s*MP/i.test(x)).length : 0);
const SETUP = ['', 'Single Camera', 'Dual Camera', 'Triple Camera', 'Quad Camera'];

/** specs.* filter fields. Phones get the full set; other products what applies to them. */
export function specsMetafields(i: { category: string | null; rows: Row[]; title: string; highlights: string[]; mems: { ram: number | null; storage: number | null }[] }): MetaInput[] {
  const f = finder(i.rows);
  const all = i.rows.map(([k, v]) => `${k} ${v}`).join(' | ') + ' | ' + i.highlights.join(' | ') + ' | ' + i.title;
  const out: MetaInput[] = [];
  const put = (key: string, value: string | null) => { if (value && clean(value)) out.push({ namespace: 'specs', key, type: 'single_line_text_field', value: clean(value).slice(0, 255) }); };
  const putList = (key: string, values: string[]) => { const v = [...new Set(values.map(clean).filter(Boolean))]; if (v.length) out.push({ namespace: 'specs', key, type: 'list.single_line_text_field', value: JSON.stringify(v.slice(0, 20)) }); };

  const feats = i.highlights.map(clean).filter(h => h.length > 3 && h.length <= 120);
  putList('key_features', feats.slice(0, 8));

  if (isPhone(i.category)) {
    putList('ram', [...new Set(i.mems.map(m => m.ram).filter((n): n is number => !!n))].sort((a, b) => a - b).map(gbLabel));
    putList('storage', [...new Set(i.mems.map(m => m.storage).filter((n): n is number => !!n))].sort((a, b) => a - b).map(gbLabel));
    const disp = f(/^display type$/i, /^display$/i);
    const dt = disp && /super amoled/i.test(disp) ? 'Super AMOLED' : disp && /poled/i.test(disp) ? 'pOLED' : disp && /amoled/i.test(disp) ? 'AMOLED' : disp && /oled/i.test(disp) ? 'OLED' : disp && /lcd|ips|tft/i.test(disp) ? 'LCD' : null;
    put('display_type', dt);
    const size = f(/^display size$/i, /^screen size$/i);
    const inch = size ? num((size.match(/(\d+(?:\.\d+)?)\s*(inch|")/i) ?? [])[1] ?? '') : null;
    put('screen_size', screenBucket(inch));
    const hz = f(/refresh rate/i) ?? (all.match(/(\d{2,3})\s*Hz/i)?.[0] ?? null);
    put('refresh_rate', hz && num(hz) ? `${num(hz)} Hz` : null);
    put('processor', processorBrand(f(/^processor (brand|type|name)$/i, /^processor$/i, /chipset/i)));
    const rear = f(/^primary camera$/i, /^rear camera$/i);
    const n = cameraCount(rear);
    put('rear_camera_setup', n >= 1 && n <= 4 ? SETUP[n] : null);
    put('rear_camera', rear && num(rear) ? `${num(rear)} MP` : null);
    const front = f(/^secondary camera$/i, /^front camera$/i);
    put('front_camera', front && num(front) ? `${num(front)} MP` : null);
    put('battery', batteryBucket(num(f(/^battery capacity$/i) ?? '')));
    const fast = f(/quick charging|fast charging|charging (speed|power)/i) ?? (all.match(/(\d{2,3})\s*W\b/i)?.[0] ?? null);
    put('fast_charging', fast && num(fast) && num(fast)! >= 10 ? `${num(fast)}W` : null);
    put('wireless_charging', yesNo(f(/wireless charging/i)));
    const os = f(/^operating system$/i, /^os$/i);
    put('os', os ? os.replace(/\s*\(.*\)$/, '') : null);
    put('network', /\b5G\b/i.test(f(/network type/i) ?? '') || /\b5G\b/.test(i.title) ? '5G' : f(/network type/i) ? '4G' : null);
    const ip = all.match(/\bIP(X?\d{1,2})\b/i);
    put('water_resistance', ip ? `IP${ip[1].toUpperCase()}` : null);
    const exp = f(/^expandable storage$/i, /memory card slot type/i, /memory card supported/i);
    put('expandable_storage', exp == null ? null : /^no|not supported/i.test(exp) ? 'No' : 'Yes');
    const jack = f(/audio jack|headphone jack/i);
    put('headphone_jack', jack == null ? null : /3\.5/.test(jack) || /^yes/i.test(jack) ? 'Yes' : 'No');
    const fp = (f(/fingerprint/i) ?? '') + ' ' + (f(/^sensors$/i) ?? '');
    put('fingerprint', /in[- ]?display|under[- ]?display/i.test(fp) ? 'In-display' : /side/i.test(fp) ? 'Side-mounted' : /rear|back/i.test(fp) ? 'Rear-mounted' : null);
  } else {
    // Audio, wearables, chargers, power banks: the store's other filter fields.
    const conn: string[] = [];
    if (/bluetooth/i.test(all)) conn.push('Bluetooth');
    if (/\bwi-?fi\b/i.test(all)) conn.push('Wi-Fi');
    if (/\bwired\b|3\.5\s*mm|aux/i.test(all)) conn.push('Wired');
    if (/\bnfc\b/i.test(all)) conn.push('NFC');
    putList('connectivity', conn);
    put('playtime', f(/play ?time|battery life|music play/i));
    put('driver_size', f(/driver size|driver unit/i));
    const anc = f(/noise cancel|\banc\b/i);
    put('noise_cancellation', anc ? (/^no/i.test(anc) ? 'No' : /active|anc|yes/i.test(anc) ? 'Yes' : anc) : null);
    put('power_output', f(/power output|output power|rms/i));
    put('channels', f(/^(audio )?channels?$/i, /channel configuration/i));
    put('charging_port', f(/charging (port|connector|interface)/i));
    put('capacity', f(/^capacity$/i, /battery capacity/i));
    put('cable_length', f(/cable length/i));
    put('compatibility', f(/compatib/i));
  }
  return out;
}

/** Store category entries by label (shopify--color-pattern "Black" → its id). */
export type CategoryEntries = Record<string, { id: string; label: string }[]>;

/** shopify.* category fields, only with entries the store already has (nothing is created). */
export function categoryMetafields(i: { category: string | null; rows: Row[]; title: string; colours: string[]; entries: CategoryEntries }): MetaInput[] {
  const f = finder(i.rows);
  const all = i.rows.map(([k, v]) => `${k} ${v}`).join(' | ') + ' | ' + i.title;
  const out: MetaInput[] = [];
  const pick = (type: string, labels: string[]) => {
    const list = i.entries[type] ?? [];
    const ids = [...new Set(labels.map(l => list.find(e => e.label.toLowerCase() === l.toLowerCase())?.id).filter(Boolean) as string[])];
    return ids;
  };
  const put = (key: string, type: string, labels: string[]) => {
    const ids = pick(type, labels);
    if (ids.length) out.push({ namespace: 'shopify', key, type: 'list.metaobject_reference', value: JSON.stringify(ids) });
  };
  // Colours: the exact store name if it exists, else its plain colour word ("Midnight Black" → Black).
  const BASE = ['Black', 'White', 'Blue', 'Green', 'Red', 'Pink', 'Purple', 'Grey', 'Silver', 'Gold', 'Orange', 'Yellow', 'Brown', 'Beige', 'Teal', 'Lavender'];
  const colourLabels = i.colours.flatMap(c => {
    const exact = (i.entries['shopify--color-pattern'] ?? []).find(e => e.label.toLowerCase() === c.toLowerCase());
    if (exact) return [exact.label];
    const base = BASE.find(b => new RegExp(`\\b${b}\\b`, 'i').test(c.replace(/gray/i, 'Grey')));
    return base ? [base] : [];
  });
  put('color-pattern', 'shopify--color-pattern', colourLabels);
  put('cosmetic-condition', 'shopify--cosmetic-condition', ['New']);
  if (isPhone(i.category)) {
    const os = f(/^operating system$/i, /^os$/i) ?? '';
    put('operating-system', 'shopify--operating-system', [/ios/i.test(os) ? 'iOS' : /android/i.test(os) ? 'Android' : '']);
    const net = (f(/supported networks/i) ?? '') + ' ' + (f(/network type/i) ?? '') + ' ' + i.title;
    put('data-network', 'shopify--data-network', [/\b5G\b/.test(net) ? '5G' : '', /\b4G\b|volte/i.test(net) ? '4G' : '', /\bLTE\b/i.test(net) ? 'LTE' : '']);
    if (/dual/i.test(f(/^sim type$/i) ?? '')) put('sim-card-capability', 'shopify--sim-card-capability', ['Dual']);
    put('power-source', 'shopify--power-source', ['Rechargeable']);
  }
  const conn = [/bluetooth/i.test(all) ? 'Bluetooth' : '', /\bwi-?fi\b/i.test(all) ? 'Wi-Fi' : '', /\bnfc\b/i.test(all) ? 'NFC' : '', /\busb\b|type[- ]?c/i.test(all) ? 'USB' : ''];
  put('connectivity-technology', 'shopify--connectivity-technology', conn);
  if (/type[- ]?c/i.test(all)) put('charging-interface-type', 'shopify--charging-interface-type', ['USB type-C']);
  const ip = all.match(/\bIP(X?\d{1,2})\b/i);
  if (ip) put('ingress-protection-ip-rating', 'shopify--ingress-protection-ip-rating', [`IP${ip[1].toUpperCase()}`]);
  return out;
}

/** SEO description from the key features (≤160 characters, whole phrases). */
export function seoDescription(title: string, highlights: string[]): string {
  const parts = highlights.map(clean).filter(h => h.length > 3 && !/\b(RAM|ROM)\b/i.test(h)).map(h => h.replace(/\s*\|\s*/g, ', '));
  let s = `${title}`;
  for (const p of parts) { const next = s === title ? `${s} with ${p}` : `${s}, ${p}`; if (next.length > 150) break; s = next; }
  return (s + '. Buy at iTechArena, Chandigarh.').slice(0, 160);
}

/** SKU for a store variant the ERP doesn't have, in the ERP's own naming style. */
export function skuFor(title: string, ram: number | null, storage: number | null, colour: string): string {
  const st = storage ? (storage >= 1024 && storage % 1024 === 0 ? `${storage / 1024}TB` : `${storage}GB`) : '';
  const c = colour && colour !== 'Standard' ? colour : '';
  if (ram && storage) return `${title} ${ram}/${st}${c ? ` (${c})` : ''}`;
  if (storage) return `${title} (${st}${c ? `, ${c}` : ''})`;
  return c ? `${title} (${c})` : title;
}
