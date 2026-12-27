/**
 * FBA shipments to an Amazon warehouse, made from the ERP.
 *
 * Amazon's order of steps for India:
 *   plan → placement at the chosen warehouse → box details → [admin confirms] placement (final)
 *   → own transport → appointment slots → [admin picks] appointment
 *
 * Amazon works on most steps in the background, so each shipment keeps its step in the
 * database and carries on after a server restart. Nothing final happens without the admin's
 * click: confirming the placement and booking the appointment are separate buttons.
 * ERP stock is not touched: the goods leave the ERP with the normal Stock Out.
 */
import { logger } from '../../config/logger';
import { sellableStockSql } from '../../common/sellableStock';
import * as amz from './client';
import { q, x, getSettings } from './store';

export type Step = 'draft' | 'planning' | 'placing' | 'boxes' | 'packing' | 'ready' | 'confirming' | 'transporting' | 'transport' | 'transport_confirming' | 'slotting' | 'slots' | 'booked' | 'cancelled';
const WAITING: Step[] = ['planning', 'placing', 'packing', 'confirming', 'transporting', 'transport_confirming', 'slotting'];

interface Item { productId: string; sku: string; asin: string | null; name: string; quantity: number }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/** Seconds between two looks at a step Amazon is working on (short in tests). */
const POLL_MS = () => Number(process.env.AMAZON_POLL_MS) || 5000;

async function load(id: string) {
  const [s] = await q(`SELECT * FROM amazon_shipments WHERE id=$1`, id);
  if (!s) throw new Error('Shipment not found');
  return s as { id: string; name: string; warehouse: string; items: Item[]; boxes: any[]; step: Step; state: any; problem: string | null };
}
/** Moves a shipment on only if it is still where we think it is, so a double click does nothing twice. */
async function move(id: string, from: Step, to: Step, state: any, problem: string | null = null) {
  const n = await x(`UPDATE amazon_shipments SET step=$3, state=$4::jsonb, problem=$5, "updatedAt"=now() WHERE id=$1 AND step=$2`, id, from, to, JSON.stringify(state), problem);
  if (!n) throw new Error('This shipment is already on another step. Refresh the page');
}

export async function list() {
  const rows = await q(`SELECT * FROM amazon_shipments ORDER BY "createdAt" DESC LIMIT 100`);
  for (const r of rows) if (WAITING.includes(r.step)) carryOn(r.id);   // after a restart
  return rows;
}

// ── Draft: works without Amazon ────────────────────────────────────────────
export async function create(b: { items: { productId: string; quantity: number }[]; warehouse?: string }, userId: string | null) {
  const s = await getSettings();
  const warehouse = String(b.warehouse || s.warehouses[0]).trim().toUpperCase();
  if (!/^[A-Z0-9]{3,8}$/.test(warehouse)) throw new Error('Choose a warehouse');
  const want = new Map<string, number>();
  for (const i of Array.isArray(b.items) ? b.items : []) {
    const n = Number(i?.quantity);
    if (!Number.isInteger(n) || n < 1) throw new Error('Quantity must be a whole number of 1 or more');
    want.set(String(i.productId), (want.get(String(i.productId)) ?? 0) + n);
  }
  if (!want.size) throw new Error('Tick some products first');
  const rows = await q(`SELECT p.id, p.model, l.sku, l.asin, ${sellableStockSql('p')}::int AS stock FROM products p LEFT JOIN amazon_links l ON l."productId"=p.id WHERE p.id = ANY($1::text[]) AND p."isDeleted"=false`, [...want.keys()]);
  if (rows.length !== want.size) throw new Error('Some products are not in the ERP any more. Refresh the page');
  const unfixed = rows.filter(r => !r.sku);
  if (unfixed.length) throw new Error(`Choose the Amazon listing first for: ${unfixed.slice(0, 5).map(r => r.model).join(', ')}${unfixed.length > 5 ? ` and ${unfixed.length - 5} more` : ''}`);
  const over = rows.filter(r => want.get(r.id)! > Number(r.stock));
  if (over.length) throw new Error(`Not enough stock: ${over.slice(0, 5).map(r => `${r.model} (${r.stock} in ERP)`).join(', ')}`);
  const items: Item[] = rows.map(r => ({ productId: r.id, sku: r.sku, asin: r.asin, name: r.model, quantity: want.get(r.id)! }));
  const units = items.reduce((n, i) => n + i.quantity, 0);
  const day = new Date().toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short' });
  const [row] = await q(`INSERT INTO amazon_shipments (name, warehouse, items, "createdBy") VALUES ($1,$2,$3::jsonb,$4) RETURNING id`, `ERP ${day} ${warehouse} ${units}u`, warehouse, JSON.stringify(items), userId);
  return { id: row.id };
}
export async function setWarehouse(id: string, warehouse: string) {
  const w = String(warehouse).trim().toUpperCase();
  if (!/^[A-Z0-9]{3,8}$/.test(w)) throw new Error('Warehouse codes look like ATX1');
  const n = await x(`UPDATE amazon_shipments SET warehouse=$2, problem=NULL, "updatedAt"=now() WHERE id=$1 AND step='draft'`, id, w);
  if (!n) throw new Error('The warehouse can only be changed before the plan is made on Amazon');
  return { ok: true };
}

