import type {
  AuthorizedPayment,
  CreatePreapprovalInput,
  CreatePreferenceInput,
  Payment,
  MercadoPago,
  Preapproval,
  PreapprovalStatus,
} from '../lib/mercadopago.ts';
import { MercadoPagoError } from '../lib/mercadopago.ts';

export class FakeMercadoPago implements MercadoPago {
  preapprovals = new Map<string, Preapproval>();
  authorizedPayments = new Map<string, AuthorizedPayment>();
  created: CreatePreapprovalInput[] = [];
  payments = new Map<string, Payment>();
  preferences: CreatePreferenceInput[] = [];
  // Como las cuentas de MP de Argentina: Checkout Pro rechaza USD con un 400.
  rejectUsd = false;
  refunded: string[] = [];
  cancelled: string[] = [];
  failNext = false;
  failCancelNext = false;
  private seq = 0;

  private guard() {
    if (this.failNext) {
      this.failNext = false;
      throw new MercadoPagoError(500, 'falla simulada');
    }
  }

  async createPreapproval(input: CreatePreapprovalInput) {
    this.guard();
    this.seq += 1;
    const id = `pre-${this.seq}`;
    const pre = {
      id,
      status: 'pending' as const,
      external_reference: input.externalReference,
      reason: input.reason,
      next_payment_date: null,
      auto_recurring: { transaction_amount: input.amount, currency_id: 'ARS' },
      init_point: `https://mp.test/checkout/${id}`,
    };
    this.created.push(input);
    this.preapprovals.set(id, pre);
    return pre;
  }

  async createPreference(input: CreatePreferenceInput) {
    this.guard();
    if (this.rejectUsd && input.currency === 'USD') {
      throw new MercadoPagoError(400, '{"message":"currency_id invalid"}');
    }
    this.seq += 1;
    this.preferences.push(input);
    const id = `pref-${this.seq}`;
    return { id, init_point: `https://mp.test/checkout/${id}` };
  }

  async getPayment(id: string) {
    this.guard();
    const payment = this.payments.get(id);
    if (!payment) throw new MercadoPagoError(404, 'not found');
    return payment;
  }

  async refundPayment(id: string) {
    this.guard();
    const payment = await this.getPayment(id);
    payment.status = 'refunded';
    if (!this.refunded.includes(id)) this.refunded.push(id);
  }

  async getPreapproval(id: string) {
    this.guard();
    const pre = this.preapprovals.get(id);
    if (!pre) throw new MercadoPagoError(404, 'not found');
    return pre;
  }

  async cancelPreapproval(id: string) {
    this.guard();
    if (this.failCancelNext) {
      this.failCancelNext = false;
      throw new MercadoPagoError(500, 'falla simulada al cancelar');
    }
    const pre = await this.getPreapproval(id);
    pre.status = 'cancelled';
    this.cancelled.push(id);
    return pre;
  }

  async getAuthorizedPayment(id: string) {
    this.guard();
    const payment = this.authorizedPayments.get(id);
    if (!payment) throw new MercadoPagoError(404, 'not found');
    return payment;
  }

  async searchPreapprovals({ status, offset, limit }: { status: PreapprovalStatus; offset: number; limit: number }) {
    this.guard();
    const all = [...this.preapprovals.values()].filter((p) => p.status === status);
    return { results: all.slice(offset, offset + limit), paging: { offset, limit, total: all.length } };
  }
}
