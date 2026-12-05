import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeDb, fakeSupabase, type FakeDb } from './helpers/fakeSupabase';
import type { TransactionRow } from '@/lib/rows';

// M7: the stuck-payment reconciler. Paid on-chain, never finished. It may only ever ASK the
// provider (requery); it never re-sends. Delivered → complete, failed → refund, no record →
// tell an operator once.

let db: FakeDb;
let requery: Record<string, unknown> = {};
let monnify: { status: string; raw: unknown } | null = null;
const alerts: string[] = [];
const sms: string[] = [];
const enqueueRefund = vi.fn<(...a: unknown[]) => Promise<{ queued: boolean }>>(async () => ({ queued: true }));
const finalizeMonnifyTransfer = vi.fn<(...a: unknown[]) => Promise<undefined>>(async () => undefined);
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify(requery)));

vi.mock('server-only', () => ({}));
vi.mock('@/utils/supabase', () => ({ get supabaseAdmin() { return fakeSupabase(db); } }));
vi.mock('@/lib/telegram', () => ({ sendTelegramAlert: async (m: string) => { alerts.push(m); } }));
vi.mock('@/lib/messaging', () => ({ sendAbaPaySms: async (_to: string, m: string) => { sms.push(m); } }));
vi.mock('@/lib/vtpass', () => ({ getHeaders: () => ({}) }));
vi.mock('@/lib/refunds', () => ({ enqueueRefund: (...a: unknown[]) => enqueueRefund(...a) }));
vi.mock('@/lib/receiptEmail', () => ({ buildReceiptEmail: () => '<p>receipt</p>' }));
vi.mock('@/lib/monnifyVend', () => ({
  requeryMonnifyTransfer: async () => monnify,
  finalizeMonnifyTransfer: (...a: unknown[]) => finalizeMonnifyTransfer(...a),
}));
vi.mock('resend', () => ({ Resend: class { emails = { send: async () => ({}) }; } }));
vi.stubGlobal('fetch', fetchMock);

const { reconcileStuckRow: reconcileRow, reconcileStuckProcessing } = await import('@/lib/reconcileStuck');
// Fixtures carry only the columns each case needs; the full row type is asserted here, once.
const reconcileStuckRow = (r: object, base: string) => reconcileRow(r as TransactionRow, base);

const BASE = 'https://sandbox.vtpass.com/api';
const row = (over: Record<string, unknown> = {}) => ({
  id: 't1', tx_hash: '0x' + 'c'.repeat(64), status: 'PROCESSING', request_id: 'req-1', service_category: 'AIRTIME',
  service_id: 'mtn', network: 'MTN', account_number: '08012345678', amount_usdt: 1, amount_naira: 1340, wallet_address: '0xABC', ...over,
});
const tx = () => db.tables.transactions[0];

beforeEach(() => {
  alerts.length = 0; sms.length = 0;
  enqueueRefund.mockClear(); finalizeMonnifyTransfer.mockClear(); fetchMock.mockClear();
  requery = {}; monnify = null;
  db = createFakeDb({ transactions: [row()] });
});