// ── Buttons ────────────────────────────────────────────────────────────────
const inItems = (items: Item[], owners: Record<string, { labelOwner?: string; prepOwner?: string }> = {}): amz.InItem[] =>
  items.map(i => ({ msku: i.sku, quantity: i.quantity, labelOwner: owners[i.sku]?.labelOwner ?? 'SELLER', prepOwner: owners[i.sku]?.prepOwner ?? 'NONE' }));

/** Makes the plan on Amazon and asks for the chosen warehouse. Can still be cancelled. */
export const plan = (id: string) => press(id, () => makePlan(id));
async function makePlan(id: string): Promise<void> {
  const s = await load(id);
  const { address } = await getSettings();
  if (!address) throw new Error('Fill in the pickup address in Setup first');
  if (!amz.liveAllowed()) throw new Error('Making shipments on Amazon is not open yet. See Setup');
  const now = await q(`SELECT p.id, p.model, ${sellableStockSql('p')}::int AS stock FROM products p WHERE p.id = ANY($1::text[])`, s.items.map(i => i.productId));
  const over = s.items.filter(i => i.quantity > Number(now.find(r => r.id === i.productId)?.stock ?? 0));
  if (over.length) throw new Error(`Stock has changed. Not enough of: ${over.map(i => i.name).slice(0, 5).join(', ')}`);
  await move(id, 'draft', 'planning', { ...s.state, ops: [] });
  await start(id, 'planning', 'draft', async st => {
    const r = await amz.inbound.createPlan(s.name, { ...address, countryCode: 'IN' }, inItems(s.items, st.owners));
    return { ...st, planId: r.inboundPlanId, ops: [r.operationId] };
  });
}

/** Box sizes for every part of the shipment. Sizes in cm, weight in kg. */
export function boxes(id: string, input: any[]) {
  return press(id, async () => {
    const s = await load(id);
    if (s.step !== 'boxes' && s.step !== 'ready') throw new Error('Box details are not needed at this step');
    const clean = (Array.isArray(input) ? input : []).map((b: any) => {
      const n = (v: any) => Number(v);
      const items = (Array.isArray(b?.items) ? b.items : []).map((i: any) => ({ sku: String(i.sku), quantity: n(i.quantity) })).filter((i: any) => i.quantity > 0);
      if (![b?.length, b?.width, b?.height, b?.weight].every(v => n(v) > 0 && n(v) <= 500)) throw new Error('Fill in length, width, height (cm) and weight (kg) of every box');
      if (!Number.isInteger(n(b.count)) || n(b.count) < 1) throw new Error('Number of boxes must be 1 or more');
      if (!items.length || items.some((i: any) => !Number.isInteger(i.quantity))) throw new Error('Say what is in every box');
      return { shipmentId: String(b.shipmentId), length: n(b.length), width: n(b.width), height: n(b.height), weight: n(b.weight), count: n(b.count), items };
    });
    for (const part of s.state.parts as any[]) {
      for (const it of part.items as { sku: string; quantity: number }[]) {
        const packed = clean.filter(b => b.shipmentId === part.shipmentId).reduce((n, b) => n + b.count * (b.items.find((i: any) => i.sku === it.sku)?.quantity ?? 0), 0);
        if (packed !== it.quantity) throw new Error(`${it.sku}: ${packed} in the boxes, ${it.quantity} in the shipment. They must be equal`);
      }
    }
    if (clean.some(b => b.items.some((i: any) => !(s.state.parts as any[]).find(p => p.shipmentId === b.shipmentId)?.items.some((p: any) => p.sku === i.sku)))) throw new Error('A box holds something that is not in that shipment');
    await x(`UPDATE amazon_shipments SET boxes=$2::jsonb WHERE id=$1`, id, JSON.stringify(clean));
    await move(id, s.step, 'packing', { ...s.state, ops: [] });
    const owner = new Map(inItems(s.items, s.state.owners).map(i => [i.msku, i]));
    await start(id, 'packing', 'boxes', async st => {
      const r = await amz.inbound.setPacking(st.planId, (st.parts as any[]).map(p => ({ shipmentId: p.shipmentId, boxes: clean.filter(b => b.shipmentId === p.shipmentId).map(b => ({
        contentInformationSource: 'BOX_CONTENT_PROVIDED', quantity: b.count,
        dimensions: { length: b.length, width: b.width, height: b.height, unitOfMeasurement: 'CM' }, weight: { value: b.weight, unit: 'KG' },
        items: b.items.map((i: any) => ({ ...owner.get(i.sku)!, quantity: i.quantity })) })) })));
      return { ...st, ops: [r.operationId] };
    });
  });
}

