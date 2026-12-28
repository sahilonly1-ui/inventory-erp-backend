/**
 * Adds an ERP product as a new variant of a product that is already on the website (a size or
 * colour the website doesn't have yet — e.g. the 12/256GB of a phone listed only in 8/128GB),
 * then links it. Uses the website product's own option names and wording ("8GB+128GB", and the
 * colour name the website already uses for that ERP colour), its photo of that colour, the ERP
 * EAN, SKU, MRP and stock. Price: the brand's store price when it is fresh, in stock and between
 * cost and MRP; otherwise the ERP MRP (never below cost) — the price sync then follows the store.
 */
import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';
import { sellableStockSql } from '../../common/sellableStock';
import { gql } from './client';
import { brandKey, websiteMrp, websiteQuantity, usableStatus } from './rules';
import { memOf, colourOf } from './listing.rules';
import { getSettings, link, verifyLink, forgetVariantCache, otherVariant } from './sync.service';

const q = <T = any>(sql: string, ...p: unknown[]) => prisma.$queryRawUnsafe<T[]>(sql, ...p);

const norm = (s: string) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const isMem = (v: string) => /\d\s*(gb|tb)\b/i.test(v) || /^\s*\d+\s*[/+]\s*\d+/.test(v);

/**
 * The memory value in the website's own style: an existing value ("8GB+128GB") with its numbers
 * swapped for the new ones ("12GB+256GB"); plain "12GB+256GB" when there is nothing to copy.
 */
export function memValueLike(example: { value: string; ram: number | null; storage: number | null } | null, ram: number | null, storage: number | null): string {
  const gb = (n: number) => (n >= 1024 && n % 1024 === 0 ? `${n / 1024}TB` : `${n}GB`);
  const plain = ram && storage ? `${ram}GB+${gb(storage)}` : storage ? gb(storage) : ram ? `${ram}GB` : '';
  if (!example) return plain;
  const nums = [...example.value.matchAll(/\d+(?:\.\d+)?/g)];
  // Each number in the example must be its RAM or storage, so the swap is unambiguous.
  const want = nums.map(m => (Number(m[0]) === example.ram && example.ram !== example.storage ? ram : Number(m[0]) === example.storage ? storage : undefined));
  if (!nums.length || want.some(w => w == null) || (example.ram && !want.includes(ram)) || !want.includes(storage)) return plain;
  let out = '', last = 0;
  nums.forEach((m, i) => { out += example.value.slice(last, m.index) + String(want[i]); last = m.index! + m[0].length; });
  return out + example.value.slice(last);
}

