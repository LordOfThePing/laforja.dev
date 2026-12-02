import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import { subscriptionEvents, users } from '../db/schema.ts';
import type { Plan } from '../routes/subscription.ts';
import { hasSubscriptionAccess } from './access.ts';
import { type MercadoPago, MercadoPagoError, type Payment } from './mercadopago.ts';
import { cancelSuperseded } from './supersede.ts';

/**
 * Pase internacional: un pago único de Checkout Pro que da 30 días del plan, sin renovación
 * automática. Existe porque desde Argentina no hay procesador viable para suscripciones en USD
 * (Stripe no acepta cuentas AR y Lemon Squeezy se descartó); las suscripciones en ARS siguen
 * siendo preapprovals (lib/preapproval.ts).
 */
export const PASS_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export const PASS_TITLES: Record<Plan, string> = {
  basic: 'La Forja — Plan Oficial (30 días)',
  pro: 'La Forja — Plan Maestro (30 días)',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// El external_reference de las preapprovals es el userId pelado; el prefijo distingue los pases
// cuando MP manda notificaciones `payment` de las cuotas de una suscripción.
export function passReference(userId: string, plan: Plan): string {
  return `pass:${plan}:${userId}`;
}

export function parsePassReference(ref: string | null | undefined): { userId: string; plan: Plan } | null {
  const match = /^pass:(basic|pro):(.+)$/.exec(ref ?? '');
  if (!match || !UUID_RE.test(match[2]!)) return null;
  return { plan: match[1] as Plan, userId: match[2]! };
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
 * Crea el checkout cobrando en USD. Las cuentas de MP de Argentina en general solo aceptan ARS en
 * Checkout Pro: si MP rechaza la moneda (400), se cobra el equivalente en ARS al dólar oficial y la
 * tarjeta del exterior lo convierte.
 */
export async function createPassCheckout(
  { mp, usdRate }: PassCheckoutDeps,
  input: { plan: Plan; usdCents: number; userId: string; email: string; backUrl: string },
): Promise<{ initPoint: string; preferenceId: string; currency: 'USD' | 'ARS'; amount: number }> {
  const base = {
    title: PASS_TITLES[input.plan],
    payerEmail: input.email,
    externalReference: passReference(input.userId, input.plan),
    backUrl: input.backUrl,
  };
  if (!usdRejected) {
    const amount = input.usdCents / 100;
    try {
      const pref = await mp.createPreference({ ...base, amount, currency: 'USD' });
      return { initPoint: pref.init_point, preferenceId: pref.id, currency: 'USD', amount };
    } catch (err) {
      if (!(err instanceof MercadoPagoError && err.status === 400)) throw err;
      console.warn('pase: MP rechazó la preferencia en USD, se cobra en ARS', err.body);
      usdRejected = true;
    }
  }
  const amount = Math.ceil((input.usdCents / 100) * (await usdRate()));
  const pref = await mp.createPreference({ ...base, amount, currency: 'ARS' });
  return { initPoint: pref.init_point, preferenceId: pref.id, currency: 'ARS', amount };
}

export type PassResult = 'not_a_pass' | 'applied' | 'duplicate' | 'ignored';

const REVERSED = new Set(['refunded', 'charged_back']);

/**
 * Aplica un pago de pase (lo llaman el webhook `payment` y la vuelta del checkout, en cualquier
 * orden). Idempotente por pago + estado: el evento se registra en la misma transacción que el
 * update, así el pago no se suma dos veces aunque MP mande varias notificaciones.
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

  // Un suscriptor de MP en ARS que paga un pase Maestro estando en Oficial: se baja la preapproval
  // antes de escribir (si MP falla, el webhook responde 502 y se reintenta). Cualquier otro pase
  // sobre una suscripción recurrente vigente se registra y no pisa nada.
  const recurring =
    user.paymentProvider !== 'mercadopago_pass' &&
    user.paymentProvider !== 'lemonsqueezy' &&
    (user.subscriptionStatus === 'active' || user.subscriptionStatus === 'paused') &&
    user.subscriptionId !== null &&
    (user.subscriptionStatus === 'paused' || hasSubscriptionAccess(user));
  if (recurring) {
    if (!(user.subscriptionPlan === 'basic' && ref.plan === 'pro')) {
      console.warn(`pase ${paymentId}: el usuario ${user.id} ya tiene una suscripción recurrente, no se aplica`);
      return record(db, ref.userId, paymentId, payment, async () => 'ignored');
    }
    await cancelSuperseded({ provider: 'mercadopago', id: user.subscriptionId! }, { mp });
  }

  return record(db, ref.userId, paymentId, payment, async (tx) => {
    const [current] = await tx.select().from(users).where(eq(users.id, ref.userId));
    if (!current) return 'ignored';
    const now = new Date();
    const activePass = current.paymentProvider === 'mercadopago_pass' && hasSubscriptionAccess(current, now);
    if (activePass && current.subscriptionPlan === 'pro' && ref.plan === 'basic') return 'ignored';
    // Renovar antes de que venza suma los días; pasar de Oficial a Maestro arranca de cero.
    const extend = activePass && current.subscriptionPlan === ref.plan && current.currentPeriodEnd;
    const start = extend ? current.currentPeriodEnd!.getTime() : now.getTime();
    await tx
      .update(users)
      .set({
        subscriptionStatus: 'active',
        subscriptionPlan: ref.plan,
        paymentProvider: 'mercadopago_pass',
        subscriptionId: paymentId,
        currentPeriodEnd: new Date(start + PASS_DAYS * DAY_MS),
      })
      .where(eq(users.id, ref.userId));
    return 'applied';
  });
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
