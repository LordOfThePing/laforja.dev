import type { Currency, Period, Plan, Prices, Provider } from './api';

export type { Period };

// Lo que el usuario eligió pagar: 1 mes (suscripción mensual, siempre en pesos) o 1 año (pago único,
// en pesos o en dólares).
export type Billing = { period: Period; currency: Currency };

const PREFIX: Record<Currency, string> = { ARS: '$', USD: 'US$' };
const whole = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 0 });
const cents = new Intl.NumberFormat('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Montos en centavos (como los guarda la API). Los decimales solo aparecen si los hay: $6.999, US$24,50.
export function formatPrice(amount: number, currency: Currency): string {
  const format = amount % 100 === 0 ? whole : cents;
  return `${PREFIX[currency]}${format.format(amount / 100)}`;
}

// ?periodo=mes|anio&moneda=ars|usd (los toggles) y, después, las cookies que deja el middleware.
export const PERIOD_COOKIE = 'lf_periodo';
export const CURRENCY_COOKIE = 'lf_moneda';

export function parsePeriod(value: string | null | undefined): Period | null {
  return value === 'mes' ? 'month' : value === 'anio' ? 'year' : null;
}

export function parseCurrency(value: string | null | undefined): Currency | null {
  return value === 'ars' ? 'ARS' : value === 'usd' ? 'USD' : null;
}

function cookie(request: Request, name: string): string | null {
  const match = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(request.headers.get('cookie') ?? '');
  return match?.[1] ?? null;
}

// El mes solo se vende en pesos: elegir dólares tiene sentido únicamente para el año.
export function normalizeBilling(period: Period, currency: Currency): Billing {
  return period === 'month' ? { period, currency: 'ARS' } : { period, currency };
}

// Elige el usuario; el país de Cloudflare (CF-IPCountry) solo decide la primera vista: desde afuera
// arranca en 1 año en dólares, en Argentina (o en local) en 1 mes en pesos.
export function resolveBilling(request: Request, url: URL): Billing {
  const country = request.headers.get('cf-ipcountry');
  const abroad = Boolean(country && country !== 'AR' && country !== 'XX');
  const period =
    parsePeriod(url.searchParams.get('periodo')) ??
    parsePeriod(cookie(request, PERIOD_COOKIE)) ??
    (abroad ? 'year' : 'month');
  const currency =
    parseCurrency(url.searchParams.get('moneda')) ??
    parseCurrency(cookie(request, CURRENCY_COOKIE)) ??
    (abroad ? 'USD' : 'ARS');
  return normalizeBilling(period, currency);
}

export function billingQuery(billing: Billing): string {
  return billing.period === 'month' ? 'periodo=mes' : `periodo=anio&moneda=${billing.currency.toLowerCase()}`;
}

export const PERIOD_LABEL: Record<Period, string> = { month: '1 mes', year: '1 año' };

// Lo que va al lado del monto: "ARS / mes" (suscripción) o "USD · 1 año" (pago único).
export function billingPer(billing: Billing): string {
  return billing.period === 'month' ? `${billing.currency} / mes` : `${billing.currency} · ${PERIOD_LABEL.year}`;
}

export function billingAmount(prices: Prices | null, plan: Plan, billing: Billing): number | null {
  if (!prices) return null;
  const byPeriod = prices.prices[plan][billing.period] as Partial<Record<Currency, number>>;
  return byPeriod[billing.currency] ?? null;
}

export function billingPrice(prices: Prices | null, plan: Plan, billing: Billing): string | null {
  const amount = billingAmount(prices, plan, billing);
  return amount === null ? null : formatPrice(amount, billing.currency);
}

// Cuántos meses regala el año frente a 12 meses en pesos (sale de los precios del panel).
export function freeMonths(prices: Prices | null): number {
  if (!prices) return 0;
  const { month, year } = prices.prices.basic;
  return Math.max(0, Math.round(12 - year.ARS / month.ARS));
}

export function periodDays(prices: Prices | null, period: Period): number {
  return prices?.periodDays[period] ?? (period === 'year' ? 365 : 30);
}

export function renewWindowDays(prices: Prices | null): number {
  return prices?.renewWindowDays ?? 5;
}

// Desde cuándo se puede volver a comprar un plan que vence en `periodEnd`.
export function renewFrom(periodEnd: string | null, prices: Prices | null): Date | null {
  if (!periodEnd) return null;
  return new Date(new Date(periodEnd).getTime() - renewWindowDays(prices) * 24 * 60 * 60 * 1000);
}

export const PROVIDER_LABEL: Record<Provider, string> = {
  mercadopago: 'MercadoPago',
  mercadopago_pass: 'MercadoPago',
  lemonsqueezy: 'Lemon Squeezy',
};