describe('reconcileStuckRow (VTpass)', () => {
  it('delivered → SUCCESS, and only ever asks /requery', async () => {
    requery = { content: { transactions: { status: 'delivered' } } };
    expect(await reconcileStuckRow(row(), BASE)).toBe('reconciled');
    expect(tx().status).toBe('SUCCESS');
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([`${BASE}/requery`]);
    expect(alerts[0]).toMatch(/RECOVERED STUCK PAYMENT/);
  });

  it('delivered electricity without the token yet → wait, never complete without it', async () => {
    db.tables.transactions[0] = row({ service_category: 'ELECTRICITY', variation_code: 'prepaid' });
    requery = { content: { transactions: { status: 'delivered' } } };
    expect(await reconcileStuckRow(tx(), BASE)).toBe('pending');
    expect(tx().status).toBe('PROCESSING');
  });

  it('delivered electricity with a token → completes and texts the token', async () => {
    db.tables.transactions[0] = row({ service_category: 'ELECTRICITY', variation_code: 'prepaid' });
    requery = { content: { transactions: { status: 'delivered' } }, purchased_code: 'Token : 1234-5678-9012-3456-7890' };
    expect(await reconcileStuckRow(tx(), BASE)).toBe('reconciled');
    expect(tx().purchased_code).toBeTruthy();
    expect(sms).toHaveLength(1);
  });

  it('failed → FAILED_VENDING and a refund is queued', async () => {
    requery = { content: { transactions: { status: 'failed' } } };
    expect(await reconcileStuckRow(row(), BASE)).toBe('reconciled');
    expect(tx()).toMatchObject({ status: 'FAILED_VENDING', error_code: 'RECONCILED_FAILED' });
    expect(enqueueRefund).toHaveBeenCalledTimes(1);
    expect(enqueueRefund.mock.calls[0][0]).toMatchObject({ txHash: row().tx_hash, amountCrypto: 1 });
  });

  it('a row someone else already finished is left alone (no double refund)', async () => {
    requery = { content: { transactions: { status: 'failed' } } };
    db.tables.transactions[0].status = 'SUCCESS';
    expect(await reconcileStuckRow(row(), BASE)).toBe('resolved_elsewhere');
    expect(enqueueRefund).not.toHaveBeenCalled();
  });

  it('VTpass has no record → one alert, flagged so it never repeats', async () => {
    expect(await reconcileStuckRow(row(), BASE)).toBe('alerted');
    expect(tx().error_code).toBe('STUCK_ALERTED');
    expect(await reconcileStuckRow(tx(), BASE)).toBe('skipped');
    expect(alerts).toHaveLength(1);
  });

  it("VTpass's code 015 (INVALID REQUEST ID) is no record too, with the reason on the row", async () => {
    // 2026-10-16: /pay got an HTML page, VTpass never took the order, and its requery answered
    // 015 — which was read as "still processing" and left the payment PROCESSING forever.
    requery = { code: '015', response_description: 'INVALID REQUEST ID' };
    expect(await reconcileStuckRow(row(), BASE)).toBe('alerted');
    expect(tx().error_code).toBe('STUCK_ALERTED');
    expect(String(tx().api_response)).toMatch(/no record.*015 INVALID REQUEST ID.*safe to refund/);
    expect(alerts).toHaveLength(1);
    expect(enqueueRefund).not.toHaveBeenCalled(); // a person decides, as before
  });

  it('still processing at VTpass → pending, nothing written', async () => {
    requery = { content: { transactions: { status: 'pending' } }, response_description: 'TRANSACTION PROCESSING' };
    expect(await reconcileStuckRow(row(), BASE)).toBe('pending');
    expect(tx()).toMatchObject({ status: 'PROCESSING' });
    expect(tx().error_code).toBeUndefined();
  });

  it('no request_id → alert, nothing sent anywhere', async () => {
    expect(await reconcileStuckRow(row({ request_id: null }), BASE)).toBe('alerted');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('reconcileStuckRow (BANK via Monnify)', () => {
  const bank = () => row({ service_category: 'BANK', request_id: 'ref-1' });

  it('Monnify success → finalized as SUCCESS', async () => {
    monnify = { status: 'SUCCESS', raw: {} };
    expect(await reconcileStuckRow(bank(), BASE)).toBe('reconciled');
    expect(finalizeMonnifyTransfer.mock.calls[0][0]).toMatchObject({ outcome: 'SUCCESS', reference: 'ref-1' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Monnify failure → finalized as FAILED', async () => {
    monnify = { status: 'FAILED', raw: {} };
    expect(await reconcileStuckRow(bank(), BASE)).toBe('reconciled');
    expect(finalizeMonnifyTransfer.mock.calls[0][0]).toMatchObject({ outcome: 'FAILED' });
  });

  it('Monnify has no record → alert once', async () => {
    expect(await reconcileStuckRow(bank(), BASE)).toBe('alerted');
    expect(tx().error_code).toBe('STUCK_ALERTED');
  });

  it('Monnify still processing → pending', async () => {
    monnify = { status: 'PENDING', raw: {} };
    expect(await reconcileStuckRow(bank(), BASE)).toBe('pending');
  });
});

describe('reconcileStuckProcessing', () => {
  it('sweeps only old, real (non-preflight) rows', async () => {
    const old = new Date(Date.now() - 10 * 60_000).toISOString();
    db.tables.transactions = [
      row({ id: 'a', created_at: old }),
      row({ id: 'b', tx_hash: 'preflight_x', status: 'PENDING', created_at: old }),
      row({ id: 'c', tx_hash: '0x' + 'd'.repeat(64), created_at: new Date().toISOString() }),
    ];
    requery = { content: { transactions: { status: 'delivered' } } };
    expect(await reconcileStuckProcessing({ force: true })).toMatchObject({ ok: true, reconciled: 1 });
    expect(db.tables.transactions.map((r) => r.status)).toEqual(['SUCCESS', 'PENDING', 'PROCESSING']);
    expect(await reconcileStuckProcessing()).toMatchObject({ skipped: true });
  });
});

describe('vtpassHasNoRecord', () => {
  it('reads every way VTpass says it never got the request, and nothing else', async () => {
    const { vtpassHasNoRecord } = await import('@/lib/vtpassReply');
    expect(vtpassHasNoRecord({})).toBe(true);
    expect(vtpassHasNoRecord({ code: '015', response_description: 'INVALID REQUEST ID' })).toBe(true);
    expect(vtpassHasNoRecord({ code: '000', response_description: 'Transaction does not exist' })).toBe(true);
    expect(vtpassHasNoRecord({ code: '000', content: { transactions: { status: 'pending' } }, response_description: 'TRANSACTION PROCESSING' })).toBe(false);
    expect(vtpassHasNoRecord({ code: '015', content: { transactions: { status: 'delivered' } } })).toBe(false);
    expect(vtpassHasNoRecord({ code: '016', response_description: 'TRANSACTION FAILED' })).toBe(false);
    expect(vtpassHasNoRecord(null)).toBe(false);
  });
});

// A verified agent's bank transfer (src/lib/bankPayouts.ts) was never sent to a provider. Asking
// one would read as "no record", and could refund an order the operator is about to pay.
describe('reconcileStuckRow — verified-agent bank transfer', () => {
  it('never asks a provider: a paid order is queued for the operator instead', async () => {
    const manual = row({ service_category: 'BANK', service_id: 'abapay-bank-payout', variation_code: '044', self_agent_id: '205', self_agent_address: '0xabc' });
    db = createFakeDb({ transactions: [manual], bank_payouts: [] });
    expect(await reconcileStuckRow(manual, BASE)).toBe('resolved_elsewhere');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(tx().status).toBe('AWAITING_PAYOUT');
    expect(db.tables.bank_payouts).toHaveLength(1);
    expect(enqueueRefund).not.toHaveBeenCalled();
  });

  it('leaves an unconfirmed one alone', async () => {
    const pending = row({ status: 'PENDING', service_category: 'BANK', service_id: 'abapay-bank-payout', self_agent_id: '205', self_agent_address: '0xabc' });
    db = createFakeDb({ transactions: [pending], bank_payouts: [] });
    expect(await reconcileStuckRow(pending, BASE)).toBe('resolved_elsewhere');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.tables.bank_payouts).toHaveLength(0);
    expect(tx().status).toBe('PENDING');
  });
});

describe('reconcileStuckRow — cNGN transfer', () => {
  it('never asks a bill provider: the cNGN payout retries it', async () => {
    const cngn = row({ service_category: 'CNGN', service_id: 'abapay-cngn-payout', account_number: '0x1234567890abcdef1234567890abcdef12345678', self_agent_id: '205' });
    db = createFakeDb({ transactions: [cngn], fx_conversions: [], platform_settings: [{ id: 1, fx_enabled: false }] });
    expect(await reconcileStuckRow(cngn, BASE)).toBe('resolved_elsewhere');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
