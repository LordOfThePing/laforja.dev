import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import { users } from '../db/schema.ts';
import type { LemonSqueezy } from './lemonsqueezy.ts';
import type { MercadoPago } from './mercadopago.ts';

export type SubscriptionRef = { provider: 'mercadopago' | 'lemonsqueezy'; id: string };

type Row = typeof users.$inferSelect;
export type PrevState = Pick<
  Row,
  'subscriptionStatus' | 'subscriptionPlan' | 'paymentProvider' | 'subscriptionId' | 'lsSubscriptionId'
>;
type Set = Partial<typeof users.$inferInsert>;

export type Activation = {
  // false = no aplicar el update: la suscripción que llega es la que sobra.
  apply: boolean;
  // Suscripción a cancelar en el provider para que el usuario no pague dos a la vez.
  cancel: SubscriptionRef | null;
};

function currentRef(prev: PrevState): SubscriptionRef | null {
  if (prev.subscriptionStatus !== 'active' && prev.subscriptionStatus !== 'paused') return null;
  if (prev.paymentProvider === 'lemonsqueezy') {
    return prev.lsSubscriptionId ? { provider: 'lemonsqueezy', id: prev.lsSubscriptionId } : null;
  }
  return prev.subscriptionId ? { provider: 'mercadopago', id: prev.subscriptionId } : null;
}

function incomingRef(set: Set): SubscriptionRef | null {
  if (set.paymentProvider === 'lemonsqueezy') {
    return set.lsSubscriptionId ? { provider: 'lemonsqueezy', id: set.lsSubscriptionId } : null;
  }
  return set.subscriptionId ? { provider: 'mercadopago', id: set.subscriptionId } : null;
}

/**
 * Decide qué hacer cuando se activa una suscripción y el usuario ya tenía otra vigente con otro id
 * (el caso normal es el upgrade Oficial → Maestro: se paga el Maestro y después se baja el Oficial).
 *
 * Una activación de Oficial sobre un Maestro vigente no pisa nada: es un webhook atrasado de la
 * suscripción vieja, o un checkout de Oficial que quedó abierto y se pagó tarde. En los dos casos
 * la que sobra es la que llega.
 */
export function resolveActivation(prev: PrevState | undefined, set: Set): Activation {
  const keep = { apply: true, cancel: null };
  if (!prev || set.subscriptionStatus !== 'active') return keep;
  const before = currentRef(prev);
  const after = incomingRef(set);
  if (!before || !after) return keep;
  if (before.provider === after.provider && before.id === after.id) return keep;
  if (prev.subscriptionPlan === 'pro' && set.subscriptionPlan === 'basic') return { apply: false, cancel: after };
  return { apply: true, cancel: before };
}

export async function loadPrevState(db: Db, userId: string): Promise<PrevState | undefined> {
  const [row] = await db
    .select({
      subscriptionStatus: users.subscriptionStatus,
      subscriptionPlan: users.subscriptionPlan,
      paymentProvider: users.paymentProvider,
      subscriptionId: users.subscriptionId,
      lsSubscriptionId: users.lsSubscriptionId,
    })
    .from(users)
    .where(eq(users.id, userId));
  return row;
}

// Idempotente: un reintento del webhook puede pedir de nuevo la misma baja.
export async function cancelSuperseded(
  ref: SubscriptionRef,
  { mp, lemon }: { mp: MercadoPago; lemon?: LemonSqueezy },
): Promise<void> {
  if (ref.provider === 'mercadopago') {
    const pre = await mp.getPreapproval(ref.id);
    if (pre.status !== 'cancelled') await mp.cancelPreapproval(ref.id);
    return;
  }
  if (!lemon) throw new Error(`No se puede cancelar la suscripción ${ref.id} de Lemon Squeezy: provider apagado`);
  const sub = await lemon.getSubscription(ref.id);
  if (sub.status !== 'cancelled' && sub.status !== 'expired') await lemon.cancelSubscription(ref.id);
}

/**
 * Resuelve y ejecuta la baja antes de escribir en la base: si el provider falla, el webhook responde
 * 502 sin registrar el evento y el reintento la vuelve a intentar. En dry run solo decide.
 */
export async function settleActivation(
  db: Db,
  providers: { mp: MercadoPago; lemon?: LemonSqueezy },
  userId: string | null,
  update: { set: Set } | null,
  { dryRun = false }: { dryRun?: boolean } = {},
): Promise<Activation> {
  if (!userId || !update) return { apply: true, cancel: null };
  const activation = resolveActivation(await loadPrevState(db, userId), update.set);
  if (activation.cancel && !dryRun) await cancelSuperseded(activation.cancel, providers);
  return activation;
}
