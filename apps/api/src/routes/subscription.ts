import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { type AuthConfig, type AuthEnv, requireAuth } from '../auth.ts';
import { users } from '../db/schema.ts';
import { hasSubscriptionAccess } from '../lib/access.ts';
import { type MercadoPago, MercadoPagoError, type Payment } from '../lib/mercadopago.ts';
import { type UsdRate, applyPassPayment, createPassCheckout, parsePassReference, passEligibility } from '../lib/pass.ts';
import { PROVIDER_CURRENCY, loadPrices } from '../lib/prices.ts';

// Plan Oficial (basic): 3 desbloqueos/mes. Plan Maestro (pro): acceso ilimitado.
// Los montos viven en la tabla plan_prices (editable desde el panel admin, ver lib/prices.ts).
export type Plan = 'basic' | 'pro';
// mercadopago: suscripción mensual en ARS (preapproval). mercadopago_pass: pase de 30 días en USD con
// pago único (lib/pass.ts), para quien paga desde fuera de Argentina.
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

function parseProvider(raw: unknown): PaymentProvider | null {
  if (raw === undefined || raw === null) return 'mercadopago';
  return raw === 'mercadopago' || raw === 'mercadopago_pass' ? raw : null;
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

  app.post('/create', async (c) => {
    const user = c.get('user');
    const body = (await c.req.json().catch(() => null)) as { plan?: unknown; provider?: unknown } | null;
    const plan = parsePlan(body?.plan);
    const provider = parseProvider(body?.provider);
    if (!plan) return c.json({ error: 'invalid_plan' }, 400);
    if (!provider) return c.json({ error: 'invalid_provider' }, 400);

    const prices = await loadPrices(db);

    if (provider === 'mercadopago_pass') {
      // Pase: solo sin plan vigente, para subir de Oficial a Maestro, o en los últimos días antes de
      // que venza (lib/pass.ts). Nada de pagar meses por adelantado.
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
          usdCents: prices[plan][PROVIDER_CURRENCY.mercadopago_pass],
          userId: user.id,
          email: user.email,
          backUrl: passBackUrl,
        },
      );
      return c.json({
        initPoint: checkout.initPoint,
        preferenceId: checkout.preferenceId,
        plan,
        provider,
        charge: { currency: checkout.currency, amount: checkout.amount },
      });
    }

    // Oficial → Maestro sí: se paga el Maestro y, cuando se activa, se baja el Oficial
    // (lib/supersede.ts). Cualquier otro cambio con un plan vigente se rechaza.
    const subscribed = user.subscriptionStatus === 'active' && hasSubscriptionAccess(user);
    const upgrade = subscribed && user.subscriptionPlan === 'basic' && plan === 'pro';
    if (subscribed && !upgrade) return c.json({ error: 'already_subscribed' }, 409);

    const preapproval = await mp.createPreapproval({
      reason: PLAN_REASONS[plan],
      // MP recibe el monto en unidades, no en centavos.
      amount: prices[plan][PROVIDER_CURRENCY.mercadopago] / 100,
      payerEmail: user.email,
      externalReference: user.id,
      backUrl,
    });

    return c.json({
      initPoint: preapproval.init_point,
      preapprovalId: preapproval.id,
      plan,
      provider: 'mercadopago',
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