/** Final: Amazon creates the FBA shipment number. The warehouse and items cannot be changed afterwards. */
export function confirm(id: string) {
  return press(id, async () => {
    const s = await load(id);
    await move(id, 'ready', 'confirming', { ...s.state, ops: [] });
    await start(id, 'confirming', 'ready', async st => ({ ...st, ops: [(await amz.inbound.confirmPlacement(st.planId, st.placementOptionId)).operationId] }));
  });
}
export function transport(id: string, choice: Record<string, string>) {
  return press(id, async () => {
    const s = await load(id);
    const picks = (s.state.parts as any[]).map(p => ({ shipmentId: p.shipmentId, transportationOptionId: String(choice?.[p.shipmentId] ?? '') }));
    for (const p of picks) if (!(s.state.transport?.[p.shipmentId] ?? []).some((o: any) => o.id === p.transportationOptionId)) throw new Error('Choose how each part goes to the warehouse');
    await move(id, 'transport', 'transport_confirming', { ...s.state, ops: [] });
    await start(id, 'transport_confirming', 'transport', async st => ({ ...st, ops: [(await amz.inbound.confirmTransport(st.planId, picks)).operationId] }));
  });
}
/** Fresh list of free appointment times. */
export function newSlots(id: string) {
  return press(id, async () => {
    const s = await load(id);
    if (s.step !== 'slots' && s.step !== 'booked') throw new Error('Appointments come after the shipment is confirmed');
    await move(id, s.step, 'slotting', { ...s.state, ops: [] });
    await start(id, 'slotting', 'slots', askSlots);
  });
}
export function book(id: string, shipmentId: string, slotId: string) {
  return press(id, async () => {
    const s = await load(id);
    if (s.step !== 'slots') throw new Error('Load the appointment times first');
    const slot = (s.state.slots?.[shipmentId] ?? []).find((o: any) => o.slotId === slotId);
    if (!slot) throw new Error('That time is not in the list any more. Load the times again');
    const had = s.state.booked?.[shipmentId];
    const r = await amz.inbound.book(s.state.planId, shipmentId, slotId, had ? 'SLOT_NOT_SUITABLE' : undefined);
    const d = r.selfShipAppointmentDetails ?? {};
    const booked = { ...(s.state.booked ?? {}), [shipmentId]: { appointmentId: d.appointmentId ?? null, status: d.appointmentStatus ?? null, start: d.appointmentSlotTime?.startTime ?? slot.start, end: d.appointmentSlotTime?.endTime ?? slot.end } };
    await move(id, 'slots', (s.state.parts as any[]).every(p => booked[p.shipmentId]) ? 'booked' : 'slots', { ...s.state, booked });
  });
}
/** Before the final confirmation this only drops a plan. Afterwards it is refused here: use Seller Central. */
export function cancel(id: string) {
  return press(id, async () => {
    const s = await load(id);
    if (!['draft', 'boxes', 'ready'].includes(s.step)) throw new Error('This shipment is confirmed on Amazon (or still being worked on). Cancel it in Seller Central if you must');
    if (s.state.planId) await amz.inbound.cancelPlan(s.state.planId);
    await move(id, s.step, 'cancelled', s.state);
  });
}

