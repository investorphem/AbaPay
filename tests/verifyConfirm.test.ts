import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeDb, fakeSupabase, type FakeDb } from './helpers/fakeSupabase';

// Linking a wallet to a phone needs proof of BOTH — the phone's OTP and a
// signature from the wallet. A phone OTP alone must never re-point someone else's wallet.

vi.mock('server-only', () => ({}));
let db: FakeDb;
vi.mock('@/utils/supabase', () => ({ get supabaseAdmin() { return fakeSupabase(db); } }));
vi.mock('@/lib/rateLimit', () => ({ enforceRateLimit: async () => null }));
let ownership: { ok: boolean; message?: string } = { ok: true };
const ownershipCalls: { wallet: string; action: string }[] = [];
const linkCalls: unknown[] = [];
vi.mock('@/utils/walletAuth', () => ({
  verifyWalletOwnership: async (_req: Request, wallet: string, action: string) => { ownershipCalls.push({ wallet, action }); return ownership; },
}));

const { POST } = await import('@/app/api/verify/confirm/route');

const WALLET = '0x1111111111111111111111111111111111111111';
const PHONE = '08035550123';
const call = () => POST(new Request('http://x/api/verify/confirm', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ phone: PHONE, code: '1234', walletAddress: WALLET }),
}));

beforeEach(() => {
  ownership = { ok: true };
  ownershipCalls.length = 0;
  db = createFakeDb({ otp_requests: [{ phone: PHONE, code: '1234', expires_at: new Date(Date.now() + 60_000).toISOString() }] });
  linkCalls.length = 0;
  db.rpcHandlers = { link_wallet_to_phone: (args: never) => { linkCalls.push(args); return null; } };
});

describe('POST /api/verify/confirm', () => {
  it('refuses to link a wallet without a signature from that wallet, and keeps the OTP', async () => {
    ownership = { ok: false, message: 'Missing wallet signature — please try again from the app.' };
    const res = await call();
    expect(res.status).toBe(401);
    expect(linkCalls).toEqual([]);
    expect(db.tables.otp_requests).toHaveLength(1);
  });

  it('checks the signature for this wallet and this exact action', async () => {
    await call();
    expect(ownershipCalls).toEqual([{ wallet: WALLET, action: 'POST:/api/verify/confirm' }]);
  });

  it('links the wallet once both the wallet signature and the OTP check out', async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(linkCalls).toEqual([{ target_wallet: WALLET, target_phone: PHONE }]);
  });
});
