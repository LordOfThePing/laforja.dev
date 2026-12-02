import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { type AuthConfig, type AuthEnv, requireAuth } from '../auth.ts';
import { users } from '../db/schema.ts';
import { hasSubscriptionAccess } from '../lib/access.ts';
import { type MercadoPago, MercadoPagoError, type Payment } from '../lib/mercadopago.ts';
import { type UsdRate, applyPassPayment, createPassCheckout, parsePassReference, passEligibility } from '../lib/pass.ts';
import { type Currency, isOffer, loadPrices, priceOf } from '../lib/prices.ts';

// Plan Oficial (basic): 3 desbloqueos/mes. Plan Maestro (pro): acceso ilimitado.
// Los montos viven en la tabla plan_prices (editable desde el panel admin, ver lib/prices.ts).
export type Plan = 'basic' | 'pro';
// mercadopago: suscripción mensual en ARS (preapproval). mercadopago_pass: pago único de 1 año en
// ARS o USD (lib/pass.ts); los pases de 1 mes que ya se vendieron siguen hasta vencer.
export type PaymentProvider = 'mercadopago' | 'mercadopago_pass';

export const PLAN_REASONS: Record<Plan, string> = {
  basic: 'La Forja — Suscripción Oficial',
  pro: 'La Forja — Suscripción Maestro',
};

// Montos ARS que estaban hardcodeados antes de plan_prices: las preapprovals de esa época se
// siguen reconociendo por monto si el reason no matchea.
const LEGACY_ARS_AMOUNTS: Record<number, Plan> = { 6999: 'basic', 19999: 'pro' };

// El plan sale del reason (fijo por plan) y no del monto: así cambiar el precio desde el panel no
// rompe el reconocimiento de las preapprovals viejas ni de las nuevas.
export function planFromPreapproval(pre: {
  reason?: string | null;
  auto_recurring?: { transaction_amount?: number | null } | null;
}): Plan | null {
  for (const plan of ['basic', 'pro'] as const) if (pre.reason === PLAN_REASONS[plan]) return plan;
  const amount = pre.auto_recurring?.transaction_amount;
  return amount != null ? (LEGACY_ARS_AMOUNTS[amount] ?? null) : null;
}

function parsePlan(raw: unknown): Plan | null {
  return raw === 'basic' || raw === 'pro' ? raw : null;
}

type Options = {
  auth: AuthConfig;
  // URLs absolutas donde MP devuelve al usuario al terminar de pagar (vienen resueltas desde app.ts).
  backUrl: string;
  passBackUrl: string;
  mp: MercadoPago;
  usdRate: UsdRate;
};