// ── Carrying on by itself ──────────────────────────────────────────────────
/** Sends one request. If it fails the shipment goes back to the button it came from, with the reason. */
async function start(id: string, at: Step, back: Step, send: (state: any) => Promise<any>) {
  const s = await load(id);
  try { await move(id, at, at, await send(s.state)); }
  catch (e: any) { await move(id, at, back, s.state, String(e?.message || e)); throw e; }
}
/** Shipments being worked on right now, by a button or by the background loop. */
const busy = new Set<string>();
/** One button at a time per shipment; the background loop takes over when it is done. */
async function press(id: string, fn: () => Promise<void>) {
  if (busy.has(id)) throw new Error('This shipment is being worked on right now. Wait a moment');
  busy.add(id);
  try { await fn(); } finally { busy.delete(id); }
  carryOn(id);
  return { ok: true };
}
export function carryOn(id: string) {
  if (busy.has(id)) return;
  busy.add(id);
  void (async () => {
    try { for (let i = 0; i < 240; i++) { if (!(await advance(id))) break; } }
    catch (e: any) { logger.warn({ err: e?.message, id }, 'Amazon shipment: will look again later'); await x(`UPDATE amazon_shipments SET problem=$2 WHERE id=$1`, id, String(e?.message || e)).catch(() => undefined); }
    finally { busy.delete(id); }
  })();
}
const BACK: Partial<Record<Step, Step>> = { planning: 'draft', placing: 'draft', packing: 'boxes', confirming: 'ready', transporting: 'transport', transport_confirming: 'transport', slotting: 'slots' };

/** Amazon says who may label / prepare a SKU when our first guess is wrong. Only NONE or SELLER are used: AMAZON costs money. */
export function ownersFrom(problems: string[], items: { sku: string }[], old: any = {}) {
  const out = { ...old }; let changed = false;
  for (const t of problems) {
    const field = /labelOwner/.test(t) ? 'labelOwner' : /prepOwner/.test(t) ? 'prepOwner' : null;
    const accepted = t.match(/Accepted values: \[([^\]]*)\]/i)?.[1]?.split(',').map(v => v.trim());
    const pick = accepted?.find(v => v === 'NONE') ?? accepted?.find(v => v === 'SELLER');
    if (!field || !pick) continue;
    for (const i of items) if (t.includes(i.sku) && out[i.sku]?.[field] !== pick) { out[i.sku] = { ...(out[i.sku] ?? {}), [field]: pick }; changed = true; }
  }
  return changed ? out : null;
}

