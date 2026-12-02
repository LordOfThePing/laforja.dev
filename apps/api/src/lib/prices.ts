import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import { planPrices } from '../db/schema.ts';
import type { Plan } from '../routes/subscription.ts';

export type Currency = 'ARS' | 'USD';
export type Period = 'month' | 'year';

// Lo único que se vende: pago único de 1 mes en pesos, o de 1 año en pesos o en dólares. Ya no hay
// suscripción mensual (las preapprovals que existen siguen hasta que se cancelen).
export const OFFERS: readonly { period: Period; currency: Currency }[] = [
  { period: 'month', currency: 'ARS' },
  { period: 'year', currency: 'ARS' },
  { period: 'year', currency: 'USD' },
];

export function isOffer(period: unknown, currency: unknown): period is Period {
  return OFFERS.some((o) => o.period === period && o.currency === currency);
}

// Montos en centavos.
export type PriceTable = Record<Plan, { month: { ARS: number }; year: { ARS: number; USD: number } }>;

export function priceOf(table: PriceTable, plan: Plan, period: Period, currency: Currency): number {
  const byCurrency = table[plan][period] as Partial<Record<Currency, number>>;
  const amount = byCurrency[currency];
  if (amount === undefined) throw new Error(`No se vende ${plan} ${period} en ${currency}`);
  return amount;
}

const PLANS: readonly Plan[] = ['basic', 'pro'];

// Tope de cordura: un typo de un cero de más en el panel no tiene que salir a cobrar.
const MAX_AMOUNT = 1_000_000_000;

export async function loadPrices(db: Db): Promise<PriceTable> {
  const rows = await db.select().from(planPrices);
  const find = (plan: Plan, period: Period, currency: Currency) => {
    const row = rows.find((r) => r.plan === plan && r.period === period && r.currency === currency);
    // La migración 0014 carga las seis filas y el panel no permite borrarlas.
    if (!row) throw new Error(`Falta el precio ${plan}/${period}/${currency} en plan_prices`);
    return row.amount;
  };
  const table = {} as PriceTable;
  for (const plan of PLANS) {
    table[plan] = {
      month: { ARS: find(plan, 'month', 'ARS') },
      year: { ARS: find(plan, 'year', 'ARS'), USD: find(plan, 'year', 'USD') },
    };
  }
  return table;
}

export type PriceInput = { plan: Plan; period: Period; currency: Currency; amount: number };

export function parsePrices(raw: unknown): PriceInput[] | null {
  const list = (raw as { prices?: unknown } | null)?.prices;
  if (!Array.isArray(list) || list.length === 0) return null;
  const parsed: PriceInput[] = [];
  for (const item of list) {
    const { plan, period, currency, amount } = (item ?? {}) as Record<string, unknown>;
    if (!PLANS.includes(plan as Plan) || !isOffer(period, currency)) return null;
    if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0 || amount > MAX_AMOUNT) return null;
    parsed.push({ plan: plan as Plan, period, currency: currency as Currency, amount });
  }
  return parsed;
}

export async function savePrices(db: Db, prices: PriceInput[]): Promise<void> {
  await db
    .insert(planPrices)
    .values(prices.map((p) => ({ ...p, updatedAt: new Date() })))
    .onConflictDoUpdate({
      target: [planPrices.plan, planPrices.period, planPrices.currency],
      set: { amount: sql`excluded.amount`, updatedAt: sql`excluded.updated_at` },
    });
}