export async function addAsVariant(productId: string, shopifyProductId: string, userId: string | null) {
  const s = await getSettings();
  if (!s.shop) throw new Error('No Shopify store chosen yet');
  if (!s.locationId) throw new Error('Choose the Shopify location first (Setup)');
  if (!/^gid:\/\/shopify\/Product\/\d+$/.test(shopifyProductId)) throw new Error('Not a Shopify product id');
  const [p] = await q(`SELECT p.id, p.model, p.brand, p.ean, p.sku, p."isDeleted", p."sellingPrice"::float AS mrp, p."costPrice"::float AS cost,
                              ${sellableStockSql('p')}::int AS sellable, COALESCE(g."itemId", i.id) AS "itemId"
                       FROM products p LEFT JOIN price_watch_group_products g ON g."productId"=p.id LEFT JOIN price_watch_items i ON i."productId"=p.id
                       WHERE p.id=$1`, productId);
  if (!p || p.isDeleted) throw new Error('ERP product not found');
  const [already] = await q(`SELECT 1 FROM shopify_links WHERE "productId"=$1 UNION ALL SELECT 1 FROM shopify_link_extras WHERE "productId"=$1`, productId);
  if (already) throw new Error('This product is already attached to the website — refresh');

  const d = await gql<any>(s.shop, `query($id: ID!) { product(id: $id) { id title status
      options { name values }
      variants(first: 250) { nodes { id title sku selectedOptions { name value } media(first: 1) { nodes { id } } } } } }`, { id: shopifyProductId });
  const prod = d.product;
  if (!prod) throw new Error('That website product does not exist any more');
  const opts: { name: string; values: string[] }[] = prod.options ?? [];
  const variants: any[] = prod.variants?.nodes ?? [];
  if (variants.length >= 250) throw new Error('That website product has too many variants to add more here');
  const memOpt = opts.find(o => o.values.some(isMem)) ?? null;
  const colOpt = opts.find(o => o !== memOpt && !/^title$/i.test(o.name)) ?? null;
  if (opts.length > 2 || (opts.length === 1 && /^title$/i.test(opts[0].name)) || (!memOpt && !colOpt))
    throw new Error(`“${prod.title}” has options this can’t fill in (${opts.map(o => o.name).join(', ')}) — add the variant on Shopify, then link it with Choose…`);

  // The ERP products already linked to this website product tell how the website writes sizes and colours.
  const linked = await q(`SELECT l."variantId", p.model FROM shopify_links l JOIN products p ON p.id=l."productId" WHERE l.shop=$1 AND l."shopifyProductId"=$2`, s.shop, prod.id);
  const modelOf = new Map<string, string>(linked.map(r => [r.variantId, r.model]));
  const optOf = (v: any, o: { name: string } | null) => (o ? v.selectedOptions.find((x: any) => x.name === o.name)?.value ?? null : null);

  const mem = memOf(p.model);
  const colour = colourOf(p.model).split(' · ').filter(c => !/\d/.test(c)).join(' ') || '';
  const values: { optionName: string; name: string }[] = [];
  if (memOpt) {
    if (!mem.storage && !mem.ram) throw new Error(`Can’t tell the RAM / storage of “${p.model}” for the ${memOpt.name} option`);
    const ex = variants.map(v => ({ value: optOf(v, memOpt), m: modelOf.get(v.id) })).filter(e => e.value && e.m).map(e => ({ value: e.value as string, ...memOf(e.m!) }))[0] ?? null;
    const same = memOpt.values.find(val => { const m = memOf(val); return m.storage === mem.storage && (m.ram == null || m.ram === mem.ram); });
    values.push({ optionName: memOpt.name, name: same ?? memValueLike(ex, mem.ram, mem.storage) });
  }
  let colourValue: string | null = null;
  if (colOpt) {
    if (!colour) throw new Error(`Can’t tell the colour of “${p.model}” for the ${colOpt.name} option`);
    // The website's name for this ERP colour: from a linked variant of the same ERP colour ("Pantone Cilantro" → "Grey").
    const fromLinked = variants.find(v => modelOf.has(v.id) && norm(colourOf(modelOf.get(v.id)!)) === norm(colour));
    colourValue = (fromLinked && optOf(fromLinked, colOpt)) || colOpt.values.find(val => norm(val) === norm(colour)) || colour;
    values.push({ optionName: colOpt.name, name: colourValue });
  }
  const clash = variants.find(v => values.every(o => norm(optOf(v, { name: o.optionName }) ?? '') === norm(o.name)));
  if (clash) throw new Error(`“${prod.title} — ${clash.title}” is already on the website: link it with Choose… (or add this product’s stock to it)`);

  // Price.
  const mrp = p.mrp > 0 ? Math.round(p.mrp) : null;
  const cost = p.cost > 0 ? Number(p.cost) : null;
  let price: number | null = null, priceFrom = '';
  const [rule] = await q(`SELECT store FROM shopify_price_rules WHERE "brandKey"=$1`, brandKey(p.brand));
  let storeMrp: number | null = null;
  if (rule && p.itemId) {
    const [snap] = await q(`SELECT price::float AS price, mrp::float AS mrp, "inStock", status, pincode, title, "fetchedAt" FROM price_snapshots
                            WHERE "itemId"=$1 AND store=$2 ORDER BY "fetchedAt" DESC LIMIT 1`, p.itemId, rule.store);
    const fresh = snap && (Date.now() - new Date(snap.fetchedAt).getTime()) / 3_600_000 <= s.maxAgeHours;
    if (snap && usableStatus(rule.store, snap.status, snap.pincode) === 'ok' && fresh && (snap.inStock !== false || s.followOutOfStock) && snap.price > 0 && !otherVariant(p.model, snap.title)
        && (!cost || snap.price >= cost) && (!mrp || snap.price <= mrp)) { price = Math.round(snap.price); priceFrom = rule.store; storeMrp = snap.mrp ?? null; }
  }
  if (price == null) {
    if (!mrp) throw new Error(`No usable store price and no MRP in Product Master for “${p.model}” — set its MRP, then try again`);
    if (cost && mrp < cost) throw new Error(`MRP ₹${mrp} is below cost ₹${Math.round(cost)} for “${p.model}” — check Product Master`);
    price = mrp; priceFrom = 'MRP';
  }
  const compareAt = websiteMrp(price, mrp, storeMrp).mrp;

  // Photo: the one the website shows for this colour.
  const sameColour = colOpt ? variants.find(v => norm(optOf(v, colOpt) ?? '') === norm(colourValue ?? '') && v.media?.nodes?.[0]?.id) : null;
  const qty = websiteQuantity(Number(p.sellable) || 0, 0);
  const sku = String(p.sku || p.model).slice(0, 255);
  const r = await gql<any>(s.shop, `mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkCreate(productId: $productId, variants: $variants) { productVariants { id displayName } userErrors { field message } } }`, {
    productId: prod.id,
    variants: [{
      optionValues: values, price: price.toFixed(2), compareAtPrice: compareAt ? compareAt.toFixed(2) : null,
      ...(p.ean ? { barcodes: [{ value: String(p.ean) }] } : {}),
      inventoryPolicy: 'DENY',
      inventoryItem: { sku, tracked: true },
      inventoryQuantities: [{ locationId: s.locationId, availableQuantity: qty }],
      ...(sameColour ? { mediaId: sameColour.media.nodes[0].id } : {}),
    }],
  });
  const errs = r.productVariantsBulkCreate?.userErrors ?? [];
  if (errs.length) throw new Error(`Shopify refused the new variant: ${errs.map((e: any) => e.message).join('; ')}`);
  const created = r.productVariantsBulkCreate.productVariants?.[0];
  if (!created) throw new Error('Shopify did not create the variant');
  forgetVariantCache();
  await link(productId, created.id, userId);
  // The size / colour wording was taken from the website product itself (e.g. Cilantro is "Grey" there):
  // this link is right by construction, so "Check links" doesn't flag it.
  await verifyLink(productId, userId, true);
  logger.info({ productId, variant: created.id, price, priceFrom, qty }, 'Shopify: ERP product added to a website product as a new variant');
  return { ok: true, name: created.displayName, price, priceFrom, compareAt, qty, photo: !!sameColour };
}
