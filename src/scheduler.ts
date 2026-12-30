import cron from 'node-cron';
import { logger } from './config/logger';
import { sendDailyStockInBackup } from './modules/reports/dailyBackup.service';
import { tick as priceWatchTick } from './modules/pricewatch/pricewatch.service';
import { tick as shopifyTick, stockChanged as shopifyStockChanged } from './modules/shopify/sync.service';
import { tick as amazonTick } from './modules/amazon/pages.service';
import { fullRun as amazonPrices } from './modules/amazon/prices.service';
import { domainEvents, StockChangedEvent } from './common/events';

// Day-end in the showroom's timezone, not the server's — Render runs UTC, so
// without this the "daily" mail would fire mid-afternoon local time and miss
// the evening's stock-in.
const TZ = process.env.BACKUP_TZ || 'Asia/Kolkata';
const SCHEDULE = process.env.BACKUP_CRON || '30 22 * * *'; // 10:30 PM IST

function todayInTz(tz: string): string {
  // en-CA formats as YYYY-MM-DD, which is what the query helpers expect.
  return new Date().toLocaleDateString('en-CA', { timeZone: tz });
}

export function startScheduler(): void {
  startPriceWatch();
  startShopifySync();
  startAmazon();
  if (process.env.BACKUP_ENABLED === 'false') {
    logger.info('Daily backup scheduler disabled via BACKUP_ENABLED=false');
    return;
  }
  if (!cron.validate(SCHEDULE)) {
    logger.error({ SCHEDULE }, 'Invalid BACKUP_CRON — scheduler not started');
    return;
  }

  cron.schedule(SCHEDULE, async () => {
    const date = todayInTz(TZ);
    logger.info({ date }, 'Daily stock-in backup starting');
    try {
      await sendDailyStockInBackup(date);
    } catch (err) {
      // Never let a scheduled failure bubble into an unhandled rejection.
      logger.error({ err }, 'Daily stock-in backup threw');
    }
  }, { timezone: TZ });

  logger.info({ schedule: SCHEDULE, timezone: TZ }, 'Daily stock-in backup scheduled');
}

// Market Price Watch: keep the watch list in step with stock and prune old
// snapshots. Prices themselves are collected by Claude in Chrome.
function startPriceWatch(): void {
  if (process.env.PRICE_WATCH_ENABLED === 'false') return;
  cron.schedule('*/30 * * * *', async () => {
    try { await priceWatchTick(); }
    catch (err) { logger.error({ err }, 'Price watch tick threw'); }
  }, { timezone: TZ });
}

// Amazon (reading only): once a day the listings and "may we sell it?" for every product in stock,
// checked every 15 minutes so a restart just carries on. Market Prices six times a day, every 3 hours:
// missing pages are searched again, then all prices read.
function startAmazon(): void {
  const safe = (name: string, f: () => Promise<void>) => async () => { try { await f(); } catch (err: any) { logger.error({ err: err?.message }, `${name} failed`); } };
  // Prices last read before coupons and deals were part of it: read once now instead of at the next round.
  setTimeout(safe('Amazon first coupon reading', async () => {
    const m = await (await import('./modules/amazon/store')).getMeta('pricesInfo');
    if (m && m.coupons === undefined) await (await import('./modules/amazon/prices.service')).readPrices();
  }), 90_000);
  cron.schedule('4,19,34,49 * * * *', safe('Amazon daily check', amazonTick), { timezone: TZ });
  // Bank websites are read only if the admin switched that on (Market Prices → Amazon offers).
  cron.schedule('20 6,10,14,20 * * *', safe('Bank websites', async () => {
    if (await (await import('./modules/pricewatch/amazonOffers')).sites()) await (await import('./modules/pricewatch/pricewatch.service')).dispatchWorkflow('bank-offers.yml');
  }), { timezone: TZ });
  cron.schedule('40 7,10,13,16,19,22 * * *', safe('Amazon prices', () => amazonPrices()), { timezone: TZ });
}

// ERP → Shopify: a stock movement is pushed within ~15 s, and a full check of every
// linked product runs every 3 minutes (catches any path that moves stock without an
// event). Does nothing until the admin switches the sync to Live.
function startShopifySync(): void {
  if (process.env.SHOPIFY_SYNC_ENABLED === 'false') return;
  domainEvents.on('stock.changed', (e: StockChangedEvent) => shopifyStockChanged(e.productId));
  let busy = false;
  cron.schedule('*/3 * * * *', async () => {
    if (busy) return;
    busy = true;
    try { await shopifyTick(); }
    catch (err: any) { logger.error({ err: err?.message }, 'Shopify sync tick failed'); }
    finally { busy = false; }
  }, { timezone: TZ });
}
