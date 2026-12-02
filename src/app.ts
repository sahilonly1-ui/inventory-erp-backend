import express, { Application } from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import cors from 'cors';
import compression from 'compression';
import { env } from './config/env';
import { globalLimiter } from './middlewares/rateLimiter';
import { errorHandler, notFoundHandler } from './middlewares/errorHandler';
import apiRoutes from './routes';
import { logger } from './config/logger';
import { oauthRouter } from './modules/shopify/oauth';

export function createApp(): Application {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(pinoHttp({ logger }));
  app.use(helmet({
    contentSecurityPolicy: false,
    frameguard: false,
  }));
  app.use(
    cors({
      origin: env.CORS_ORIGINS === '*' ? true : env.CORS_ORIGINS.split(',').map((o) => o.trim()),
      credentials: true,
      // Let the browser reuse the CORS check for 10 minutes instead of sending an
      // extra OPTIONS round-trip (India → Oregon) before every API call.
      maxAge: 600,
    }),
  );
  // Gzip every response. Product, IMEI and report lists are large JSON, and
  // on a phone's mobile data uncompressed responses were a big part of the
  // slow first load. JSON shrinks ~80-90%. Socket.IO runs on its own path and
  // is unaffected; anything streamed as an event-stream is left alone.
  app.use(compression({
    threshold: 1024,
    filter: (req, res) => (String(res.getHeader('Content-Type') || '').includes('text/event-stream') ? false : compression.filter(req, res)),
  }));
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use(globalLimiter);
  app.use('/api/v1', apiRoutes);

  // ── One-time DB setup endpoint ──────────────────────────────────────────────
  app.get('/db-setup', async (_req, res) => {
    try {
      const { ensureSchema } = require('./server') as typeof import('./server');
      await ensureSchema();
      return res.json({ ok: true, message: 'Schema migration ran — check server logs for the applied/skipped/error counts.' });
    } catch (e: any) {
      return res.json({ ok: false, error: e?.message || String(e) });
    }
  });

  // Shopify app install (OAuth) — token stored encrypted, never logged.
  app.use(oauthRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
