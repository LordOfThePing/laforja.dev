import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import { subscriptionEvents, users } from '../db/schema.ts';
import type { Plan } from '../routes/subscription.ts';
import type { Currency, Period } from './prices.ts';
import { hasSubscriptionAccess } from './access.ts';
import { type MercadoPago, MercadoPagoError, type Payment } from './mercadopago.ts';
import { cancelSuperseded } from './supersede.ts';

/**
 * Pase: un pago único de Checkout Pro que da 1 mes o 1 año del plan, sin renovación automática.
 * Es la única forma de comprar un plan: no se ofrecen suscripciones (las preapprovals que ya
 * existen siguen, ver lib/preapproval.ts).
 */
export const PERIOD_DAYS: Record<Period, number> = { month: 30, year: 365 };
const DAY_MS = 24 * 60 * 60 * 1000;

const PLAN_NAMES: Record<Plan, string> = { basic: 'Oficial', pro: 'Maestro' };
const PERIOD_NAMES: Record<Period, string> = { month: '1 mes', year: '1 año' };

export function passTitle(plan: Plan, period: Period): string {
  return `La Forja — Plan ${PLAN_NAMES[plan]} (${PERIOD_NAMES[period]})`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// El external_reference de las preapprovals es el userId pelado; el prefijo distingue los pases
// cuando MP manda notificaciones `payment` de las cuotas de una suscripción.
export function passReference(userId: string, plan: Plan, period: Period): string {
  return `pass:${plan}:${period}:${userId}`;
}

// Los primeros pases (`pass:<plan>:<userId>`, antes de que existiera el anual) son de 1 mes.
export function parsePassReference(
  ref: string | null | undefined,
): { userId: string; plan: Plan; period: Period } | null {
  const match = /^pass:(basic|pro):(?:(month|year):)?(.+)$/.exec(ref ?? '');
  if (!match || !UUID_RE.test(match[3]!)) return null;
  return { plan: match[1] as Plan, period: (match[2] as Period | undefined) ?? 'month', userId: match[3]! };
}

// Pesos por dólar. Inyectable para los tests.
export type UsdRate = () => Promise<number>;

const RATE_TTL_MS = 60 * 60 * 1000;

// Dólar oficial (venta): es el que usan los bancos del exterior para liquidar un cobro en ARS, así
// que el que paga ve en su resumen aproximadamente el monto en USD que le mostramos.
export function createDolarApiRate(url = 'https://dolarapi.com/v1/dolares/oficial'): UsdRate {
  let cached: { value: number; at: number } | null = null;
  return async () => {
    if (cached && Date.now() - cached.at < RATE_TTL_MS) return cached.value;
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new MercadoPagoError(502, `cotización: ${res.status}`);
    const venta = ((await res.json()) as { venta?: unknown }).venta;
    if (typeof venta !== 'number' || !(venta > 0)) throw new MercadoPagoError(502, 'cotización inválida');
    cached = { value: venta, at: Date.now() };
    return venta;
  };
}

export type PassCheckoutDeps = { mp: MercadoPago; usdRate: UsdRate };

// Mientras el proceso viva, no se reintenta USD después de que MP lo rechazó una vez.
let usdRejected = false;

export function resetPassCurrencyCache() {
  usdRejected = false;
}

/**
 * Crea el checkout en la moneda elegida. En USD: las cuentas de MP de Argentina en general solo
 * aceptan ARS en Checkout Pro; si MP rechaza la moneda (400), se cobra el equivalente en ARS al dólar
 * oficial y la tarjeta del exterior lo convierte.
 */
export async function createPassCheckout(
  { mp, usdRate }: PassCheckoutDeps,
  input: { plan: Plan; period: Period; currency: Currency; cents: number; userId: string; email: string; backUrl: string },
): Promise<{ initPoint: string; preferenceId: string; currency: Currency; amount: number }> {
  const base = {
    title: passTitle(input.plan, input.period),
    payerEmail: input.email,
    externalReference: passReference(input.userId, input.plan, input.period),
    backUrl: input.backUrl,
  };
  if (input.currency === 'ARS') {
    const amount = input.cents / 100;
    const pref = await mp.createPreference({ ...base, amount, currency: 'ARS' });
    return { initPoint: pref.init_point, preferenceId: pref.id, currency: 'ARS', amount };
  }
  if (!usdRejected) {
    const amount = input.cents / 100;
    try {
      const pref = await mp.createPreference({ ...base, amount, currency: 'USD' });
      return { initPoint: pref.init_point, preferenceId: pref.id, currency: 'USD', amount };
    } catch (err) {
      if (!(err instanceof MercadoPagoError && err.status === 400)) throw err;
      console.warn('pase: MP rechazó la preferencia en USD, se cobra en ARS', err.body);
      usdRejected = true;
    }
  }
  const amount = Math.ceil((input.cents / 100) * (await usdRate()));
  const pref = await mp.createPreference({ ...base, amount, currency: 'ARS' });
  return { initPoint: pref.init_point, preferenceId: pref.id, currency: 'ARS', amount };
}

export type PassResult = 'not_a_pass' | 'applied' | 'duplicate' | 'ignored' | 'refunded';

/**
 * Un pase se puede volver a comprar recién en los últimos RENEW_WINDOW_DAYS días: así nadie paga
 * por adelantado (como mucho queda cubierto un período + RENEW_WINDOW_DAYS hacia adelante).
 * Si vence sin otro pago, el usuario vuelve a Aprendiz solo (hasSubscriptionAccess da false).
 */
export const RENEW_WINDOW_DAYS = 5;

type PassUser = Pick<
  typeof users.$inferSelect,
  'subscriptionStatus' | 'subscriptionPlan' | 'paymentProvider' | 'subscriptionId' | 'currentPeriodEnd'
>;

export type PassEligibility =
  | { ok: true; start: 'now' | 'period_end'; cancelPreapproval: string | null }
  | { ok: false; reason: 'renewal_too_early'; renewFrom: Date }
  | { ok: false; reason: 'already_subscribed' };

function isRecurring(user: PassUser, now: Date): boolean {
  return (
    user.paymentProvider !== 'mercadopago_pass' &&
    user.paymentProvider !== 'lemonsqueezy' &&
    user.subscriptionId !== null &&
    (user.subscriptionStatus === 'paused' || (user.subscriptionStatus === 'active' && hasSubscriptionAccess(user, now)))
  );
}

export function renewFrom(periodEnd: Date): Date {
  return new Date(periodEnd.getTime() - RENEW_WINDOW_DAYS * DAY_MS);
}

/**
 * Las mismas reglas deciden si se puede abrir el checkout (/create) y si un pago que llega se aplica
 * (applyPassPayment): un checkout viejo o abierto dos veces no puede estirar el acceso.
 */
export function passEligibility(user: PassUser, plan: Plan, now: Date = new Date()): PassEligibility {
  const upgrade = user.subscriptionPlan === 'basic' && plan === 'pro';
  if (isRecurring(user, now)) {
    // Oficial mensual → pase Maestro: se baja la preapproval para no cobrar los dos.
    return upgrade
      ? { ok: true, start: 'now', cancelPreapproval: user.subscriptionId }
      : { ok: false, reason: 'already_subscribed' };
  }
  if (!hasSubscriptionAccess(user, now) || !user.currentPeriodEnd) {
    return { ok: true, start: 'now', cancelPreapproval: null };
  }
  if (upgrade) return { ok: true, start: 'now', cancelPreapproval: null };
  if (user.subscriptionPlan !== plan) return { ok: false, reason: 'already_subscribed' };
  const from = renewFrom(user.currentPeriodEnd);
  if (now < from) return { ok: false, reason: 'renewal_too_early', renewFrom: from };
  return { ok: true, start: 'period_end', cancelPreapproval: null };
}

const REVERSED = new Set(['refunded', 'charged_back']);

class Rejected extends Error {}

/**
 * Aplica un pago de pase (lo llaman el webhook `payment` y la vuelta del checkout, en cualquier
 * orden). Idempotente por pago + estado: el evento se registra en la misma transacción que el
 * update, así el pago no se suma dos veces aunque MP mande varias notificaciones.
 *
 * Un pago aprobado que las reglas no permiten (dos checkouts pagados, uno viejo pagado tarde) se
 * reembolsa entero: nunca queda plata cobrada sin acceso a cambio, ni acceso de más.
 */
export async function applyPassPayment(db: Db, mp: MercadoPago, payment: Payment): Promise<PassResult> {
  const ref = parsePassReference(payment.external_reference);
  if (!ref) return 'not_a_pass';
  const paymentId = String(payment.id);

  if (REVERSED.has(payment.status)) {
    return record(db, ref.userId, paymentId, payment, async (tx) => {
      // Solo si es el pase vigente: un reembolso de un pase viejo no corta uno más nuevo.
      await tx
        .update(users)
        .set({ subscriptionStatus: 'cancelled', currentPeriodEnd: new Date() })
        .where(
          and(eq(users.id, ref.userId), eq(users.paymentProvider, 'mercadopago_pass'), eq(users.subscriptionId, paymentId)),
        );
      return 'applied';
    });
  }
  if (payment.status !== 'approved') return 'ignored';

  const [user] = await db.select().from(users).where(eq(users.id, ref.userId));
  if (!user) return 'ignored';

  // La baja de la preapproval va antes de escribir: si MP falla, el webhook responde 502 y se reintenta.
  const pre = passEligibility(user, ref.plan);
  const dropped = pre.ok && pre.cancelPreapproval ? pre.cancelPreapproval : null;
  if (dropped) await cancelSuperseded({ provider: 'mercadopago', id: dropped }, { mp });

  try {
    return await record(db, ref.userId, paymentId, payment, async (tx) => {
      // FOR UPDATE: dos pagos procesados a la vez no pueden pasar los dos el control de la ventana.
      const [current] = await tx.select().from(users).where(eq(users.id, ref.userId)).for('update');
      if (!current) return 'ignored';
      const now = new Date();
      // La preapproval que se acaba de bajar ya no cuenta como suscripción vigente.
      const state = dropped && current.subscriptionId === dropped ? { ...current, subscriptionStatus: 'cancelled' as const } : current;
      const decision = passEligibility(state, ref.plan, now);
      if (!decision.ok) throw new Rejected(decision.reason);
      const start = decision.start === 'period_end' && current.currentPeriodEnd ? current.currentPeriodEnd : now;
      await tx
        .update(users)
        .set({
          subscriptionStatus: 'active',
          subscriptionPlan: ref.plan,
          paymentProvider: 'mercadopago_pass',
          subscriptionId: paymentId,
          currentPeriodEnd: new Date(start.getTime() + PERIOD_DAYS[ref.period] * DAY_MS),
        })
        .where(eq(users.id, ref.userId));
      return 'applied';
    });
  } catch (err) {
    if (!(err instanceof Rejected)) throw err;
    // El evento se registra recién después del reembolso: si MP falla, el reintento lo vuelve a pedir.
    console.warn(`pase ${paymentId}: no corresponde (${err.message}), se reembolsa`);
    await mp.refundPayment(paymentId);
    await record(db, ref.userId, paymentId, payment, async () => 'refunded');
    return 'refunded';
  }
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

async function record(
  db: Db,
  userId: string,
  paymentId: string,
  payment: Payment,
  apply: (tx: Tx) => Promise<PassResult>,
): Promise<PassResult> {
  return db.transaction(async (tx) => {
    const [owner] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId));
    const inserted = await tx
      .insert(subscriptionEvents)
      .values({
        providerEventId: `mp:pass:${paymentId}:${payment.status}`,
        eventType: `pass_payment.${payment.status}`,
        userId: owner?.id ?? null,
        payload: payment,
      })
      .onConflictDoNothing()
      .returning({ id: subscriptionEvents.id });
    if (inserted.length === 0) return 'duplicate';
    return apply(tx);
  });
}
