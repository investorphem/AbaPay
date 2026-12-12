import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeDb, fakeSupabase, type FakeDb } from './helpers/fakeSupabase';

// The low-balance alert's 6-hour cooldown must hold across separate runs. The scheduled check runs
// from GitHub Actions every 15 minutes, a fresh process each time, so the last alert time is stored
// on platform_settings rather than only in memory.

vi.mock('server-only', () => ({}));
let db: FakeDb;
vi.mock('@/utils/supabase', () => ({ get supabaseAdmin() { return fakeSupabase(db); } }));
const sendTelegramAlert = vi.fn<(text: string) => Promise<void>>(async () => {});
vi.mock('@/lib/telegram', () => ({ sendTelegramAlert }));
vi.mock('@/lib/vtpass', () => ({ getHeaders: () => ({}) }));
vi.mock('@/lib/monnify', () => ({ getWalletBalance: async () => ({ availableBalance: 50_000 }) }));
vi.mock('@/lib/circuitBreaker', () => ({ isCircuitOpen: async () => false, resetCircuit: async () => {} }));
vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ contents: { balance: 3219.87 } })));

/** A fresh module, like a new GitHub Actions run: nothing remembered in memory. */
const freshRun = async () => {
  vi.resetModules();
  const { checkProviderBalances } = await import('@/lib/balanceAlerts');
  return checkProviderBalances();
};
const vtpassAlerts = () => sendTelegramAlert.mock.calls.filter(([t]) => String(t).includes('VTPASS BALANCE LOW')).length;

beforeEach(() => {
  sendTelegramAlert.mockClear();
  db = createFakeDb({ platform_settings: [{ id: 1, vtpass_low_alerted_at: null, monnify_low_alerted_at: null }] });
});

describe('low-balance alert cooldown', () => {
  it('alerts once, and a later run within 6 hours stays quiet', async () => {
    await freshRun();
    expect(vtpassAlerts()).toBe(1);
    expect(db.tables.platform_settings[0].vtpass_low_alerted_at).toBeTruthy();
    await freshRun();
    await freshRun();
    expect(vtpassAlerts()).toBe(1);
  });

  it('alerts again once the stored time is more than 6 hours old', async () => {
    db.tables.platform_settings[0].vtpass_low_alerted_at = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
    await freshRun();
    expect(vtpassAlerts()).toBe(1);
  });
});
