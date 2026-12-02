import { Hono } from 'hono';
import type { Db } from '../db/client.ts';
import { PERIOD_DAYS, RENEW_WINDOW_DAYS } from '../lib/pass.ts';
import { loadPrices } from '../lib/prices.ts';

// Público: la home y /suscripcion muestran los montos sin sesión.
export function pricesRoutes(db: Db) {
  const app = new Hono();
  app.get('/', async (c) => {
    const prices = await loadPrices(db);
    return c.json({ prices, periodDays: PERIOD_DAYS, renewWindowDays: RENEW_WINDOW_DAYS });
  });
  return app;
}
