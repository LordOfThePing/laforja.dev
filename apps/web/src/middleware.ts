import { defineMiddleware } from 'astro:middleware';
import { trackPageview } from './lib/analytics';
import { CURRENCY_COOKIE, PERIOD_COOKIE, parseCurrency, parsePeriod } from './lib/pricing';

// El grueso de la CSP lo arma Astro con los hashes de cada página (experimental.csp en
// astro.config.mjs); acá solo se le suma frame-ancestors, que Astro no deja configurar.
const FRAME_ANCESTORS = "frame-ancestors 'none'";

const SECURITY_HEADERS: Record<string, string> = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  // no-referrer rompe el embed de YouTube (error 153): necesita al menos el origin.
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=(), payment=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};

export const onRequest = defineMiddleware(async (context, next) => {
  // Lo que se elige en los toggles de 1 mes / 1 año y pesos / dólares queda recordado en todo el sitio.
  const remember = { path: '/', maxAge: 60 * 60 * 24 * 365, sameSite: 'lax' as const, httpOnly: true, secure: context.url.protocol === 'https:' };
  const period = context.url.searchParams.get('periodo');
  if (parsePeriod(period)) context.cookies.set(PERIOD_COOKIE, period!, remember);
  const currency = context.url.searchParams.get('moneda');
  if (parseCurrency(currency)) context.cookies.set(CURRENCY_COOKIE, currency!, remember);
  const original = await next();
  trackPageview(context, original);
  // Auth.js devuelve Response.redirect(...) con headers immutable; sin esto el .set() de abajo tira
  // "TypeError: immutable" y el callback de Google termina en 500 en vez de redirigir.
  const response = new Response(original.body, {
    status: original.status,
    statusText: original.statusText,
    headers: new Headers(original.headers),
  });
  const csp = response.headers.get('Content-Security-Policy');
  response.headers.set(
    'Content-Security-Policy',
    csp ? `${csp.trim().replace(/;$/, '')}; ${FRAME_ANCESTORS}` : FRAME_ANCESTORS,
  );
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!response.headers.has(name)) response.headers.set(name, value);
  }
  return response;
});
