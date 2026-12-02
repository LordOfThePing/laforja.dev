import { type Currency, type Me, type Plan, type Prices, getPrices } from './api';
import { type Region, formatPrice, pricePer, regionCurrency, resolveRegion } from './pricing';

export type Tier = 'aprendiz' | Plan;

export const PLAN_LABEL: Record<Tier, string> = { aprendiz: 'Aprendiz', basic: 'Oficial', pro: 'Maestro' };

// Lo que cada plan da de verdad (lib/access.ts en la API): cursos y comentarios son solo de Maestro.
export const PLAN_FEATURES: Record<Tier, string[]> = {
  aprendiz: [
    '1 herramienta premium por mes',
    'Todas las herramientas gratis',
    'Temario de los cursos y lecciones de preview',
  ],
  basic: [
    '3 herramientas premium por mes',
    'Todas las herramientas gratis',
    'Sin permanencia: dejás cuando quieras, sin perder lo pagado',
  ],
  pro: [
    'Toda la biblioteca, sin cupo',
    'Todos los cursos, con certificado',
    'Comentarios con otros Maestros en cada herramienta',
    'Herramientas nuevas cada semana, sin costo extra',
  ],
};

export const PLAN_TAGLINE: Record<Tier, string> = {
  aprendiz: 'Para probar y ver si va con vos.',
  basic: 'Para los que están empezando a laburar con esto.',
  pro: 'Para los que ya trabajan con agentes todos los días.',
};

export type PlanPricing = {
  pricing: Prices | null;
  region: Region;
  currency: Currency;
  // "ARS / mes" o "USD / 30 días": va al lado del monto.
  per: string;
  price: (plan: Plan) => string | null;
  subscribeHref: (plan?: Plan) => string;
};

export async function loadPlanPricing(request: Request, url: URL): Promise<PlanPricing> {
  const pricing = await getPrices();
  const region = resolveRegion(request, url);
  const currency = regionCurrency(region);
  return {
    pricing,
    region,
    currency,
    per: pricePer(region, pricing),
    price: (plan) => (pricing ? formatPrice(pricing.prices[plan][currency], currency) : null),
    subscribeHref: (plan) => `/suscripcion?region=${region}${plan ? `&plan=${plan}` : ''}#planes`,
  };
}

export function tierOf(me: Me | null): Tier | null {
  if (!me) return null;
  if (me.user.role === 'admin') return 'pro';
  if (!me.subscription.hasAccess || !me.subscription.plan) return 'aprendiz';
  return me.subscription.plan;
}
