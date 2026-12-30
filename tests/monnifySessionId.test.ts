import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeDb, fakeSupabase, type FakeDb } from './helpers/fakeSupabase';

// The interbank Session ID is what a bank traces a transfer with. It must be saved whichever way
// the result arrives (webhook or status check), and failing to save it must never hold up an order.

vi.mock('server-only', () => ({}));

let db: FakeDb;
let failSessionWrite = false;
const enqueueRefund = vi.fn(async () => ({ queued: true }));

vi.mock('@/utils/supabase', () => ({
  get supabaseAdmin() {
    const real = fakeSupabase(db);
    return {
      ...real,
      rpc: async () => ({ error: null }),
      from: (table: string) => {
        const t = real.from(table);
        const update = t.update.bind(t);
        t.update = ((values: Record<string, unknown>) => {
          if (failSessionWrite && 'bank_session_id' in values) throw new Error('column does not exist');
          return update(values);
        }) as typeof t.update;
        return t;
      },
    };
  },
}));
vi.mock('@/lib/telegram', () => ({ sendTelegramAlert: async () => {} }));
vi.mock('@/lib/refunds', () => ({ enqueueRefund: () => enqueueRefund() }));
vi.mock('@/lib/balanceAlerts', () => ({ checkProviderBalances: async () => ({ ok: true }) }));
vi.mock('@/lib/circuitBreaker', () => ({ tripCircuit: async () => {} }));
vi.mock('resend', () => ({ Resend: class { emails = { send: async () => ({}) }; } }));

const { finalizeMonnifyTransfer } = await import('@/lib/monnifyVend');
const { extractMonnifySessionId } = await import('@/lib/monnify');

const TX = '0x' + 'b'.repeat(64);
const SESSION = '090405260101120000123456789012';
const webhook = { eventType: 'SUCCESSFUL_DISBURSEMENT', eventData: { reference: 'ref-1', sessionId: SESSION } };
const statusCheck = { requestSuccessful: true, responseBody: { reference: 'ref-1', status: 'SUCCESS', sessionId: SESSION } };
const row = () => db.tables.transactions[0];
const succeed = (raw: unknown) => finalizeMonnifyTransfer({ txHash: TX, reference: 'ref-1', outcome: 'SUCCESS', raw });

beforeEach(() => {
  failSessionWrite = false;
  enqueueRefund.mockClear();
  db = createFakeDb({ transactions: [{
    id: 'r1', tx_hash: TX, status: 'PROCESSING', request_id: 'ref-1', service_category: 'BANK',
    amount_naira: 1000, amount_usdt: 1, bank_session_id: null,
  }] });
});

describe('extractMonnifySessionId', () => {
  it('reads the webhook and the status check', () => {
    expect(extractMonnifySessionId(webhook)).toBe(SESSION);
    expect(extractMonnifySessionId(statusCheck)).toBe(SESSION);
  });

  it('returns null when there is none, or it is not usable text', () => {
    for (const raw of [null, undefined, {}, { responseBody: {} }, { responseBody: null }, { eventData: { sessionId: '' } }, { eventData: { sessionId: 9.04e28 } }, { eventData: { sessionId: '<b>1</b>' } }]) {
      expect(extractMonnifySessionId(raw)).toBeNull();
    }
  });
});

describe('finalizeMonnifyTransfer records the Session ID', () => {
  it.each([['webhook', webhook], ['status check', statusCheck]])('from the %s', async (_name, raw) => {
    await succeed(raw);
    expect(row()).toMatchObject({ status: 'SUCCESS', bank_session_id: SESSION });
  });

  it('from a webhook that arrives after the order is already complete', async () => {
    await succeed({ responseBody: { status: 'SUCCESS' } });
    expect(row()).toMatchObject({ status: 'SUCCESS', bank_session_id: null });
    await succeed(webhook);
    expect(row().bank_session_id).toBe(SESSION);
  });

  it('keeps the first one recorded', async () => {
    await succeed(webhook);
    await succeed({ eventData: { sessionId: '999999999999999999999999999999' } });
    expect(row().bank_session_id).toBe(SESSION);
  });

  it('on a failed transfer too, and still refunds it', async () => {
    await finalizeMonnifyTransfer({ txHash: TX, reference: 'ref-1', outcome: 'FAILED', raw: { eventData: { sessionId: SESSION } }, failureReason: 'D01' });
    expect(row()).toMatchObject({ status: 'FAILED_VENDING', bank_session_id: SESSION });
    expect(enqueueRefund).toHaveBeenCalledTimes(1);
  });

  it('still completes the order when the Session ID cannot be saved', async () => {
    failSessionWrite = true;
    const res = await succeed(webhook);
    expect(res).toMatchObject({ success: true, status: 'SUCCESS' });
    expect(row().status).toBe('SUCCESS');
  });
});
