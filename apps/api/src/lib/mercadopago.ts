const MP_API = 'https://api.mercadopago.com';

export type PreapprovalStatus = 'pending' | 'authorized' | 'paused' | 'cancelled';

export type Preapproval = {
  id: string;
  status: PreapprovalStatus;
  external_reference: string | null;
  next_payment_date: string | null;
  // reason identifica el plan (ver `planFromPreapproval`); el monto solo para preapprovals viejas.
  reason?: string | null;
  auto_recurring?: { transaction_amount?: number | null; currency_id?: string | null } | null;
  init_point?: string;
};

export type AuthorizedPayment = {
  id: number | string;
  preapproval_id: string;
  status: string;
  payment: { id: number | string; status: string } | null;
};

export type PreapprovalSearch = {
  results: Preapproval[];
  paging: { offset: number; limit: number; total: number };
};

export type CreatePreapprovalInput = {
  reason: string;
  amount: number;
  payerEmail: string;
  externalReference: string;
  backUrl: string;
};

// Pago único de Checkout Pro (el pase internacional, ver lib/pass.ts).
export type PaymentStatus =
  | 'pending'
  | 'approved'
  | 'authorized'
  | 'in_process'
  | 'in_mediation'
  | 'rejected'
  | 'cancelled'
  | 'refunded'
  | 'charged_back';

export type Payment = {
  id: number | string;
  status: PaymentStatus;
  external_reference: string | null;
  transaction_amount?: number | null;
  currency_id?: string | null;
};

export type CreatePreferenceInput = {
  title: string;
  amount: number;
  currency: 'ARS' | 'USD';
  payerEmail: string;
  externalReference: string;
  backUrl: string;
};

export type Preference = { id: string; init_point: string };

export interface MercadoPago {
  createPreference(input: CreatePreferenceInput): Promise<Preference>;
  getPayment(id: string): Promise<Payment>;
  refundPayment(id: string): Promise<void>;
  createPreapproval(input: CreatePreapprovalInput): Promise<Preapproval & { init_point: string }>;
  getPreapproval(id: string): Promise<Preapproval>;
  cancelPreapproval(id: string): Promise<Preapproval>;
  getAuthorizedPayment(id: string): Promise<AuthorizedPayment>;
  searchPreapprovals(query: { status: PreapprovalStatus; offset: number; limit: number }): Promise<PreapprovalSearch>;
}

export class MercadoPagoError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`MercadoPago respondió ${status}: ${body}`);
  }
}

export function createMercadoPago(accessToken: string): MercadoPago {
  async function call<T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<T> {
    const res = await fetch(`${MP_API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new MercadoPagoError(res.status, await res.text());
    return (await res.json()) as T;
  }

  return {
    createPreapproval: (input) =>
      call('POST', '/preapproval', {
        reason: input.reason,
        auto_recurring: {
          frequency: 1,
          frequency_type: 'months',
          transaction_amount: input.amount,
          currency_id: 'ARS',
        },
        back_url: input.backUrl,
        payer_email: input.payerEmail,
        external_reference: input.externalReference,
        // Sin card_token_id, MP deja la suscripción pendiente y devuelve init_point para pagar.
        status: 'pending',
      }),
    createPreference: (input) =>
      call('POST', '/checkout/preferences', {
        items: [{ title: input.title, quantity: 1, unit_price: input.amount, currency_id: input.currency }],
        payer: { email: input.payerEmail },
        external_reference: input.externalReference,
        back_urls: { success: input.backUrl, pending: input.backUrl, failure: input.backUrl },
        auto_return: 'approved',
        // Un pase se paga con tarjeta al toque: efectivo (Rapipago, Pago Fácil) deja el pago colgado días.
        payment_methods: { excluded_payment_types: [{ id: 'ticket' }, { id: 'atm' }], installments: 1 },
      }),
    getPayment: (id) => call('GET', `/v1/payments/${encodeURIComponent(id)}`),
    // Reembolso total. La idempotency key fija evita un segundo reembolso si se reintenta.
    refundPayment: async (id) => {
      await call('POST', `/v1/payments/${encodeURIComponent(id)}/refunds`, {}, { 'X-Idempotency-Key': `refund-${id}` });
    },
    getPreapproval: (id) => call('GET', `/preapproval/${encodeURIComponent(id)}`),
    cancelPreapproval: (id) =>
      call('PUT', `/preapproval/${encodeURIComponent(id)}`, { status: 'cancelled' }),
    getAuthorizedPayment: (id) => call('GET', `/authorized_payments/${encodeURIComponent(id)}`),
    searchPreapprovals: ({ status, offset, limit }) =>
      call('GET', `/preapproval/search?${new URLSearchParams({ status, offset: String(offset), limit: String(limit) })}`),
  };
}
