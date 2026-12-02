import { beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import type { createApp } from './app.ts';
import type { Db } from './db/client.ts';
import { users } from './db/schema.ts';
import { buildManifest, signManifest } from './lib/mp-signature.ts';
import type { Payment, PaymentStatus } from './lib/mercadopago.ts';
import { PERIOD_DAYS, RENEW_WINDOW_DAYS, parsePassReference, passReference, resetPassCurrencyCache } from './lib/pass.ts';
import { reconcileSubscriptions } from './reconcile.ts';
import type { FakeMercadoPago } from './test/fake-mp.ts';
import { TEST_MP_WEBHOOK_SECRET, TEST_USD_RATE, createTestApp, makeToken } from './test/setup.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const PASS_DAYS = PERIOD_DAYS.year;
// El mes en pesos es una suscripción (subscription.test.ts): los pases que se venden son de 1 año.
const YEAR = { period: 'year', currency: 'ARS' } as const;

let app: ReturnType<typeof createApp>;
let db: Db;
let mp: FakeMercadoPago;

beforeAll(async () => {
  ({ app, db, mp } = await createTestApp());
});

beforeEach(() => {
  mp.rejectUsd = false;
  mp.failNext = false;
  resetPassCurrencyCache();
});

let seq = 0;
async function newUser() {
  seq += 1;
  const token = await makeToken({ sub: `google-pase${seq}`, email: `pase${seq}@example.com` });
  const res = await app.request('/api/me', { headers: { Authorization: `Bearer ${token}` } });
  const me = (await res.json()) as { user: { id: string } };
  return { token, id: me.user.id };
}

function post(path: string, token?: string, body?: unknown) {
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  return app.request(path, { method: 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function getUser(id: string) {
  const [user] = await db.select().from(users).where(eq(users.id, id));
  if (!user) throw new Error('usuario inexistente');
  return user;
}

let paymentSeq = 5_000_000;
function pay(
  userId: string,
  plan: 'basic' | 'pro',
  status: PaymentStatus = 'approved',
  period: 'month' | 'year' = 'year',
): Payment {
  paymentSeq += 1;
  const payment: Payment = {
    id: paymentSeq,
    status,
    external_reference: passReference(userId, plan, period),
    transaction_amount: plan === 'pro' ? 19999 : 6999,
    currency_id: 'ARS',
  };
  mp.payments.set(String(paymentSeq), payment);
  return payment;
}

let notificationSeq = 90_000;
function webhook(dataId: string) {
  notificationSeq += 1;
  const requestId = `req-pase-${notificationSeq}`;
  const ts = String(Date.now());
  const signature = signManifest(TEST_MP_WEBHOOK_SECRET, buildManifest(dataId, requestId, ts));
  return app.request(`/webhooks/mercadopago?data.id=${dataId}&type=payment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-signature': `ts=${ts},v1=${signature}`, 'x-request-id': requestId },
    body: JSON.stringify({ id: notificationSeq, type: 'payment', action: 'payment.updated', data: { id: dataId } }),
  });
}

function daysFromNow(date: Date | null) {
  return date ? Math.round((date.getTime() - Date.now()) / DAY_MS) : null;
}

describe('passReference', () => {
  test('ida y vuelta, y rechaza las referencias de preapprovals', () => {
    const id = '0b6f9a2e-3c1d-4e5f-8a9b-0c1d2e3f4a5b';
    expect(parsePassReference(passReference(id, 'pro', 'year'))).toEqual({ userId: id, plan: 'pro', period: 'year' });
    // Los primeros pases no tenían período: eran de 1 mes.
    expect(parsePassReference(`pass:basic:${id}`)).toEqual({ userId: id, plan: 'basic', period: 'month' });
    expect(parsePassReference(id)).toBeNull();
    expect(parsePassReference(`pass:pro:week:${id}`)).toBeNull();
    expect(parsePassReference('pass:gold:' + id)).toBeNull();
    expect(parsePassReference('pass:pro:no-uuid')).toBeNull();
  });
});

describe('POST /api/subscription/create', () => {
  test('1 año en pesos: preferencia de Checkout Pro con el precio anual', async () => {
    const { token, id } = await newUser();
    const res = await post('/api/subscription/create', token, { plan: 'pro', ...YEAR });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      plan: 'pro',
      period: 'year',
      charge: { currency: 'ARS', amount: 199990 },
      initPoint: expect.stringContaining('https://mp.test/checkout/'),
    });
    expect(mp.preferences.at(-1)).toMatchObject({
      title: 'La Forja — Plan Maestro (1 año)',
      currency: 'ARS',
      amount: 199990,
      externalReference: passReference(id, 'pro', 'year'),
      backUrl: 'http://localhost:3000/dashboard/gracias?pase=1',
    });
  });

  test('1 año en pesos: 10 meses (2 gratis)', async () => {
    const { token } = await newUser();
    const res = await post('/api/subscription/create', token, { plan: 'basic', period: 'year', currency: 'ARS' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ period: 'year', charge: { currency: 'ARS', amount: 69990 } });
    expect(mp.preferences.at(-1)).toMatchObject({ title: 'La Forja — Plan Oficial (1 año)' });
  });

  test('1 año en dólares', async () => {
    const { token, id } = await newUser();
    const res = await post('/api/subscription/create', token, { plan: 'pro', period: 'year', currency: 'USD' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ charge: { currency: 'USD', amount: 200 } });
    expect(mp.preferences.at(-1)).toMatchObject({ currency: 'USD', externalReference: passReference(id, 'pro', 'year') });
  });

  test('si MP rechaza USD, cobra el equivalente en ARS al dólar oficial y no reintenta USD', async () => {
    mp.rejectUsd = true;
    const { token } = await newUser();
    const res = await post('/api/subscription/create', token, { plan: 'basic', period: 'year', currency: 'USD' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ charge: { currency: 'ARS', amount: 70 * TEST_USD_RATE } });

    const before = mp.preferences.length;
    await post('/api/subscription/create', token, { plan: 'basic', period: 'year', currency: 'USD' });
    expect(mp.preferences.length).toBe(before + 1);
    expect(mp.preferences.at(-1)).toMatchObject({ currency: 'ARS' });
  });

  test.each([
    [{ plan: 'pro', period: 'month', currency: 'USD' }],
    [{ plan: 'pro', period: 'week', currency: 'ARS' }],
    [{ plan: 'pro', period: 'year', currency: 'EUR' }],
  ])('oferta que no se vende %j: 400 (el mes solo es en pesos)', async (body) => {
    const { token } = await newUser();
    const res = await post('/api/subscription/create', token, body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_offer' });
  });

  test('el año nunca crea una suscripción', async () => {
    const { token } = await newUser();
    const before = mp.preapprovals.size;
    await post('/api/subscription/create', token, { plan: 'basic', ...YEAR });
    expect(mp.preapprovals.size).toBe(before);
  });
});

describe('webhook payment', () => {
  test('pago aprobado: activa el plan por 365 días; notificaciones repetidas no suman días', async () => {
    const { id } = await newUser();
    const payment = pay(id, 'pro');
    const res = await webhook(String(payment.id));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'processed', result: 'applied' });

    const user = await getUser(id);
    expect(user).toMatchObject({
      subscriptionStatus: 'active',
      subscriptionPlan: 'pro',
      paymentProvider: 'mercadopago_pass',
      subscriptionId: String(payment.id),
    });
    expect(daysFromNow(user.currentPeriodEnd)).toBe(PASS_DAYS);

    expect(await (await webhook(String(payment.id))).json()).toEqual({ status: 'duplicate', result: 'duplicate' });
    expect(daysFromNow((await getUser(id)).currentPeriodEnd)).toBe(PASS_DAYS);
  });

  test('pago pendiente o rechazado: no activa nada', async () => {
    const { id } = await newUser();
    await webhook(String(pay(id, 'pro', 'rejected').id));
    expect((await getUser(id)).subscriptionStatus).toBe('none');
  });

  test('pagos de cuotas de una suscripción (external_reference sin prefijo): se ignoran', async () => {
    const { id } = await newUser();
    mp.payments.set('777', { id: 777, status: 'approved', external_reference: id });
    expect(await (await webhook('777')).json()).toEqual({ status: 'processed', result: 'not_a_pass' });
    expect((await getUser(id)).subscriptionStatus).toBe('none');
  });

  test('renovar antes de los últimos 5 días: 409 con la fecha desde la que se puede', async () => {
    const { token, id } = await newUser();
    await webhook(String(pay(id, 'basic').id));

    const res = await post('/api/subscription/create', token, { plan: 'basic', ...YEAR });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; renewFrom: string };
    expect(body.error).toBe('renewal_too_early');
    expect(daysFromNow(new Date(body.renewFrom))).toBe(PASS_DAYS - RENEW_WINDOW_DAYS);
  });

  test('un pago que llega antes de la ventana (checkout abierto dos veces): se reembolsa y no suma días', async () => {
    const { id } = await newUser();
    await webhook(String(pay(id, 'basic').id));
    const extra = pay(id, 'basic');
    expect(await (await webhook(String(extra.id))).json()).toEqual({ status: 'processed', result: 'refunded' });
    expect(mp.refunded).toContain(String(extra.id));
    expect(daysFromNow((await getUser(id)).currentPeriodEnd)).toBe(PASS_DAYS);

    // La notificación del reembolso que manda MP después no corta el pase vigente.
    await webhook(String(extra.id));
    expect((await getUser(id)).subscriptionStatus).toBe('active');
  });

  test('en los últimos días: renovar suma 1 año al vencimiento, y un segundo pago se reembolsa', async () => {
    const { token, id } = await newUser();
    await webhook(String(pay(id, 'basic').id));
    await db
      .update(users)
      .set({ currentPeriodEnd: new Date(Date.now() + 3 * DAY_MS) })
      .where(eq(users.id, id));

    expect((await post('/api/subscription/create', token, { plan: 'basic', ...YEAR })).status).toBe(200);
    await webhook(String(pay(id, 'basic').id));
    expect(daysFromNow((await getUser(id)).currentPeriodEnd)).toBe(3 + PASS_DAYS);

    const second = pay(id, 'basic');
    expect(await (await webhook(String(second.id))).json()).toMatchObject({ result: 'refunded' });
    expect(daysFromNow((await getUser(id)).currentPeriodEnd)).toBe(3 + PASS_DAYS);
  });

  test('vencido sin renovar: vuelve a Aprendiz y puede comprar de nuevo desde hoy', async () => {
    const { token, id } = await newUser();
    await webhook(String(pay(id, 'pro').id));
    await db
      .update(users)
      .set({ currentPeriodEnd: new Date(Date.now() - DAY_MS) })
      .where(eq(users.id, id));

    const me = (await (await app.request('/api/me', { headers: { Authorization: `Bearer ${token}` } })).json()) as {
      subscription: { hasAccess: boolean };
    };
    expect(me.subscription.hasAccess).toBe(false);

    expect((await post('/api/subscription/create', token, { plan: 'pro', ...YEAR })).status).toBe(200);
    await webhook(String(pay(id, 'pro').id));
    expect(daysFromNow((await getUser(id)).currentPeriodEnd)).toBe(PASS_DAYS);
  });

  test('pasar de Oficial a Maestro con el pase vigente: se puede y arranca de cero', async () => {
    const { token, id } = await newUser();
    await webhook(String(pay(id, 'basic').id));
    expect((await post('/api/subscription/create', token, { plan: 'pro', ...YEAR })).status).toBe(200);
    await webhook(String(pay(id, 'pro').id));
    const user = await getUser(id);
    expect(user.subscriptionPlan).toBe('pro');
    expect(daysFromNow(user.currentPeriodEnd)).toBe(PASS_DAYS);
  });

  test('con un pase Maestro vigente: no se puede comprar Oficial, y un pago tardío de Oficial se reembolsa', async () => {
    const { token, id } = await newUser();
    await webhook(String(pay(id, 'pro').id));
    const res = await post('/api/subscription/create', token, { plan: 'basic', ...YEAR });
    expect(res.status).toBe(409);

    const late = pay(id, 'basic');
    await webhook(String(late.id));
    expect(mp.refunded).toContain(String(late.id));
    expect((await getUser(id)).subscriptionPlan).toBe('pro');
  });

  test('pago de 1 año: 365 días, y se renueva recién en sus últimos días', async () => {
    const { token, id } = await newUser();
    await webhook(String(pay(id, 'pro', 'approved', 'year').id));
    expect(daysFromNow((await getUser(id)).currentPeriodEnd)).toBe(PERIOD_DAYS.year);

    const res = await post('/api/subscription/create', token, { plan: 'pro', period: 'year', currency: 'USD' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'renewal_too_early' });
  });

  test('reembolso del pase vigente: corta el acceso', async () => {
    const { id } = await newUser();
    const payment = pay(id, 'pro');
    await webhook(String(payment.id));
    mp.payments.set(String(payment.id), { ...payment, status: 'refunded' });
    await webhook(String(payment.id));
    const user = await getUser(id);
    expect(user.subscriptionStatus).toBe('cancelled');
    expect(user.currentPeriodEnd!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  test('suscriptor Oficial en ARS que paga un pase Maestro: se cancela la preapproval', async () => {
    const { id } = await newUser();
    mp.preapprovals.set('pre-pase-1', {
      id: 'pre-pase-1',
      status: 'authorized',
      external_reference: id,
      reason: 'La Forja — Suscripción Oficial',
      next_payment_date: '2099-01-01T00:00:00.000Z',
    });
    await db
      .update(users)
      .set({
        subscriptionStatus: 'active',
        subscriptionPlan: 'basic',
        paymentProvider: 'mercadopago',
        subscriptionId: 'pre-pase-1',
        currentPeriodEnd: new Date('2099-01-01T00:00:00.000Z'),
      })
      .where(eq(users.id, id));

    await webhook(String(pay(id, 'pro').id));
    expect(mp.cancelled).toContain('pre-pase-1');
    expect(await getUser(id)).toMatchObject({ subscriptionPlan: 'pro', paymentProvider: 'mercadopago_pass' });
  });
});

describe('POST /api/subscription/pass/confirm', () => {
  test('la vuelta del checkout activa el pase sin esperar el webhook, y el webhook después no suma', async () => {
    const { token, id } = await newUser();
    const payment = pay(id, 'basic');
    const res = await post('/api/subscription/pass/confirm', token, { paymentId: String(payment.id) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'approved', result: 'applied' });
    expect((await getUser(id)).subscriptionPlan).toBe('basic');

    await webhook(String(payment.id));
    expect(daysFromNow((await getUser(id)).currentPeriodEnd)).toBe(PASS_DAYS);
  });

  test('el pago de otro usuario: 404 y no toca nada', async () => {
    const owner = await newUser();
    const other = await newUser();
    const payment = pay(owner.id, 'pro');
    const res = await post('/api/subscription/pass/confirm', other.token, { paymentId: String(payment.id) });
    expect(res.status).toBe(404);
    expect((await getUser(owner.id)).subscriptionStatus).toBe('none');
    expect((await getUser(other.id)).subscriptionStatus).toBe('none');
  });

  test('payment_id inválido o inexistente', async () => {
    const { token } = await newUser();
    expect((await post('/api/subscription/pass/confirm', token, { paymentId: 'abc' })).status).toBe(400);
    expect((await post('/api/subscription/pass/confirm', token, { paymentId: '123' })).status).toBe(404);
    expect((await post('/api/subscription/pass/confirm', undefined, { paymentId: '123' })).status).toBe(401);
  });
});

describe('pase y el resto del flujo', () => {
  test('cancelar un pase: 409 one_time_payment (vence solo)', async () => {
    const { token, id } = await newUser();
    await webhook(String(pay(id, 'pro').id));
    const res = await post('/api/subscription/cancel', token);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'one_time_payment' });
  });

  test('la reconciliación no trata el id del pago como una preapproval', async () => {
    const { id } = await newUser();
    await webhook(String(pay(id, 'pro').id));
    const result = await reconcileSubscriptions(db, mp, { dryRun: true });
    expect(result.changes.find((c) => c.userId === id)).toBeUndefined();
    expect((await getUser(id)).subscriptionStatus).toBe('active');
  });
});
