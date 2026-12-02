import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import { users } from '../db/schema.ts';
import type { MercadoPago } from './mercadopago.ts';

export type SubscriptionRef = { provider: 'mercadopago'; id: string };

type Row = typeof users.$inferSelect;
export type PrevState = Pick<
  Row,
  'subscriptionStatus' | 'subscriptionPlan' | 'paymentProvider' | 'subscriptionId'
>;
type Set = Partial<typeof users.$inferInsert>;

export type Activation = {
  // false = no aplicar el update: la suscripción que llega es la que sobra.
  apply: boolean;
  // Suscripción a cancelar en el provider para que el usuario no pague dos a la vez.
  cancel: SubscriptionRef | null;
};

// Solo las preapprovals se cancelan: un pase (mercadopago_pass) no se renueva, así que no hay
// nada que bajar cuando lo reemplaza una suscripción. payment_provider null = usuario de MP de antes
// de que existiera la columna.
function isPreapproval(provider: PrevState['paymentProvider'] | undefined): boolean {
  return provider !== 'mercadopago_pass' && provider !== 'lemonsqueezy';
}

function currentRef(prev: PrevState): SubscriptionRef | null {
  if (prev.subscriptionStatus !== 'active' && prev.subscriptionStatus !== 'paused') return null;
  if (!isPreapproval(prev.paymentProvider)) return null;
  return prev.subscriptionId ? { provider: 'mercadopago', id: prev.subscriptionId } : null;
}

function incomingRef(set: Set): SubscriptionRef | null {
  if (!isPreapproval(set.paymentProvider)) return null;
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
    })
    .from(users)
    .where(eq(users.id, userId));
  return row;
}

// Idempotente: un reintento del webhook puede pedir de nuevo la misma baja.
export async function cancelSuperseded(ref: SubscriptionRef, { mp }: { mp: MercadoPago }): Promise<void> {
  const pre = await mp.getPreapproval(ref.id);
  if (pre.status !== 'cancelled') await mp.cancelPreapproval(ref.id);
}

/**
 * Resuelve y ejecuta la baja antes de escribir en la base: si el provider falla, el webhook responde
 * 502 sin registrar el evento y el reintento la vuelve a intentar. En dry run solo decide.
 */
export async function settleActivation(
  db: Db,
  providers: { mp: MercadoPago },
  userId: string | null,
  update: { set: Set } | null,
  { dryRun = false }: { dryRun?: boolean } = {},
): Promise<Activation> {
  if (!userId || !update) return { apply: true, cancel: null };
  const activation = resolveActivation(await loadPrevState(db, userId), update.set);
  if (activation.cancel && !dryRun) await cancelSuperseded(activation.cancel, providers);
  return activation;
}
