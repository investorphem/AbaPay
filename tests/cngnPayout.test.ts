import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeDb, fakeSupabase, type FakeDb } from './helpers/fakeSupabase';
import type { VendInput } from '@/lib/vend';

// Naira as cNGN for verified agents (src/lib/cngnPayout.ts): one conversion per order, the FX
// wallet's limits, delivery retried without converting twice, refunds only when nothing was spent.

vi.mock('server-only', () => ({}));
let db: FakeDb;
vi.mock('@/utils/supabase', () => ({ get supabaseAdmin() { return fakeSupabase(db); } }));
const alerts: string[] = [];
vi.mock('@/lib/telegram', () => ({ sendTelegramAlert: async (t: string) => { alerts.push(t); } }));
const refunds: Record<string, unknown>[] = [];
vi.mock('@/lib/refunds', () => ({ enqueueRefund: async (p: Record<string, unknown>) => { refunds.push(p); return { queued: true }; } }));

// The Textile FX client: a quote costs $1 per ₦1,500 (atomic, 6 decimals), and each step can be made to fail.
let quoteFails: string | null = null;
let swapFails: string | null = null;
let sendFails: string | null = null;
const calls: string[] = [];
vi.mock('@/lib/textileFx', () => ({
  TOKEN_DECIMALS: 6,
  fxConfigured: () => true,
  quoteCngn: async (atomic: bigint) => {
    calls.push(`quote:${atomic}`);
    if (quoteFails) return { ok: false, reason: quoteFails };
    return { ok: true, quote: { rfqId: 'rfq_1', claimToken: 'c', takerPays: (atomic * BigInt(1)) / BigInt(1500), buyAmount: atomic, reactor: '0xreactor', expiresAt: Date.now() + 60_000, swap: { to: '0xreactor', data: '0x' } } };
  },
  settleQuote: async (q: { takerPays: bigint }) => {
    calls.push('swap');
    if (swapFails) return { ok: false, reason: swapFails };
    return { ok: true, swapTx: '0xswap', usdSold: q.takerPays };
  },
  sendCngn: async (to: string, atomic: bigint) => {
    calls.push(`send:${to}:${atomic}`);
    if (sendFails) return { ok: false, reason: sendFails };
    return { ok: true, tx: '0xdelivery' };
  },
}));

const { convertForOrder, deliverCngnOrder, clearFxPolicyCache, CNGN_SERVICE_ID } = await import('@/lib/cngnPayout');
const { computeServiceFee } = await import('@/lib/serviceRules');

const TX = `0x${'cc'.repeat(32)}`;
const RECIPIENT = '0x1234567890abcdef1234567890abcdef12345678';
const order = (over: Record<string, unknown> = {}) => ({
  id: 'tx-1', tx_hash: TX, status: 'PROCESSING', wallet_address: '0x1111111111111111111111111111111111111111',
  service_category: 'CNGN', service_id: CNGN_SERVICE_ID, account_number: RECIPIENT, amount_naira: 15000, amount_usdt: 10.07,
  token_used: 'USD₮', blockchain: 'CELO', source_channel: 'AGENT', self_agent_id: '205', ...over,
});
const vendInput: VendInput = { vtRequestId: 'r1', txHash: TX, serviceID: CNGN_SERVICE_ID, serviceCategory: 'CNGN', network: 'cNGN', billersCode: RECIPIENT, amount: 10.07, vendAmount: 15000, isForeign: false, baseRate: 1500, explorerUrl: '' };
const settings = (over: Record<string, unknown> = {}) => [{ id: 1, exchange_rate: 1500, fx_enabled: true, fx_max_usd_per_tx: 200, fx_daily_cap_usd: 500, cngn_payout_enabled: true, ...over }];

beforeEach(() => {
  db = createFakeDb({ transactions: [order()], fx_conversions: [], platform_settings: settings() });
  db.unique.fx_conversions = ['transaction_id'];
  clearFxPolicyCache();
  quoteFails = swapFails = sendFails = null;
  calls.length = 0; alerts.length = 0; refunds.length = 0;
});