/** Looks at one shipment once. True = still something to wait for or to do. */
async function advance(id: string): Promise<boolean> {
  const s = await load(id);
  if (!WAITING.includes(s.step)) return false;
  const st = s.state;
  for (const op of st.ops ?? []) {
    const r = await amz.inbound.operation(op);
    if (r.operationStatus === 'IN_PROGRESS') { await sleep(POLL_MS()); return true; }
    if (r.operationStatus === 'FAILED') {
      const problems = (r.operationProblems ?? []).filter((p: any) => p.severity !== 'WARNING').map((p: any) => [p.message, p.details].filter(Boolean).join(': '));
      const owners = s.step === 'planning' && !st.retriedOwners ? ownersFrom(problems, s.items, st.owners) : null;
      if (owners) {   // the plan was not made: once more with the owners Amazon accepts
        await move(id, 'planning', 'draft', { owners, retriedOwners: true });
        await makePlan(id).catch(() => undefined);
        return true;
      }
      await move(id, s.step, BACK[s.step]!, { ...st, ops: [] }, problems.join(' · ').slice(0, 1500) || 'Amazon could not do this step');
      return false;
    }
  }
  if (!(st.ops ?? []).length) {   // the server stopped between asking and noting the answer
    await move(id, s.step, BACK[s.step]!, st, 'This step was interrupted. Check in Seller Central whether it went through, then press the button again');
    return false;
  }

  if (s.step === 'planning') {
    await move(id, 'planning', 'placing', { ...st, ops: [] });
    await start(id, 'placing', 'draft', async t => ({ ...t, ops: [(await amz.inbound.generatePlacement(t.planId, s.warehouse, inItems(s.items, t.owners))).operationId] }));
  } else if (s.step === 'placing') {
    const options = ((await amz.inbound.placements(st.planId)).placementOptions ?? []).filter((o: any) => o.status === 'OFFERED');
    const cost = (o: any) => (o.fees ?? []).reduce((n: number, f: any) => n + Number(f.value?.amount ?? 0), 0);
    const o = options.sort((a: any, b: any) => cost(a) - cost(b) || a.shipmentIds.length - b.shipmentIds.length)[0];
    if (!o) { await move(id, 'placing', 'draft', { ...st, ops: [] }, `Amazon offers no place at ${s.warehouse} for these products. Try another warehouse`); return false; }
    const parts: any[] = [];
    for (const shipmentId of o.shipmentIds) {
      const d = await amz.inbound.shipment(st.planId, shipmentId);
      const its = (await amz.call({ op: 'shipmentItems', perSecond: 1.8, path: `/inbound/fba/2024-03-20/inboundPlans/${encodeURIComponent(st.planId)}/shipments/${encodeURIComponent(shipmentId)}/items`, query: { pageSize: '1000' } })).items ?? [];
      parts.push({ shipmentId, warehouse: d.destination?.warehouseId ?? null, city: d.destination?.address?.city ?? null, items: its.map((i: any) => ({ sku: i.msku, quantity: i.quantity })) });
    }
    await move(id, 'placing', 'boxes', { ...st, ops: [], placementOptionId: o.placementOptionId, fee: cost(o), parts });
  } else if (s.step === 'packing') {
    await move(id, 'packing', 'ready', { ...st, ops: [] });
  } else if (s.step === 'confirming') {
    const parts: any[] = [];
    for (const p of st.parts) parts.push({ ...p, confirmationId: (await amz.inbound.shipment(st.planId, p.shipmentId)).shipmentConfirmationId ?? null });
    const ready = new Date(Date.now() + 24 * 3_600_000).toISOString().slice(0, 16) + 'Z';
    await move(id, 'confirming', 'transporting', { ...st, parts, ops: [] });
    await start(id, 'transporting', 'transport', async t => ({ ...t, ops: [(await amz.inbound.generateTransport(t.planId, t.placementOptionId, parts.map(p => ({ shipmentId: p.shipmentId, readyToShipWindow: { start: ready } })))).operationId] }));
  } else if (s.step === 'transporting') {
    const choice: Record<string, any[]> = {};
    for (const p of st.parts) choice[p.shipmentId] = ((await amz.inbound.transports(st.planId, st.placementOptionId, p.shipmentId)).transportationOptions ?? [])
      .filter((t: any) => t.shippingSolution === 'USE_YOUR_OWN_CARRIER' && t.shipmentId === p.shipmentId)
      .map((t: any) => ({ id: t.transportationOptionId, mode: t.shippingMode, carrier: t.carrier?.name ?? t.carrier?.alphaCode ?? null }));
    const none = Object.values(choice).some(c => !c.length);
    await move(id, 'transporting', 'transport', { ...st, ops: [], transport: choice }, none ? 'Amazon gave no "own transport" option. Finish this shipment in Seller Central' : null);
  } else if (s.step === 'transport_confirming') {
    await move(id, 'transport_confirming', 'slotting', { ...st, ops: [] });
    await start(id, 'slotting', 'slots', askSlots);
  } else if (s.step === 'slotting') {
    const slots: Record<string, any[]> = {};
    for (const p of st.parts) slots[p.shipmentId] = ((await amz.inbound.slots(st.planId, p.shipmentId)).selfShipAppointmentSlotsAvailability?.slots ?? [])
      .map((o: any) => ({ slotId: o.slotId, start: o.slotTime?.startTime, end: o.slotTime?.endTime })).filter((o: any) => o.start).sort((a: any, b: any) => +new Date(a.start) - +new Date(b.start));
    const none = Object.values(slots).some(a => !a.length);
    await move(id, 'slotting', 'slots', { ...st, ops: [], slots }, none ? `No free appointment at ${s.warehouse} right now. Load the times again later` : null);
  }
  return true;
}
async function askSlots(st: any) {
  const ops: string[] = [];
  for (const p of st.parts) ops.push((await amz.inbound.generateSlots(st.planId, p.shipmentId)).operationId);
  return { ...st, ops };
}
