import { type Currency, type Prices, type Provider, PROVIDER_CURRENCY } from './api';

export type Region = 'ar' | 'intl';

const PREFIX: Record<Currency, string> = { ARS: '$', USD: 'US$' };
const whole = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 0 });
const cents = new Intl.NumberFormat('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Montos en centavos (como los guarda la API). Los decimales solo aparecen si los hay: $6.999, US$24,50.
export function formatPrice(amount: number, currency: Currency): string {
  const format = amount % 100 === 0 ? whole : cents;
  return `${PREFIX[currency]}${format.format(amount / 100)}`;
}

// La moneda la elige el usuario: ?region= (el toggle) y, después, la cookie que deja el middleware.
// El país de Cloudflare (CF-IPCountry) solo decide la primera vista. Sin nada (local) es ARS.
export const REGION_COOKIE = 'lf_moneda';

export function parseRegion(value: string | null | undefined): Region | null {
  return value === 'ar' || value === 'intl' ? value : null;
}

function cookieRegion(request: Request): Region | null {
  const match = /(?:^|;\s*)lf_moneda=([^;]+)/.exec(request.headers.get('cookie') ?? '');
  return parseRegion(match?.[1]);
}

export function resolveRegion(request: Request, url: URL): Region {
  const chosen = parseRegion(url.searchParams.get('region')) ?? cookieRegion(request);
  if (chosen) return chosen;
  const country = request.headers.get('cf-ipcountry');
  return country && country !== 'AR' && country !== 'XX' ? 'intl' : 'ar';
}

// Argentina: suscripción mensual en ARS. Resto del mundo: pase de 30 días en USD, pago único.
export const REGION_PROVIDER: Record<Region, Exclude<Provider, 'lemonsqueezy'>> = {
  ar: 'mercadopago',
  intl: 'mercadopago_pass',
};

export function regionCurrency(region: Region): Currency {
  return PROVIDER_CURRENCY[REGION_PROVIDER[region]];
}

export function passDays(prices: Prices | null): number {
  return prices?.passDays ?? 30;
}

export function renewWindowDays(prices: Prices | null): number {
  return prices?.renewWindowDays ?? 5;
}

// Desde cuándo se puede volver a comprar un pase que vence en `periodEnd`.
export function renewFrom(periodEnd: string | null, prices: Prices | null): Date | null {
  if (!periodEnd) return null;
  return new Date(new Date(periodEnd).getTime() - renewWindowDays(prices) * 24 * 60 * 60 * 1000);
}

export const REGION_LABEL: Record<Region, { name: string; detail: string }> = {
  ar: { name: 'Pesos (ARS)', detail: 'suscripción mensual' },
  intl: { name: 'Dólares (USD)', detail: 'pago único por 30 días' },
};

// Lo que va al lado del monto: "ARS / mes" o "USD / 30 días".
export function pricePer(region: Region, prices: Prices | null): string {
  return region === 'ar' ? 'ARS / mes' : `USD / ${passDays(prices)} días`;
}

export const PROVIDER_LABEL: Record<Provider, string> = {
  mercadopago: 'MercadoPago',
  mercadopago_pass: 'MercadoPago',
  lemonsqueezy: 'Lemon Squeezy',
};
