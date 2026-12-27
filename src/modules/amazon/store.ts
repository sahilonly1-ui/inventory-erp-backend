/** Small shared pieces: database access and settings of the Amazon module. */
import { prisma } from '../../config/prisma';

export const q = (sql: string, ...p: unknown[]): Promise<any[]> => prisma.$queryRawUnsafe(sql, ...p) as Promise<any[]>;
export const x = (sql: string, ...p: unknown[]): Promise<number> => prisma.$executeRawUnsafe(sql, ...p) as Promise<number>;

export async function getMeta(key: string) { return (await q(`SELECT value FROM amazon_settings WHERE key=$1`, key))[0]?.value ?? null; }
export async function setMeta(key: string, value: unknown) {
  await x(`INSERT INTO amazon_settings (key, value, "updatedAt") VALUES ($1, $2::jsonb, now())
           ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, "updatedAt"=now()`, key, JSON.stringify(value));
}

export interface Address { name: string; companyName?: string; addressLine1: string; addressLine2?: string; city: string; stateOrProvinceCode?: string; postalCode: string; phoneNumber: string; email?: string }
export interface Settings { warehouses: string[]; address: Address | null }
/** First = tried first. The two the shop already sends to come first. */
const DEFAULTS: Settings = { warehouses: ['ATX1', 'LDX1', 'DEL4', 'DEL5'], address: null };

export async function getSettings(): Promise<Settings> {
  const s = (await getMeta('settings')) ?? {};
  return { warehouses: Array.isArray(s.warehouses) && s.warehouses.length ? s.warehouses : DEFAULTS.warehouses, address: s.address ?? null };
}
export async function saveSettings(patch: any): Promise<Settings> {
  const next = await getSettings();
  if (patch.warehouses !== undefined) {
    const list = [...new Set((Array.isArray(patch.warehouses) ? patch.warehouses : String(patch.warehouses).split(/[\s,]+/)).map((w: any) => String(w).trim().toUpperCase()).filter(Boolean))] as string[];
    if (!list.length || list.some(w => !/^[A-Z0-9]{3,8}$/.test(w))) throw new Error('Write warehouse codes like ATX1, LDX1');
    next.warehouses = list.slice(0, 20);
  }
  if (patch.address !== undefined) {
    const a = patch.address ?? {};
    const t = (k: string, max: number) => String(a[k] ?? '').trim().slice(0, max);
    const out: Address = { name: t('name', 50), companyName: t('companyName', 50), addressLine1: t('addressLine1', 180), addressLine2: t('addressLine2', 60), city: t('city', 30), stateOrProvinceCode: t('stateOrProvinceCode', 64), postalCode: t('postalCode', 6), phoneNumber: t('phoneNumber', 20) };
    for (const [k, label] of [['name', 'contact name'], ['addressLine1', 'address'], ['city', 'city'], ['stateOrProvinceCode', 'state'], ['phoneNumber', 'phone']] as const) if (!out[k]) throw new Error(`Fill in the ${label}`);
    if (!/^\d{6}$/.test(out.postalCode)) throw new Error('PIN code must be 6 digits');
    next.address = out;
  }
  await setMeta('settings', next);
  return next;
}