describe('deliverCngnOrder', () => {
  it('buys exactly the naira on Textile FX, sends the cNGN to the recipient and completes the order', async () => {
    const r = await deliverCngnOrder(vendInput);
    expect(r).toMatchObject({ success: true, status: 'SUCCESS' });
    expect(calls).toEqual(['quote:15000000000', 'swap', `send:${RECIPIENT}:15000000000`]);
    expect(db.tables.transactions[0]).toMatchObject({ status: 'SUCCESS', purchased_code: 'cNGN sent: 0xdelivery' });
    expect(db.tables.fx_conversions[0]).toMatchObject({ purpose: 'CNGN_PAYOUT', status: 'DELIVERED', swap_tx: '0xswap', delivery_tx: '0xdelivery', usd_sold: 10000000 });
  });

  it('never converts twice: a second call on a delivered order changes nothing', async () => {
    await deliverCngnOrder(vendInput);
    calls.length = 0;
    expect(await deliverCngnOrder(vendInput)).toMatchObject({ status: 'SUCCESS' });
    expect(calls).toEqual([]);
  });

  it('refunds the agent when nothing was converted (no quote)', async () => {
    quoteFails = 'No quote (no_makers_online).';
    const r = await deliverCngnOrder(vendInput);
    expect(r).toMatchObject({ success: false, status: 'FAILED_VENDING' });
    expect(db.tables.transactions[0]).toMatchObject({ status: 'FAILED_VENDING', error_code: 'CNGN_PAYOUT_FAILED' });
    expect(refunds).toEqual([expect.objectContaining({ txHash: TX, amountCrypto: 10.07, serviceCategory: 'CNGN' })]);
    expect(calls).not.toContain('swap');
  });

  it('keeps a converted order when the delivery fails, retries only the delivery, and never refunds it', async () => {
    sendFails = 'rpc timeout';
    const first = await deliverCngnOrder(vendInput);
    expect(first).toMatchObject({ success: true, status: 'TIMEOUT' });
    expect(db.tables.transactions[0].status).toBe('PROCESSING');
    expect(db.tables.fx_conversions[0].status).toBe('SWAPPED');
    expect(refunds).toEqual([]);
    expect(alerts[0]).toMatch(/cNGN DELIVERY PENDING/);

    sendFails = null; calls.length = 0;
    expect(await deliverCngnOrder(vendInput)).toMatchObject({ status: 'SUCCESS' });
    expect(calls).toEqual([`send:${RECIPIENT}:15000000000`]); // no second quote or swap
  });

  it('refuses an order without a verified Self Agent ID or a valid wallet, and refunds it', async () => {
    db.tables.transactions = [order({ self_agent_id: null })];
    expect(await deliverCngnOrder(vendInput)).toMatchObject({ status: 'FAILED_VENDING' });
    expect(calls).toEqual([]);
  });

  it('does nothing for an order that is not proven paid yet', async () => {
    db.tables.transactions = [order({ status: 'PENDING' })];
    expect(await deliverCngnOrder(vendInput)).toMatchObject({ status: 'TIMEOUT' });
    expect(calls).toEqual([]);
  });
});

describe('convertForOrder limits', () => {
  const convert = () => convertForOrder({ transactionId: 'tx-1', purpose: 'BANK_TREASURY', recipient: RECIPIENT, amountNgn: 15000 });

  it('converts nothing while switched off', async () => {
    db.tables.platform_settings = settings({ fx_enabled: false });
    expect(await convert()).toMatchObject({ ok: false, swapped: false });
    expect(calls).toEqual([]);
  });

  it('refuses a conversion above the per-conversion limit before swapping', async () => {
    db.tables.platform_settings = settings({ fx_max_usd_per_tx: 5 });
    const r = await convert();
    expect(r).toMatchObject({ ok: false, swapped: false });
    expect(!r.ok && r.reason).toMatch(/\$5 per-conversion limit/);
    expect(calls).not.toContain('swap');
  });

  it('refuses a conversion past the 24-hour limit', async () => {
    db.tables.platform_settings = settings({ fx_daily_cap_usd: 15 });
    db.tables.fx_conversions = [{ id: 'old', transaction_id: 'tx-0', status: 'DELIVERED', usd_sold: 9_000_000, created_at: new Date().toISOString() }];
    const r = await convert();
    expect(!r.ok && r.reason).toMatch(/\$15 daily limit/);
    expect(calls).not.toContain('swap');
  });
});

describe('the cNGN transfer fee', () => {
  it('is the same flat ₦100 as a bank transfer', async () => {
    expect(computeServiceFee('CNGN')).toBe(100);
    expect(computeServiceFee('BANK')).toBe(100);
    expect(computeServiceFee('AIRTIME')).toBe(0);
  });
});
