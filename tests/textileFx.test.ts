import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { recoverTypedDataAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

// Textile FX quotes (src/lib/textileFx.ts): keyless, with the wallet proof only when Textile asks
// for it, and nothing accepted that delivers less than asked or settles through another contract.

vi.mock('server-only', () => ({}));
vi.mock('@/lib/chain', () => ({ isMainnetEnv: () => true, getChainTransport: () => undefined }));

const KEY = `0x${'11'.repeat(32)}` as const;
const FX = privateKeyToAccount(KEY).address;
const REACTOR = '0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3';
let replies: { status: number; body: unknown }[] = [];
const sent: Record<string, unknown>[] = [];
vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
  sent.push(JSON.parse(String(init?.body || '{}')));
  const r = replies.shift() ?? { status: 500, body: {} };
  return new Response(JSON.stringify(r.body), { status: r.status });
});

const { quoteCngn, CELO_CNGN, CELO_USDT } = await import('@/lib/textileFx');

const quoted = (over: Record<string, unknown> = {}) => ({
  status: 200,
  body: { data: {
    rfqId: 'rfq_1', claimToken: 'rfqc_1', status: 'quoted',
    quote: { takerPays: '10020000', buyAmount: '15000000000', reactor: REACTOR, expiresAt: new Date(Date.now() + 60_000).toISOString(), ...over },
    transactions: { swap: { to: REACTOR, data: '0xabcdef' } },
  } },
});

beforeAll(() => { process.env.FX_WALLET_PRIVATE_KEY = KEY; });
beforeEach(() => { replies = []; sent.length = 0; });

describe('quoteCngn', () => {
  it('asks for exactly the cNGN needed, paid in USD₮, from the FX wallet', async () => {
    replies = [quoted()];
    const r = await quoteCngn(BigInt(15_000_000_000));
    expect(r).toMatchObject({ ok: true, quote: { takerPays: BigInt(10_020_000), buyAmount: BigInt(15_000_000_000), reactor: REACTOR } });
    expect(sent[0]).toEqual({ chainId: 42220, sellToken: CELO_USDT, buyToken: CELO_CNGN, buyAmount: '15000000000', taker: FX });
  });

  it('signs the keyless wallet proof only when Textile asks for it, and the proof recovers to the FX wallet', async () => {
    replies = [{ status: 401, body: { error: { message: 'proof needed', details: { reason: 'proof_of_control_required' } } } }, quoted()];
    expect(await quoteCngn(BigInt(15_000_000_000))).toMatchObject({ ok: true });
    expect(sent).toHaveLength(2);
    const proof = sent[1].takerProof as { nonce: `0x${string}`; issuedAt: number; signature: `0x${string}` };
    expect(Math.abs(proof.issuedAt - Date.now())).toBeLessThan(5_000); // Unix milliseconds
    const signer = await recoverTypedDataAddress({
      domain: { name: 'Textile Taker Control', version: '1', chainId: 42220 },
      types: { TakerControl: [{ name: 'taker', type: 'address' }, { name: 'chainId', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }, { name: 'issuedAt', type: 'uint256' }] },
      primaryType: 'TakerControl',
      message: { taker: FX, chainId: BigInt(42220), nonce: proof.nonce, issuedAt: BigInt(proof.issuedAt) },
      signature: proof.signature,
    });
    expect(signer).toBe(FX);
  });

  it('reports no quote', async () => {
    replies = [{ status: 200, body: { data: { status: 'no_quote', reason: 'no_makers_online' } } }];
    expect(await quoteCngn(BigInt(1_000_000))).toEqual({ ok: false, reason: 'No quote (no_makers_online).' });
  });

  it('refuses a quote that delivers less cNGN than asked for', async () => {
    replies = [quoted({ buyAmount: '14999000000' })];
    expect(await quoteCngn(BigInt(15_000_000_000))).toMatchObject({ ok: false, reason: expect.stringMatching(/less cNGN/) });
  });

  it('refuses a swap that would go to a different contract than the quote names', async () => {
    replies = [{ ...quoted(), body: { data: { ...quoted().body.data, transactions: { swap: { to: '0x9999999999999999999999999999999999999999', data: '0x' } } } } }];
    expect(await quoteCngn(BigInt(15_000_000_000))).toMatchObject({ ok: false, reason: expect.stringMatching(/different settlement contract/) });
  });
});