export function subscriptionRoutes({ auth, backUrl, passBackUrl, mp, usdRate }: Options) {
  const { db } = auth;
  const app = new Hono<AuthEnv>();
  app.use(requireAuth(auth));

  // 1 mes en ARS → suscripción mensual (preapproval). 1 año en ARS o USD → pago único.
  app.post('/create', async (c) => {
    const user = c.get('user');
    const body = (await c.req.json().catch(() => null)) as { plan?: unknown; period?: unknown; currency?: unknown } | null;
    const plan = parsePlan(body?.plan);
    if (!plan) return c.json({ error: 'invalid_plan' }, 400);
    const period = body?.period ?? 'month';
    const currency = body?.currency ?? 'ARS';
    if (!isOffer(period, currency)) return c.json({ error: 'invalid_offer' }, 400);
    const prices = await loadPrices(db);

    if (period === 'month') {
      // Oficial → Maestro sí: se paga el Maestro y, cuando se activa, se baja el Oficial
      // (lib/supersede.ts). Con cualquier otro plan vigente, se suscribe cuando venza.
      const subscribed = user.subscriptionStatus === 'active' && hasSubscriptionAccess(user);
      const upgrade = subscribed && user.subscriptionPlan === 'basic' && plan === 'pro';
      if (subscribed && !upgrade) return c.json({ error: 'already_subscribed' }, 409);
      const preapproval = await mp.createPreapproval({
        reason: PLAN_REASONS[plan],
        // MP recibe el monto en unidades, no en centavos.
        amount: priceOf(prices, plan, 'month', 'ARS') / 100,
        payerEmail: user.email,
        externalReference: user.id,
        backUrl,
      });
      return c.json({ initPoint: preapproval.init_point, preapprovalId: preapproval.id, plan, period });
    }

    // Solo sin plan vigente, para subir de Oficial a Maestro, o en los últimos días antes de que
    // venza (lib/pass.ts). Nada de pagar por adelantado.
    const eligibility = passEligibility(user, plan);
    if (!eligibility.ok) {
      return eligibility.reason === 'renewal_too_early'
        ? c.json({ error: 'renewal_too_early', renewFrom: eligibility.renewFrom.toISOString() }, 409)
        : c.json({ error: 'already_subscribed' }, 409);
    }

    const checkout = await createPassCheckout(
      { mp, usdRate },
      {
        plan,
        period,
        currency: currency as Currency,
        cents: priceOf(prices, plan, period, currency as Currency),
        userId: user.id,
        email: user.email,
        backUrl: passBackUrl,
      },
    );
    return c.json({
      initPoint: checkout.initPoint,
      preferenceId: checkout.preferenceId,
      plan,
      period,
      charge: { currency: checkout.currency, amount: checkout.amount },
    });
  });

  // La vuelta del checkout trae payment_id: se consulta el pago a MP y se aplica igual que el
  // webhook, así el pase queda activo aunque la notificación tarde o no llegue.
  app.post('/pass/confirm', async (c) => {
    const user = c.get('user');
    const body = (await c.req.json().catch(() => null)) as { paymentId?: unknown } | null;
    const raw = body?.paymentId;
    const paymentId = typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '';
    if (!/^\d{1,20}$/.test(paymentId)) return c.json({ error: 'invalid_payment' }, 400);
    let payment: Payment;
    try {
      payment = await mp.getPayment(paymentId);
    } catch (err) {
      if (err instanceof MercadoPagoError && err.status === 404) return c.json({ error: 'invalid_payment' }, 404);
      throw err;
    }
    // Sin esto cualquiera podría activarse con el payment_id de otro.
    if (parsePassReference(payment.external_reference)?.userId !== user.id) {
      return c.json({ error: 'invalid_payment' }, 404);
    }
    const result = await applyPassPayment(db, mp, payment);
    return c.json({ status: payment.status, result });
  });

  app.post('/cancel', async (c) => {
    const user = c.get('user');
    const active = user.subscriptionStatus === 'active' || user.subscriptionStatus === 'paused';
    if (!active) return c.json({ error: 'no_active_subscription' }, 409);

    // Un pase no se renueva: no hay nada que cancelar, vence solo.
    if (user.paymentProvider === 'mercadopago_pass') return c.json({ error: 'one_time_payment' }, 409);
    // Las suscripciones de Lemon Squeezy que quedaron son de test mode: se bajan solo acá.
    if (user.paymentProvider !== 'lemonsqueezy') {
      if (!user.subscriptionId) return c.json({ error: 'no_active_subscription' }, 409);
      await mp.cancelPreapproval(user.subscriptionId);
    }

    // El webhook del provider confirma lo mismo después; marcarlo ya evita que el dashboard muestre
    // "activa" hasta que llegue. current_period_end se conserva: el período pago se respeta.
    const [updated] = await db
      .update(users)
      .set({ subscriptionStatus: 'cancelled' })
      .where(eq(users.id, user.id))
      .returning({
        status: users.subscriptionStatus,
        plan: users.subscriptionPlan,
        currentPeriodEnd: users.currentPeriodEnd,
      });

    return c.json({ subscription: updated });
  });

  return app;
}
