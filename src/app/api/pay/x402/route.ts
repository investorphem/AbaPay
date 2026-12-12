import { NextResponse } from 'next/server';
import { supabaseAdmin as supabase } from '@/utils/supabase';
import { executeVend, getStrictRequestId } from '@/lib/vend';
import { vendInputFromRow } from '@/lib/vendInput';
import { resolveTokenOnChain, canonicalTokenSymbol, AGENT_DEFAULT_CHAIN } from '@/constants';
import { sendTelegramAlert } from '@/lib/telegram';
import { getServiceRules, computeServiceFee, checkWebPayment } from '@/lib/serviceRules';
import { isDuplicateElectricity } from '@/lib/parity';
import { enqueueRefund } from '@/lib/refunds';
import { verifyAccount } from '@/lib/deai/services';
import { readAuthorization, checkAuthorization, isRetryableSettleFailure, settleResponseNamesTransaction, buildAuthorizationStateCall, parseAuthorizationState, transferAuthorizationTypedData, isSyntheticX402Probe, type X402Authorization } from '@/lib/x402Settle';
import { rpcUrlsFor } from '@/lib/chain';
import { verifyTypedData, recoverTypedDataAddress, hashTypedData } from 'viem';
import { getPublicClient } from '@/lib/chain';
import { verifyTokenTransfer, UNDECIDED_PROOF_FAILURES } from '@/lib/paymentProof';
import { x402IntentKey, x402UnconfirmedKey } from '@/lib/reconcileX402';
import { sigFingerprint } from '@/lib/redact';
import { metric } from '@/lib/log';
import { X402_DOMAINS_BY_CHAIN } from '@/lib/x402Domains';
import { errorMessage } from '@/lib/errors';
import { recordPayerAfterResponse, clientInfoFromRequest } from '@/lib/payerIdentity';
import { withSelfAgent, currentSelfAgent } from '@/lib/selfAgent';
import { getAgentPolicy, agentTerms, checkAgentCaps } from '@/lib/agentPolicy';
import { MANUAL_BANK_SERVICE_ID } from '@/lib/bankPayouts';
import { CNGN_SERVICE_ID, cngnPayoutAvailable } from '@/lib/cngnPayout';
import { isExamplePhone, EXAMPLE_PHONE_MESSAGE } from '@/lib/examplePhone';
import { getActiveDiscountForService, computeDiscountNgn } from '@/lib/discounts';
import { validateAccountRaw, getBanks } from '@/lib/monnify';
import { electricityMeterType } from '@/lib/meterType';

// ⚡ THE RAW ERC-1271 CHECK — deliberately not viem's `verifyTypedData`/`verifyHash`, which
// falls back to ecrecover on any failure here (see the long comment where this is used). This
// ABI fragment is the entire surface: one read, one exact-match comparison against the ERC-1271
// magic value, nothing upstream to quietly widen a "no" into a "yes".
const ERC1271_IS_VALID_SIGNATURE_ABI = [{
  name: 'isValidSignature',
  type: 'function',
  stateMutability: 'view',
  inputs: [{ name: 'hash', type: 'bytes32' }, { name: 'signature', type: 'bytes' }],
  outputs: [{ name: '', type: 'bytes4' }],
}] as const;

// ⚡ THE CALL THE FACILITATOR ACTUALLY MAKES — both EIP-3009 overloads.
//
// 🔴 WHY THIS EXISTS, AND WHY THE ERC-1271 READ ABOVE IS NO LONGER THE GATE. Asking the payer's
// account "do you vouch for this signature?" is a PROXY for the question that matters, and the
// proxy was observed disagreeing with reality on a live payment: the same delegated Base account,
// same 65-byte ECDSA shape, same delegate, minutes apart — one authorization settled on-chain
// while its neighbour was refused by `isValidSignature`, both signatures recovering to the payer
// over their own digest. A stateless "recover and compare" cannot do that, so whatever that
// delegate consults, WE cannot model it — and every model of it we ship is a guess that can
// refuse a payment the token would have accepted.
//
// So stop modelling. `transferWithAuthorization` is the call the facilitator submits and the only
// verdict that binds: simulate exactly it, against the real token, with the real signature, and
// let it answer. Right for a plain EOA, a 7702-delegated EOA, a smart account, and whatever
// validation scheme any of them use — because it never asks how the token decides, only what it
// decides. The revert reason it hands back is also specific ("invalid signature" vs "expired" vs
// "authorization is used") where the 1271 read could only ever say a bare no.
const TRANSFER_WITH_AUTHORIZATION_VRS_ABI = [{
  name: 'transferWithAuthorization',
  type: 'function',
  stateMutability: 'nonpayable',
  inputs: [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
    { name: 'v', type: 'uint8' }, { name: 'r', type: 'bytes32' }, { name: 's', type: 'bytes32' },
  ],
  outputs: [],
}] as const;

const TRANSFER_WITH_AUTHORIZATION_BYTES_ABI = [{
  name: 'transferWithAuthorization',
  type: 'function',
  stateMutability: 'nonpayable',
  inputs: [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
    { name: 'signature', type: 'bytes' },
  ],
  outputs: [],
}] as const;

// ⚡ x402 SETTLEMENT — MAIN APP ONLY. Two rails, resolved by chainConfigFor():
//   • CELO (default): Celo's own facilitator (api.x402.celo.org — "Built by Celo Core Co."),
//     X-API-Key auth, x402Version 1. Supports USDC and USD₮ (both have EIP-3009 on Celo).
//   • BASE (opt-in): Coinbase's CDP facilitator, Bearer-JWT auth, x402Version 2. USDC only.
//     Dormant until CDP_API_KEY_ID/SECRET + the Base vault address are configured.
// Per-token EIP-712 domains are in X402_DOMAINS_BY_CHAIN (src/lib/x402Domains.ts).
// USDm is NOT supported on either — it's a Mento stable token (same family as cUSD) with only
// EIP-2612 permit(), no transferWithAuthorization, and the "exact" scheme needs EIP-3009.
//
// Switched off thirdweb for this route because:
//   1. thirdweb requires a paid billing plan to settle on mainnet at all (DELEGATION_CHECK_FAILED
//      otherwise) and takes ~0.3% per settlement. Celo's facilitator is flat $0.001/settlement,
//      prepaid via credits, no billing plan required.
//   2. thirdweb's SDK routes payment through ITS OWN server wallet first, then forwards to the
//      real recipient in a separate step (visible as a 3-call batch on-chain). Celo's facilitator
//      is genuinely non-custodial — the signed EIP-3009 authorization pays `payTo` (our vault)
//      DIRECTLY; the facilitator only ever submits the pre-signed transaction, never holds funds.
//   3. thirdweb's SDK always uses x402 protocol v2 for a fresh challenge, delivering it via a
//      base64 header with an EMPTY response body — incompatible with generic x402 scanners
//      (x402scan's crawler included) that expect the challenge in the body. Building the 402
//      response ourselves (as v1, body-based) sidesteps that entirely.
//
// This is a SEPARATE settlement rail from the contract-call flow in /api/pay. It exists so
// payments made here are genuinely visible on x402scan (real facilitator settlement, real
// EIP-3009 signature from the payer) rather than a relabeled contract call.
//
// It is deliberately scoped to the main app: x402 requires a fresh signature from the payer
// for every payment, which is incompatible with the signature-free agent-initiated flow
// (AbaPayV3.payBillFor via src/lib/deai/relayer.ts) — that flow is completely untouched.
//
// payTo is the SAME AbaPayV3 vault the contract-call flow pays into, so the existing
// admin balance/refund/withdrawal tooling needs zero changes — it just reads balanceOf,
// which doesn't care how the tokens arrived. See README.md "x402 settlement" section.
//
// 🔴 REQUEST VALIDATION MUST NEVER RUN BEFORE THE PAYMENT CHALLENGE. x402 discovery
// crawlers (x402scan et al.) probe this URL with arbitrary/empty/GET requests to confirm
// it's a real x402 resource — they expect a 402 challenge back, not a 400 from our own
// field validation or a 405 from a missing method handler. Fallback to the published
// minimum price (public/openapi.json's x-payment-info.min) when the real bill amount
// isn't present, so ANY request gets a valid challenge; only actually vend a bill once a
// real payment settles AND we have real bill details.

const FALLBACK_MIN_USDC = '0.05'; // matches public/openapi.json's x-payment-info.price.min
const CELO_FACILITATOR_MAINNET = 'https://api.x402.celo.org';
const CELO_FACILITATOR_TESTNET = 'https://api.x402.sepolia.celo.org';

// ⚡ BASE x402 — via COINBASE'S CDP facilitator (NOT Celo's). Kept a fully separate rail from
// Celo below: different host, different auth (CDP Bearer JWT vs Celo's X-API-Key), different
// x402 version (Coinbase speaks v2 "exact"). The entire Base branch is INERT until BOTH
// CDP_API_KEY_ID and CDP_API_KEY_SECRET are set — with them absent, chainConfigFor('BASE')
// returns null and the route never offers a Base challenge, so nothing here can affect the
// live Celo path. Base x402 supports USDC ONLY: Base USDT has no EIP-3009 transferWithAuthorization
// (verified on-chain — version()/DOMAIN_SEPARATOR() revert), so it can't be settled "exact".
const CDP_FACILITATOR_HOST = 'api.cdp.coinbase.com';
const CDP_FACILITATOR_SETTLE_PATH = '/platform/v2/x402/settle';

// Per-token EIP-712 domains: src/lib/x402Domains.ts (checked nightly against the live tokens).

type ChainKey = 'CELO' | 'BASE';

/**
 * Has this EIP-3009 authorization already been spent?
 *
 * `true` = the money moved (never retry, never fall back). `false` = it provably did not (a
 * retry is safe). `null` = we could not find out, which callers must treat as `true` would be
 * treated — the chain is the only authority here, and guessing in the payer's disfavour is the
 * only guess that cannot cost them a second payment.
 *
 * Deliberately its own tiny fetch rather than a viem client: this runs on a path that has
 * ALREADY failed, so it must add one cheap, short-timeout read and never a new way to hang.
 */
async function authorizationWasConsumed(
  chainKey: ChainKey,
  isMainnet: boolean,
  tokenAddress: string,
  auth: X402Authorization,
): Promise<boolean | null> {
  const chainId = chainKey === 'BASE' ? (isMainnet ? 8453 : 84532) : (isMainnet ? 42220 : 11142220);
  const data = buildAuthorizationStateCall(auth.from, auth.nonce);
  if (!data) return null;

  for (const url of rpcUrlsFor(chainId)) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'eth_call',
          params: [{ to: tokenAddress, data }, 'latest'],
        }),
        signal: AbortSignal.timeout(6_000),
      });
      const body = await res.json();
      const state = parseAuthorizationState(body?.result);
      if (state !== null) return state;
    } catch {
      // Try the next endpoint — one unreachable RPC is not an answer.
    }
  }
  return null;
}

/**
 * The same read, but given the time a real submission needs to actually land.
 *
 * 🔴 THE INCIDENT THIS EXISTS FOR. A Celo USA₮ payment came back
 * `"nonce too low: next nonce 762330, tx nonce 762329"` — the FACILITATOR's own account nonce,
 * meaning it had just submitted (or was about to finish submitting) the very transaction that
 * carries this authorization. `authorizationWasConsumed` was still asked ONCE, immediately, and
 * read "unspent" — because the transaction was in flight, not yet mined, not yet visible to any
 * RPC. On that single read we told the payer their payment failed and sent them to the
 * contract-call rail, and wrote NO row anywhere, because the row is only ever written on a
 * confirmed outcome. Ten minutes later the transfer WAS mined — payer to vault, signed by the
 * facilitator's own signer, confirmed on-chain — with nothing in `transactions`, nothing in
 * History, nothing in Admin. The payer's only recourse was noticing the balance move themselves.
 *
 * One immediate read can never be enough evidence for a decision this expensive to get wrong:
 * a false "unspent" here is a payment that vanishes from every record we keep, and a false
 * "spent" would tell someone their payment succeeded when it did not. So this spends up to ~14s
 * — cheap next to either mistake — checking again as the chain has time to catch up, and returns
 * the moment a read stops being ambiguous.
 */
async function authorizationWasConsumedAfterSettling(
  chainKey: ChainKey,
  isMainnet: boolean,
  tokenAddress: string,
  auth: X402Authorization,
): Promise<boolean | null> {
  const delaysMs = [0, 2_000, 4_000, 8_000];
  let lastAnswer: boolean | null = null;
  for (const delay of delaysMs) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    lastAnswer = await authorizationWasConsumed(chainKey, isMainnet, tokenAddress, auth);
    if (lastAnswer === true) return true; // Settled — no reason to keep polling.
  }
  return lastAnswer; // false or null after every attempt agreed.
}

interface X402ChainConfig {
  chainKey: ChainKey;
  caip2: string;            // signed into the payer's EIP-712 domain via the CAIP-2 string
  settleNetworkName: string; // the network label the facilitator's /supported expects
  settleX402Version: number; // both Celo and Base/CDP: 1 (see chainConfigFor('BASE') for why)
  facilitatorSettleUrl: string;
  payTo: string | undefined;
  explorerBase: string;
  domains: Record<string, { name: string; version: string }>;
  authFor: (path: string) => Promise<Record<string, string> | null>;
}

// Resolve everything chain-specific in ONE place. Returns null when the chain isn't configured
// (e.g. Base without CDP creds, or a missing vault address) — callers then behave exactly as if
// x402 isn't available for that chain, never half-settling.
/**
 * What a payment header was signed for — its chain, and (v2 only) the token's address — for a
 * paid retry whose body doesn't name them. Reads the flat v1 `network` and v2's
 * `accepted.network` / `accepted.asset`. Null fields when absent or unreadable, so the caller
 * falls back to its defaults.
 */
function signedInHeader(req: Request): { chain: ChainKey | null; asset: string | null } {
  const header = req.headers.get('x-payment') || req.headers.get('payment-signature');
  if (!header) return { chain: null, asset: null };
  try {
    const decoded = JSON.parse(Buffer.from(header, 'base64').toString('utf-8'));
    const network = String(decoded?.network ?? decoded?.accepted?.network ?? '').toLowerCase();
    const chain: ChainKey | null =
      network === 'eip155:42220' || network === 'eip155:11142220' || network.startsWith('celo') ? 'CELO'
      : network === 'eip155:8453' || network === 'eip155:84532' || network.startsWith('base') ? 'BASE'
      : null;
    const asset = typeof decoded?.accepted?.asset === 'string' ? decoded.accepted.asset.toLowerCase() : null;
    return { chain, asset };
  } catch {
    return { chain: null, asset: null };
  }
}

async function chainConfigFor(chainKey: ChainKey, isMainnet: boolean): Promise<X402ChainConfig | null> {
  if (chainKey === 'BASE') {
    const id = process.env.CDP_API_KEY_ID;
    const secret = process.env.CDP_API_KEY_SECRET;
    if (!id || !secret) return null; // Base x402 disabled until CDP creds exist — stays dormant
    const payTo = process.env.NEXT_PUBLIC_ABAPAY_BASE_ADDRESS;
    if (!payTo) return null;
    // ⚡ THREE LIVE ATTEMPTS AGAINST REAL SIGNED PAYMENTS GOT THIS RIGHT — trace kept in full
    // because the middle two look plausible in isolation but are each wrong:
    //   1. {x402Version:2, network:'base' (bare)}     -> "invalid_network" (empty reason)
    //   2. {x402Version:2, network:'eip155:8453'}      -> "paymentPayload...x402V2 requires 'accepted'"
    //   3. {x402Version:1, network:'eip155:8453'}      -> IDENTICAL error to #2, unchanged
    // #2 -> #3 changing x402Version and getting the EXACT SAME error is the tell: CDP is
    // inferring "this is a v2 payload" from the network field's SHAPE (CAIP-2, i.e. contains a
    // colon) regardless of the declared x402Version. thirdweb's client (the only source of
    // `decodedPayload` here) can only ever produce the older flat v1-style payload — it never
    // has v2's `accepted`/`resource`/`extensions` fields — so as long as network looks like v2,
    // CDP validates against v2's schema and rejects it for a field that could never be present.
    // Confirmed against the bundled `x402` npm package's own type definitions
    // (node_modules/x402/dist/cjs/x402Specs-*.d.ts): PaymentRequirementsSchema, PaymentPayloadSchema,
    // AND SettleRequestSchema all type `network` as a bare-name enum (`"base"`, `"base-sepolia"`,
    // ...) — CAIP-2 never appears in any of them. The CAIP-2 form (`caip2` below) is still
    // correct for the CHALLENGE's `accepts[].network` — thirdweb's client needs that to resolve
    // an EIP-712 chainId when signing, and that part already worked (a real signature came back).
    // It's only the SETTLE-time override that must be the bare name.
    return {
      chainKey,
      caip2: isMainnet ? 'eip155:8453' : 'eip155:84532',
      settleNetworkName: isMainnet ? 'base' : 'base-sepolia',
      settleX402Version: 1,
      facilitatorSettleUrl: `https://${CDP_FACILITATOR_HOST}${CDP_FACILITATOR_SETTLE_PATH}`,
      payTo,
      explorerBase: isMainnet ? 'https://basescan.org' : 'https://sepolia.basescan.org',
      domains: X402_DOMAINS_BY_CHAIN.BASE,
      authFor: async () => {
        // CDP requires a fresh short-lived Bearer JWT bound to method+host+path.
        const { generateJwt } = await import('@coinbase/cdp-sdk/auth');
        const jwt = await generateJwt({
          apiKeyId: id, apiKeySecret: secret,
          requestMethod: 'POST', requestHost: CDP_FACILITATOR_HOST, requestPath: CDP_FACILITATOR_SETTLE_PATH,
          expiresIn: 120,
        });
        return { Authorization: `Bearer ${jwt}` };
      },
    };
  }

  // CELO — unchanged behaviour: Celo's own facilitator, X-API-Key auth, x402Version 1 + 'celo'.
  const apiKey = process.env.CELO_X402_API_KEY;
  if (!apiKey) return null;
  const payTo = process.env.NEXT_PUBLIC_ABAPAY_CELO_ADDRESS || process.env.NEXT_PUBLIC_ABAPAY_ADDRESS;
  if (!payTo) return null;
  // ⚡ v2 SETTLEMENT ON CELO MAINNET, BEHIND A SWITCH. Celo's facilitator now lists
  // {2, exact, eip155:42220} in /supported and publishes a discovery catalogue
  // (/discovery/resources) built from settlements that carry the route's URL in
  // paymentPayload.resource.url, which only the v2 shape has. CELO_X402_SETTLE_V2=1 turns it on;
  // without it Celo keeps the v1 'celo' combo that has settled every payment so far.
  const v2 = isMainnet && process.env.CELO_X402_SETTLE_V2 === '1';
  return {
    chainKey,
    caip2: isMainnet ? 'eip155:42220' : 'eip155:11142220',
    settleNetworkName: v2 ? 'eip155:42220' : isMainnet ? 'celo' : 'celo-sepolia',
    settleX402Version: v2 ? 2 : 1,
    facilitatorSettleUrl: `${isMainnet ? CELO_FACILITATOR_MAINNET : CELO_FACILITATOR_TESTNET}/settle`,
    payTo,
    explorerBase: isMainnet ? 'https://celoscan.io' : 'https://sepolia.celoscan.io',
    domains: X402_DOMAINS_BY_CHAIN.CELO,
    authFor: async () => ({ 'X-API-Key': apiKey }),
  };
}

// x402 needs EIP-3009 transferWithAuthorization, and Celo's facilitator only speaks the
// "exact" scheme (its /supported endpoint advertises no "permit"/"upto" kind) — so only
// tokens with a real transferWithAuthorization function are eligible, not just anything
// SUPPORTED_TOKENS lists for the contract-call flow. Verified per-token on Celo mainnet
// (Blockscout: ABI + on-chain DOMAIN_SEPARATOR cross-check against the computed EIP-712
// domain hash) rather than assumed:
//   - USDC: transferWithAuthorization present, domain {name:"USDC", version:"2"} (already
//     proven working end-to-end with real settlements).
//   - USD₮ (TetherTokenCeloExtension): transferWithAuthorization present. Domain version is
//     "1", not "2" — its initialize() calls OpenZeppelin's __ERC20Permit_init(name), which
//     always hardcodes version "1" internally (a different convention from USDC's own
//     EIP712 setup). Confirmed by recomputing the domain hash and matching it byte-for-byte
//     against the live on-chain DOMAIN_SEPARATOR().
//   - USDm (StableTokenV3 — Mento's stable token family, same lineage as cUSD): only has
//     EIP-2612 permit(), no transferWithAuthorization function exists in its ABI at all.
//     Genuinely incompatible with this facilitator's "exact" scheme — not wired in,
//     and requesting it returns a clear error rather than silently falling back to USDC.
// These per-token domains now live in X402_DOMAINS_BY_CHAIN (src/lib/x402Domains.ts).

interface CeloSettleResponse {
  success: boolean;
  network: string;
  transaction: string;
  payer: string;
  errorReason?: string;
  errorMessage?: string;
  // Some facilitator errors arrive as `{ error }` or `{ message }` instead of the fields above.
  error?: string;
  message?: string;
  // ⚡ Celo's facilitator is prepaid — every successful /settle response carries the remaining
  // balance, e.g. `{ "settled": true, "credits": 499 }` (docs.celo.org, x402-rs). One credit is
  // spent per settled payment. Used below to warn BEFORE this hits zero, not just after — the
  // reactive `/credit/i.test(allText)` alert further down only ever fires once payments are
  // already failing.
  credits?: number;
}

// ⚡ HOW LONG TO STAY QUIET ONCE A LOW-CREDITS WARNING HAS FIRED.
//
// Module-level, so it resets on a cold start and is per-instance under concurrent traffic — an
// imperfect dedup, but the alternative is a new DB table and migration for what is fundamentally
// "don't send the same warning on every payment for the next six hours." Good enough: the first
// payment on a warm instance after credits drop below the line still gets one alert promptly,
// and a real top-up (credits rising back above the line) clears it immediately rather than
// waiting out the cooldown.
const LOW_CREDITS_ALERT_COOLDOWN_MS = 30 * 60 * 1_000;
let lastLowCreditsAlertAt = 0;

async function handleX402Request(req: Request) {
  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    // No/invalid JSON body (a bare probe, or a GET request) — fall through with an empty
    // body; the price fallback below still produces a valid 402 challenge.
  }

  // 🔴 THE PUBLISHED CONTRACT WAS NOT ACTUALLY CALLABLE. Two mismatches, both silent:
  //
  //   1. `extensions.bazaar.info.input.method` declares GET (it must — CDP's own /validate
  //      probes with GET and REJECTED our earlier 'POST' declaration outright), but every
  //      parameter was read from `await req.json()`. A GET carries no JSON body, so an agent
  //      following our advertised contract to the letter got a challenge back and had no way
  //      to say what it wanted to buy.
  //   2. The declared body names the amount field `amount`; this handler destructured
  //      `nairaAmount`. An agent sending exactly what we published produced `undefined` here,
  //      then NaN, then a null vendAmount — a bill for nothing.
  //
  // Both are fixed by meeting the published contract where it actually is rather than by
  // rewriting the declaration to match the internals: query params are accepted as a fallback
  // (which is how a GET-declared HTTP resource is meant to be parameterised — see the
  // `queryParams` block the indexed listings publish, mirrored in our declaration now), and
  // `amount` is accepted as an alias for `nairaAmount`.
  //
  // Precedence is deliberate: the JSON body WINS. The real app posts a body and must behave
  // exactly as before — query params are strictly an additive path for agents, never something
  // that can override what a paying client actually sent.
  let query: Record<string, string> = {};
  try {
    query = Object.fromEntries(new URL(req.url).searchParams.entries());
  } catch { /* an unparseable URL is not worth failing a payment over */ }
  // Every field below is a scalar the rest of this handler treats as a string. JSON lets an agent
  // send `"billersCode": 45012345678` or `"operator_id": 12`, so numbers are accepted and stringified
  // HERE, once; anything else (an object, an array, null) is dropped rather than reaching a
  // `.toLowerCase()` or a fee lookup as something it isn't.
  const merged: Record<string, unknown> = { ...query, ...body };
  const params: Record<string, string | undefined> = Object.fromEntries(
    Object.entries(merged).map(([k, v]) => [
      k,
      typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : undefined,
    ]),
  );

  const {
    serviceID, serviceCategory, network, billersCode, phone,
    token: rawTokenSymbol, variation_code, subscription_type,
    foreignAmount, displayAmount, wallet_address,
    operator_id, country_code, product_type_id, email,
    meter_account_type, blockchain,
    customer_name, customer_address,
  } = params;
  // "USDT" / "USAT" (what agents and the SDK send) mean USD₮ / USA₮; see canonicalTokenSymbol.
  const tokenSymbol = canonicalTokenSymbol(rawTokenSymbol);

  // `amount` is the PUBLISHED name, `nairaAmount` the one the first-party client has always
  // sent. Accept both; the first-party name wins so nothing about the existing flow shifts.
  const nairaAmount = params.nairaAmount ?? params.amount;
  // Prepaid/postpaid arrives as variation_code (web app) or meter_account_type (agents, SDK);
  // the vend reads variation_code and merchant-verify needs it as `type`. See src/lib/meterType.ts.
  const meterType = serviceCategory === 'ELECTRICITY' ? electricityMeterType(variation_code, meter_account_type) : undefined;

  const isMainnet = process.env.NEXT_PUBLIC_NETWORK === 'mainnet' || process.env.NEXT_PUBLIC_NETWORK === 'celo' || process.env.NEXT_PUBLIC_NETWORK === 'base';
  const isForeign = serviceID === 'foreign-airtime';
  const requestedNaira = parseFloat(nairaAmount ?? '');
  // computeServiceFee (src/lib/serviceRules.ts) is the shared rule MCP and the chat/DeAI agent
  // also charge from now — isForeign stays a LOCAL guard here, not baked into the shared
  // function, because it protects against this REST endpoint specifically: a caller naming
  // serviceID "foreign-airtime" but mismatching serviceCategory to something fee-bearing. MCP
  // and chat never construct a request that way, so they have no equivalent case to guard.
  const serviceFee = isForeign ? 0 : computeServiceFee(serviceCategory ?? '', network);
  // ⚡ FACILITATOR FEE, PASSED THROUGH — was previously absorbed by AbaPay from its own prepaid
  // Celo facilitator credit balance / CDP account (see the header comment above and the
  // low-credits check further down); now charged to the payer instead, at cost, in the
  // settlement token (already USD-pegged, so no NGN conversion needed). Read from
  // platform_settings.x402_facilitator_fee_usd (getServiceRules(), below) rather than
  // hardcoded — neither Celo's facilitator nor Base's CDP facilitator exposes a live pricing
  // endpoint (checked: /verify, /settle, /supported, /health is the complete documented list,
  // nothing pricing-related), so there's no way to fetch this automatically; an operator
  // updates the row instead of this file if either facilitator's rate changes. Charged
  // uniformly regardless of chain — Celo's facilitator always charges this from the prepaid
  // balance, Coinbase's CDP facilitator on Base is free for the first 1,000 tx/month then the
  // same rate — so the payer never sees this line item vary chain-to-chain for a reason
  // unrelated to what they're doing.
  const vendAmount = Number.isFinite(requestedNaira) && requestedNaira > 0 ? requestedNaira : null;
  // ⚡ CBN STAMP DUTY — ₦50 fixed, mandated on electronic transfers of ₦10,000 and above. See
  // /api/pay's identical comment — same rule, tracked in stamp_duty_ngn, never shown to the user.
  const stampDutyNgn = (serviceCategory === 'BANK' && vendAmount !== null && vendAmount >= 10000) ? 50 : 0;

  // 🪪 OUTSIDE-AGENT TERMS (src/lib/agentPolicy.ts): what this caller gets is decided by whether its
  // request carries a Self Agent ID the registry confirms. Verified agents can get campaign
  // discounts, no facilitator fee, higher caps and bank transfers, each behind its own admin switch.
  const terms = agentTerms(currentSelfAgent(), await getAgentPolicy());
  const isBank = String(serviceCategory || '').toUpperCase() === 'BANK';
  // A verified agent's bank transfer goes to the bank payout queue (src/lib/bankPayouts.ts).
  const manualBank = isBank && terms.verified && terms.bankAllowed;
  if (isBank && !manualBank && vendAmount !== null) {
    return NextResponse.json({
      x402Version: X402_RESPONSE_VERSION, success: false, errorCode: 'SELF_AGENT_REQUIRED', retryable: false,
      error: 'Bank transfers are available to agents with a verified Self Agent ID: sign the request with your Self agent key (x-self-agent-* headers). See docs.abapays.com → Self Agent ID. Nothing was charged.',
    }, { status: 403 });
  }
  // A verified agent's naira sent as cNGN straight to a wallet: converted on Textile FX and delivered
  // on chain (src/lib/cngnPayout.ts), when the operator has switched it on.
  // AbaPay's own example phone numbers are refused before anything is signed: agents copy examples,
  // and airtime/data numbers can't be verified before payment (src/lib/examplePhone.ts).
  {
    const cat = String(serviceCategory || '').toUpperCase();
    if ((cat === 'AIRTIME' || cat === 'DATA') && vendAmount !== null && (isExamplePhone(billersCode) || isExamplePhone(phone))) {
      return NextResponse.json({ x402Version: X402_RESPONSE_VERSION, success: false, retryable: false, errorCode: 'EXAMPLE_NUMBER', error: EXAMPLE_PHONE_MESSAGE }, { status: 400 });
    }
  }
  const isCngn = String(serviceCategory || '').toUpperCase() === 'CNGN';
  const cngnOrder = isCngn && terms.verified && (await cngnPayoutAvailable());
  if (isCngn && !cngnOrder && vendAmount !== null) {
    return NextResponse.json({
      x402Version: X402_RESPONSE_VERSION, success: false, retryable: false,
      errorCode: terms.verified ? 'CNGN_UNAVAILABLE' : 'SELF_AGENT_REQUIRED',
      error: terms.verified
        ? 'cNGN transfers are switched off right now. Nothing was charged.'
        : 'cNGN transfers are available to agents with a verified Self Agent ID: sign the request with your Self agent key (x-self-agent-* headers). See docs.abapays.com → Self Agent ID. Nothing was charged.',
    }, { status: 403 });
  }
  if (cngnOrder && vendAmount !== null && !/^0x[0-9a-fA-F]{40}$/.test(String(billersCode || ''))) {
    return NextResponse.json({
      x402Version: X402_RESPONSE_VERSION, success: false, retryable: false, errorCode: 'MISSING_BILL_DETAILS',
      error: "A cNGN transfer needs billersCode set to the recipient wallet's 0x address on Celo. Nothing was charged.",
    }, { status: 400 });
  }
  let bankName: string | null = null;
  let bankAccountName: string | null = null;
  const vtRequestId = getStrictRequestId();

  // ⚡ CHAIN ROUTING — Celo (Celo facilitator) vs Base (Coinbase CDP facilitator). Base is
  // inert unless CDP creds + the Base vault address are configured; when unconfigured we fall
  // back to Celo so the route always behaves EXACTLY as before for the live Celo flow. The
  // client signals its chain via `blockchain` (same field the contract-call path uses).
  // Normalize once — the frontend sends the viem chain NAME ("Base", "Base Sepolia", "Celo"),
  // so match on a substring rather than an exact 'BASE'.
  //
  // 🔴 AN UNSPECIFIED CHAIN NOW MEANS THE APP'S DEFAULT, NOT CELO. This read `includes('BASE')`,
  // so ANY request without a `blockchain` — every discovery crawler probe, which sends no body
  // at all — was answered with a CELO challenge. Confirmed against Coinbase's own validator
  // (POST /platform/v2/x402/validate), which failed us on exactly that:
  //
  //   FAIL  accepts[0].network: Network "eip155:42220" is not supported
  //   FAIL  accepts[0].asset:   Asset "0xceba93…" is not USDC
  //
  // CDP's catalog only indexes the chains its facilitator settles, so while a bare probe
  // advertised Celo the Base route could never be listed no matter how many payments settled.
  // A request that NAMES a chain is still honoured exactly as before — only the "didn't say"
  // case moves, and it moves to the chain the app itself defaults to.
  //
  // ⚡ CELO IS THE AGENT DEFAULT (AGENT_DEFAULT_CHAIN). This endpoint is agent-facing, so a
  // caller that names no chain — a crawler's probe, a generic x402 client, Celo's `buy` CLI —
  // is answered on Celo, with Base offered after it (see `challengeAccepts` below). Between
  // 2026-08-21 and this change the default followed the consumer app's (Base).
  //
  // A paid retry that names no chain settles on the chain it SIGNED for: a generic client picks
  // an entry from the challenge without ever sending `blockchain`, and the payment header says
  // which one it picked.
  const signed = !blockchain || !tokenSymbol ? signedInHeader(req) : { chain: null, asset: null };
  const requestedChain: ChainKey = blockchain
    ? (String(blockchain).toUpperCase().includes('BASE') ? 'BASE' : 'CELO')
    : signed.chain ?? AGENT_DEFAULT_CHAIN;
  const chainCfg = (await chainConfigFor(requestedChain, isMainnet)) || (await chainConfigFor('CELO', isMainnet));
  if (!chainCfg) {
    return NextResponse.json({ success: false, status: 'FAILED_VENDING', message: 'This payment method is temporarily unavailable.' }, { status: 500 });
  }
  const chainKey = chainCfg.chainKey;

  const explorerBase = chainCfg.explorerBase;

  // Resolve which token to actually challenge/settle for. Falls back to USDC whenever the
  // request doesn't specify a supported one (a bare probe, or a real request naming an
  // unsupported token like USDm, or USD₮ on Base which has no EIP-3009) — this is deliberate:
  // the 402 challenge must always fire regardless of what the client asked for (see the
  // "validation must never run before the payment challenge" note above), and the challenge's
  // own `asset`/`extra` fields are what actually govern what the client signs.
  // A paid retry that names no token settles in the token it signed (v2 headers carry its address).
  const signedTokenSymbol = !tokenSymbol && signed.asset
    ? Object.keys(chainCfg.domains).find((sym) => resolveTokenOnChain(sym, chainKey, isMainnet)?.address.toLowerCase() === signed.asset) ?? null
    : null;
  const requestedTokenSymbol: string = tokenSymbol && chainCfg.domains[tokenSymbol] ? tokenSymbol : signedTokenSymbol ?? 'USDC';
  const tokenDomain = chainCfg.domains[requestedTokenSymbol];
  const usdc = resolveTokenOnChain(requestedTokenSymbol, chainKey, isMainnet);
  if (!usdc) {
    return NextResponse.json({ success: false, status: 'FAILED_VENDING', message: `${requestedTokenSymbol} is not configured for this network.` }, { status: 500 });
  }

  const payTo = chainCfg.payTo;
  if (!payTo) {
    return NextResponse.json({ success: false, status: 'FAILED_VENDING', message: 'Vault address not configured.' }, { status: 500 });
  }

  // 1. RATE — the same server-side source of truth /api/pay uses. Unlike the contract
  // path, we don't need to verify a client-claimed amount against calldata: WE set the
  // price passed to the facilitator below, so the payer can only pay exactly what we ask.
  // Falls back to a nominal minimum when there's no real bill amount to price (a probe,
  // or a malformed request) — that request just never has enough detail to vend anything.
  //
  // ⚡ LATENCY: this challenge must round-trip to our server BEFORE the wallet can even be
  // prompted to sign (x402 is challenge-response by design — the client has no way to know
  // the exact amount/domain to sign until we tell it), unlike the contract-call path, which
  // builds everything client-side and can invoke the wallet immediately with no server call
  // at all first. That structural gap can't be closed, but the query that dominates THIS
  // round-trip can be — getServiceRules() (src/lib/serviceRules.ts) is a 30s-cached read of
  // the exact same platform_settings row every other route already shares, instead of this
  // route running its own uncached query on every single challenge/settle call.
  let requiredWei: bigint;
  let requiredCrypto: number;
  let baseRate = 1500; // fallback only ever used when vendAmount is null (no real bill to price)
  let discountNgn = 0;
  let discountCampaignId: string | null = null;
  let discountPhone: string | null = null;
  if (vendAmount !== null) {
    const rules = await getServiceRules();
    baseRate = rules.exchangeRate;
    // x402 is the AGENT rail: AbaPay's own app pays by contract call (src/app/page.tsx) since
    // 2026-11-20. Every caller pays the published price, facilitator fee included, unless it is a
    // verified agent and the operator has switched that perk on. A claim to be the web app counts
    // for nothing. Discounts use the same engine and caps as the web app, recorded on the row.
    if (terms.discounts && !isBank && !isCngn) {
      const discountServiceKey = String(serviceCategory || '').toUpperCase().startsWith('INTL') ? 'INTERNATIONAL' : serviceCategory;
      const active = await getActiveDiscountForService(discountServiceKey || null);
      const d = await computeDiscountNgn(vendAmount, active, wallet_address, billersCode || phone || 'N/A');
      if (d.discountNgn > 0) { discountNgn = d.discountNgn; discountCampaignId = active?.id || null; discountPhone = d.discountPhone; }
    }
    requiredCrypto = (vendAmount + serviceFee + stampDutyNgn - discountNgn) / baseRate + (terms.feeWaived ? 0 : rules.x402FacilitatorFeeUsd);
    requiredWei = BigInt(Math.round(requiredCrypto * 10 ** usdc.decimals));
  } else {
    requiredCrypto = Number(FALLBACK_MIN_USDC);
    requiredWei = BigInt(Math.round(requiredCrypto * 10 ** usdc.decimals));
  }

  // The x402 payment header the client signs and retries with. thirdweb's client-side
  // useFetchWithPayment (already wired in the main app) reads the challenge from the
  // response BODY when there's no PAYMENT-REQUIRED header — see fetchWithPayment.js — so
  // building a plain v1-style body here works for both our own app AND generic scanners.
  const paymentHeader = req.headers.get('x-payment') || req.headers.get('payment-signature');

  const resourceUrl = req.url;
  const caip2Network = chainCfg.caip2;

  // ⚡ BAZAAR DISCOVERY — WHAT MAKES THIS ENDPOINT FINDABLE BY AGENTS.
  //
  // Coinbase's Bazaar is one of the catalogs agent wallets search for x402 services, and
  // there is no submission form: CDP indexes a resource the first time a real payment
  // SETTLES through its facilitator for that URL, and only if the settled PaymentRequirements
  // carries this block.
  //
  // The shape is not guessed. It is what CDP's own validator
  // (POST /platform/v2/x402/validate) demands — it names each missing path individually,
  // `bazaar.info`, `bazaar.info.input.type`, `bazaar.info.input.method`, `bazaar.schema`
  // required, `bazaar.info.output.example` advisory — and it matches the blocks live
  // listings publish today (read back from GET /platform/v2/x402/discovery/resources).
  //
  // The description is written for an AGENT deciding whether this service does what its
  // user asked, which is also how the catalog ranks quality: a bare endpoint name scores
  // nothing. Say the country, the services, the currency and the settlement asset.
  //
  // 🔴 DEFINED HERE, NOT INLINE ON THE 402 CHALLENGE BELOW — attaching it only to the
  // buyer-facing challenge was the actual reason CDP never catalogued this route despite
  // real settlements. Per x402-foundation/x402#2112 (multiple independently-confirmed
  // reproductions, most recently a controlled test against CDP's own /verify error output
  // changing shape once this landed on the right object): CDP validates and catalogs the
  // extension it finds on the `paymentRequirements` object POSTed to `/verify` and
  // `/settle` — a *separate* object from the 402 body, built fresh at settle time below
  // (see `settleRequirements` / `facilitatorPaymentRequirements`). A declaration that only
  // exists on the challenge is invisible to that call no matter how it's worded. Building
  // it once here and spreading `acceptEntry` into both the challenge's `accepts[0]` AND the
  // settle-time requirements is what makes the same object reach both places.
  const bazaarExtension = {
    bazaar: {
      info: {
        input: {
          type: 'http',
          // 🔴 WAS 'POST' — WHICH IS TRUE, BUT NOT WHAT ANY DISCOVERY CRAWLER ACTUALLY USES.
          //
          // CDP's own /validate probes this endpoint with GET and reported a REQUIRED
          // failure: "declares method POST but was probed with GET". This route exports
          // BOTH `GET` and `POST` (route.ts) — both call the identical handler — so GET was
          // never wrong to probe with; the metadata just claimed a method nothing discovers
          // it by. That mismatch is why `valid` stayed false even after a real settlement:
          // one required check failing keeps the resource out of the catalog regardless of
          // how many payments have gone through.
          method: 'GET',
          discoverable: true,
          body: {
            type: 'object',
            required: ['serviceID', 'amount'],
            properties: {
              serviceID: { type: 'string', description: 'Biller code, e.g. "mtn", "ikeja-electric", "dstv".' },
              serviceCategory: { type: 'string', enum: ['AIRTIME', 'DATA', 'ELECTRICITY', 'CABLE', 'EDUCATION', 'INTERNATIONAL'], description: 'Which kind of bill is being paid.' },
              amount: { type: 'number', description: 'Face value of the bill in Nigerian Naira (NGN).' },
              phone: { type: 'string', description: 'Recipient phone number for airtime, data, or the delivery receipt.' },
              billersCode: { type: 'string', description: 'Meter number, smartcard number, or account identifier for the biller.' },
              variation_code: { type: 'string', description: 'Plan code for DATA, CABLE and EDUCATION — obtained from the provider catalogue.' },
            },
          },
          // ⚡ THE PARAMETER PATH THAT MATCHES THE DECLARED METHOD.
          //
          // Declaring GET while describing only a JSON body was a contract nothing could
          // actually call — a GET has no body to put those fields in. The indexed listings
          // that DO work publish both (the live catalogue entry we read back from
          // /discovery/resources declares `body`, `queryParams` and `method: GET` together),
          // and the handler now reads query params as a fallback to match. Same fields, same
          // meanings — this is the GET-shaped way to send them, not a second API.
          queryParams: {
            type: 'object',
            required: ['serviceID', 'amount'],
            properties: {
              serviceID: { type: 'string', description: 'Biller code, e.g. "mtn", "ikeja-electric", "dstv".' },
              serviceCategory: { type: 'string', enum: ['AIRTIME', 'DATA', 'ELECTRICITY', 'CABLE', 'EDUCATION', 'INTERNATIONAL'], description: 'Which kind of bill is being paid.' },
              amount: { type: 'number', description: 'Face value of the bill in Nigerian Naira (NGN).' },
              phone: { type: 'string', description: 'Recipient phone number for airtime, data, or the delivery receipt.' },
              billersCode: { type: 'string', description: 'Meter number, smartcard number, or account identifier for the biller.' },
              variation_code: { type: 'string', description: 'Plan code for DATA, CABLE and EDUCATION — obtained from the provider catalogue.' },
            },
          },
        },
        output: {
          type: 'json',
          example: {
            success: true,
            status: 'SUCCESS',
            message: 'Airtime purchase successful',
            tx_hash: '0xe1f5043ae4250e570dcdedfd0944b1f5b230b51d78046019c6e1ad711f786e64',
            request_id: '2026082109476tc53yp30jk3',
            amount_naira: 1000,
            token_used: 'USDC',
          },
        },
      },
      schema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          input: {
            type: 'object',
            properties: {
              body: {
                type: 'object',
                required: ['serviceID', 'amount'],
                properties: {
                  serviceID: { type: 'string' },
                  serviceCategory: { type: 'string' },
                  amount: { type: 'number' },
                  phone: { type: 'string' },
                  billersCode: { type: 'string' },
                  variation_code: { type: 'string' },
                },
              },
              // Mirrors the `queryParams` block in `info.input` above — the schema and the
              // info block describing DIFFERENT shapes is itself a validation failure.
              queryParams: {
                type: 'object',
                required: ['serviceID', 'amount'],
                properties: {
                  serviceID: { type: 'string' },
                  serviceCategory: { type: 'string' },
                  amount: { type: 'number' },
                  phone: { type: 'string' },
                  billersCode: { type: 'string' },
                  variation_code: { type: 'string' },
                },
              },
              method: { type: 'string', enum: ['GET'] },
            },
          },
          output: {
            type: 'object',
            properties: {
              example: {
                type: 'object',
                properties: {
                  success: { type: 'boolean' },
                  status: { type: 'string' },
                  tx_hash: { type: 'string' },
                  request_id: { type: 'string' },
                },
              },
            },
          },
        },
      },
    },
  };

  // Field set is deliberately a superset of both x402 v1 and v2 PaymentRequirements:
  // `maxAmountRequired`/`resource`/`description`/`mimeType` are what thirdweb's client
  // (node_modules/thirdweb/src/x402/schemas.ts — extends the OLD x402/types package's
  // flat schema) requires per-entry to parse and sign; `amount` is the v2 field name
  // x402scan's validator checks for. Extra fields are simply ignored by whichever side
  // doesn't look for them — verified thirdweb only reads `body.accepts[]` and doesn't
  // validate unknown top-level keys.
  //
  // ⚡ `extensions` LIVES HERE, NOT BOLTED ON SEPARATELY AT SETTLE TIME — see the comment on
  // `bazaarExtension` above. Every downstream requirements object (`accepts[0]` on the
  // challenge, `settleRequirements`, `facilitatorPaymentRequirements`) is built by spreading
  // `acceptEntry`, so putting it here once is what gets it onto all three.
  const acceptEntry = {
    scheme: 'exact',
    network: caip2Network,
    amount: requiredWei.toString(),
    maxAmountRequired: requiredWei.toString(),
    resource: resourceUrl,
    description: `AbaPay ${network || serviceCategory || 'bill'} payment`,
    mimeType: 'application/json',
    payTo,
    maxTimeoutSeconds: 86400,
    asset: usdc.address,
    extra: { name: tokenDomain.name, version: tokenDomain.version, primaryType: 'TransferWithAuthorization' },
    extensions: bazaarExtension,
  };

  // ⚡ ONE CHALLENGE, EVERY WAY TO PAY, WHEN THE CALLER NAMED NO CHAIN. The default chain (Celo)
  // leads with each of its stablecoins — USDC, USD₮, USA₮, each under its own EIP-712 domain —
  // and Base USDC follows when Base is configured. A client signs whichever entry its wallet can
  // pay; the paid retry settles on that chain and token (`signed` above). A caller that names a
  // chain (and token) gets exactly that one entry, as before.
  const entryFor = (cfg: X402ChainConfig, symbol: string) => {
    const token = resolveTokenOnChain(symbol, cfg.chainKey, isMainnet);
    const domain = cfg.domains[symbol];
    if (!token || !domain || !cfg.payTo) return null;
    const wei = BigInt(Math.round(requiredCrypto * 10 ** token.decimals)).toString();
    return {
      ...acceptEntry,
      network: cfg.caip2, amount: wei, maxAmountRequired: wei, payTo: cfg.payTo, asset: token.address,
      extra: { name: domain.name, version: domain.version, primaryType: 'TransferWithAuthorization' },
    };
  };
  const challengeAccepts: (typeof acceptEntry)[] = [acceptEntry];
  if (!blockchain) {
    for (const symbol of Object.keys(chainCfg.domains)) {
      if (symbol === requestedTokenSymbol) continue;
      const e = entryFor(chainCfg, symbol);
      if (e) challengeAccepts.push(e);
    }
    const other = await chainConfigFor(chainKey === 'CELO' ? 'BASE' : 'CELO', isMainnet);
    if (other) {
      for (const symbol of Object.keys(other.domains)) {
        const e = entryFor(other, symbol);
        if (e) challengeAccepts.push(e);
      }
    }
  }

  if (!paymentHeader) {
    // No payment attempted yet — issue the challenge. Traced x402scan's actual crawler
    // (@agentcash/discovery, the npm package it probes with — see node_modules-free repo
    // read at github.com/Merit-Systems/x402scan): its probe only recognizes a v2 challenge
    // via the `payment-required` RESPONSE HEADER (base64 JSON, x402Version must be exactly
    // 2 — see parsePaymentRequiredBody2 in the package). A v2 challenge in the JSON BODY is
    // explicitly rejected at the probe stage (parsePaymentRequiredBody requires the body's
    // x402Version to be exactly 1, since it's only consulted when no header is present) —
    // that mismatch is what caused "No valid x402 response found". So: header carries v2
    // (for x402scan). The BODY carries the same offers and also declares v2
    // (X402_RESPONSE_VERSION): it used to say 1 while its networks were CAIP-2 ("eip155:42220"),
    // the v2 form, so v1 clients couldn't recognise the Celo offers (celo-org/buy-skill#58).
    // x402scan only reads the body when the header is absent, so it is unaffected.
    // thirdweb's own client (fetchWithPayment.ts) checks the header FIRST and falls back to
    // body only if absent, and its per-entry schema (maxAmountRequired etc.) doesn't change
    // with version — so this doesn't affect our own app's real payment flow either way.
    const v2Challenge = {
      x402Version: 2,
      error: 'Payment required',
      resource: {
        url: resourceUrl, description: acceptEntry.description, mimeType: acceptEntry.mimeType,
        // ⚡ OPTIONAL, PER x402's OWN "Service Metadata" SPEC — worth setting now that a resource
        // can actually be found: these are what a Bazaar SEARCH result shows, separately from
        // being catalogued at all. All three are soft-dropped individually on a validation
        // failure per the spec, so a mistake here costs nothing beyond that one field being
        // silently absent — never the listing itself.
        serviceName: 'AbaPay', // ≤32 printable-ASCII chars per spec; well under
        tags: ['bills', 'airtime', 'utility', 'nigeria', 'payments'], // ≤5 tags, each ≤32 chars
        // 🔴 www, NOT THE APEX. `abapays.com` 307-redirects to `www.abapays.com` (Vercel domain
        // config), so the apex URL this used to carry was a redirect, not an image. Service
        // metadata is soft-dropped FIELD BY FIELD on a validation failure, so the cost was a
        // silently missing icon rather than a lost listing — which is exactly why it survived
        // this long unnoticed. `resource.url` never had the problem: it comes from `req.url`,
        // so it already self-reports whichever host actually served the request.
        iconUrl: 'https://www.abapays.com/logo.png',
      },
      // 🔴 THE HEADER CARRIES THE BAZAAR BLOCK ONCE, AT THE TOP LEVEL (where x402 v2 puts
      // `extensions`), NOT ON EVERY OFFER. With four offers each carrying its own ~2.8 KB copy the
      // header reached ~21.7 KB base64, over Node's 16 KB response-header limit: Node's fetch
      // (undici) threw UND_ERR_HEADERS_OVERFLOW before any client — abapay-sdk included — could
      // read the price. Settlement is unaffected: `settleRequirements` is built from
      // `acceptEntry`, which still carries the block CDP catalogues from.
      accepts: challengeAccepts.map((offer) => Object.fromEntries(Object.entries(offer).filter(([k]) => k !== 'extensions'))),
      // Same object `acceptEntry.extensions` carries into settle — see `bazaarExtension`
      // above for what this declares and why it can no longer live only here.
      extensions: acceptEntry.extensions,
    };
    const challengeBody = {
      x402Version: X402_RESPONSE_VERSION,
      error: 'Payment required',
      accepts: challengeAccepts,
      // ⚡ NOT PART OF THE x402 SPEC — additive, ignored by any client that only reads the
      // fields it knows about. A wallet that can sign EIP-3009 but has no client driving the
      // challenge/sign/retry sequence itself has no way to act on a bare 402 — this points a
      // human stuck here at the already-guided, non-x402 flow instead of a dead end. Left off
      // v2Challenge (the header) since x402scan's crawler validates that one more strictly.
      hint: `This is a machine-to-machine x402 endpoint. If your wallet can sign but has no client that runs the challenge/sign/retry sequence, pay this bill instead at https://www.abapays.com — no x402 required there. Full x402 flow: https://docs.abapays.com`,
    };
    return NextResponse.json(challengeBody, {
      status: 402,
      headers: { 'payment-required': Buffer.from(JSON.stringify(v2Challenge)).toString('base64') },
    });
  }

  // ⚡ DUPLICATE ELECTRICITY GUARD — server-side, enforced, same check /api/pay's intent_only
  // branch, chat, MCP, and the scheduler all now share (src/lib/parity.ts). Placed here
  // deliberately: this is the last point BEFORE money moves — the facilitator's /settle call
  // right below is what actually pulls funds via the payer's signed EIP-3009 authorization.
  // A check placed after settling would be too late (money already moved) to do anything but
  // refund, same reasoning as the intent_only placement in /api/pay.
  if (serviceCategory === 'ELECTRICITY' && vendAmount !== null && wallet_address && billersCode) {
    const dup = await isDuplicateElectricity(supabase, wallet_address, billersCode, vendAmount);
    if (dup) {
      return NextResponse.json({
        success: false,
        status: 'DUPLICATE',
        message: `You already paid ₦${vendAmount.toLocaleString()} to meter ${billersCode} today. If you really meant to pay again, wait a moment and try again, or contact support.`,
      }, { status: 409 });
    }
  }

  // 🔴 NOTHING THAT CAN'T BE VENDED MAY BE SETTLED. These two checks used to run AFTER the
  // facilitator had already moved the payer's money, and "fixed" the problem with a refund —
  // a round trip through the manual refund queue for a payment that should never have been
  // taken. Everything they need is known before settlement, so they run here now and nothing
  // moves:
  //   • no real bill (a generic x402 client that only echoed the challenge), or a request that
  //     named one chain while the route could only settle on another;
  //   • (below, once the authorization is decoded) a signer other than the wallet the request
  //     names.
  if (requestedChain !== chainKey || vendAmount === null || (!serviceID && !manualBank && !cngnOrder) || !billersCode || (manualBank && !variation_code)) {
    return NextResponse.json({
      x402Version: X402_RESPONSE_VERSION,
      error: requestedChain !== chainKey
        ? `x402 payments on ${requestedChain} are not available right now — nothing was charged.`
        : manualBank
          ? 'A bank transfer needs billersCode (the account number), variation_code (the bank code, from GET /api/monnify/banks) and amount — nothing was charged.'
          : 'This payment is missing bill details (serviceID, billersCode, amount) — nothing was charged.',
      errorCode: 'MISSING_BILL_DETAILS',
      retryable: false,
      accepts: [acceptEntry],
    }, { status: 400 });
  }

  // 🔐 SERVER-SIDE SERVICE GATE — the operator's kill switches and VTpass's live per-provider
  // limits (checkWebPayment, src/lib/serviceRules.ts). Runs only once a payment is attached, so
  // discovery crawlers still get their 402 challenge; and before settlement, so a switched-off
  // service is refused with nothing charged instead of settled and refunded.
  if (cngnOrder) {
    // No bill provider: the FX wallet's own limits apply when it converts (src/lib/cngnPayout.ts).
  } else if (manualBank) {
    // The account must resolve to a real name before anything is charged, so the transfer reaches the
    // right person and a typo costs the agent nothing.
    const named = await validateAccountRaw(String(billersCode), String(variation_code), 10_000);
    if (!named.result) {
      return NextResponse.json(
        { x402Version: X402_RESPONSE_VERSION, error: `That bank account could not be verified (${named.responseMessage}). Check the account number and bank code. Nothing was charged.`, errorCode: 'FAILED_VERIFICATION', retryable: named.responseCode === 'NETWORK_ERROR', accepts: [acceptEntry] },
        { status: 400 },
      );
    }
    bankAccountName = named.result.accountName;
    bankName = (await getBanks()).banks.find((b) => b.code === String(variation_code))?.name ?? null;
  } else {
    const cat = String(serviceCategory || '').toUpperCase();
    const gate = await checkWebPayment({
      serviceCategory, serviceID, amountNgn: vendAmount,
      isFixedPlan: ['INTERNET', 'DATA', 'CABLE', 'EDUCATION'].includes(cat) && !!variation_code && variation_code !== 'none',
    });
    if (!gate.allowed) {
      return NextResponse.json(
        { x402Version: X402_RESPONSE_VERSION, error: gate.reason, errorCode: gate.code, retryable: false, accepts: [acceptEntry] },
        { status: gate.code === 'AMOUNT_OUT_OF_RANGE' ? 400 : 409 },
      );
    }
  }

  // Outside-agent caps (src/lib/agentPolicy.ts): per order and per wallet per 24 hours, as the
  // operator set them; a verified agent may have higher ones, and its bank transfers have none.
  {
    const caps = await checkAgentCaps({ terms, wallet: wallet_address, amountNgn: vendAmount, isBank: manualBank || cngnOrder });
    if (!caps.allowed) {
      return NextResponse.json({ x402Version: X402_RESPONSE_VERSION, error: caps.reason, errorCode: caps.code, retryable: false, accepts: [acceptEntry] }, { status: 400 });
    }
  }

  // A payment header is present — decode it and forward it to Celo's facilitator to settle.
  // Their /settle endpoint does verify + settle in one call, and per their own docs only
  // successful settlements consume a credit, so there's no need for a separate /verify
  // pre-check here.
  //
  // The header is base64 JSON produced by thirdweb's client (see node_modules/thirdweb/src/x402/encode.ts
  // encodePayment / sign.ts preparePaymentHeader) in the FLAT shape:
  //   { x402Version, scheme, network, payload: { signature, authorization } }
  // thirdweb can only resolve a chain ID for signing from a CAIP-2 network string (e.g.
  // "eip155:42220") — it has no idea what "celo" means — so `acceptEntry.network` above must
  // stay CAIP-2 for the client to sign successfully. The challenge above declares
  // x402Version 2 (x402scan requires it), which thirdweb dutifully echoes back into
  // decodedPayload.x402Version — but Celo's facilitator's /supported endpoint (verified live
  // via curl) only lists these two exact (x402Version, scheme, network) combos:
  // {2, exact, eip155:42220} and {1, exact, celo}. thirdweb can only ever produce the FLAT
  // shape (never the fully-nested v2 PaymentPayload with resource/accepted/extensions), so
  // trusting its echoed "2" would tag a flat payload as v2 — untested against Celo's real v2
  // handler, and risky with real money. Instead we deliberately IGNORE decodedPayload's
  // version and force x402Version 1 + network 'celo' below — the exact combo already proven
  // to settle correctly on mainnet. This is safe: the EIP-712 signature was already made over
  // domain.chainId 42220 (derived from the CAIP-2 string at signing time), and none of
  // x402Version/scheme/network are part of the signed message — they're pure envelope
  // metadata, so relabeling them here doesn't touch the signature at all.
  //
  // BASE differs only in the envelope: Coinbase's CDP facilitator speaks x402Version 2 with
  // network 'base', and authenticates with a CDP Bearer JWT instead of an X-API-Key. Same
  // {paymentPayload, paymentRequirements} body shape. The exact version/network per chain come
  // from chainCfg — never hardcoded — so the Celo combo stays byte-identical.
  let settleResult: CeloSettleResponse;
  let settleRawText = '';
  let settleHttpStatus = 0;
  // What will ACTUALLY move: the amount the payer signed, which from here on replaces the
  // recomputed price everywhere it matters (the DB row, the vend, any refund). See below.
  let chargedCrypto = requiredCrypto;
  // The authorization the payer signed, hoisted out of the try so a FAILURE can still ask the
  // chain whether its nonce was spent. See authorizationWasConsumed below.
  let settledAuth: X402Authorization | null = null;
  // The payer's signature, hoisted for the same reason: a failed settlement can only be
  // replayed against the facilitator if the alert carries the signature it was made with.
  let settledSignature = "";
  // The signed value in base units — what the settlement's Transfer log must cover.
  let chargedWei: bigint = requiredWei;
  // The intent row written BEFORE the facilitator is called (see recordIntent below): its id,
  // and its placeholder tx_hash while it has no real one yet.
  let intentRowId: string | null = null;
  let intentKey = '';
  const intentRowFields = {
    service_category: serviceCategory || 'UNKNOWN', service_id: cngnOrder ? CNGN_SERVICE_ID : manualBank ? MANUAL_BANK_SERVICE_ID : (serviceID || 'UNKNOWN'),
    variation_code: meterType ?? variation_code, network: cngnOrder ? 'cNGN' : manualBank ? (bankName || `BANK ${variation_code}`) : (network || 'UNKNOWN'), blockchain: chainKey,
    account_number: billersCode || phone || 'N/A', phone: phone || null,
    amount_naira: vendAmount, fee_naira: serviceFee, stamp_duty_ngn: stampDutyNgn,
    customer_name: manualBank ? bankAccountName : (customer_name || null), customer_address: customer_address || null,
    discount_ngn: discountNgn, discount_campaign_id: discountCampaignId, discount_phone: discountPhone,
    self_agent_id: terms.selfAgentId, self_agent_address: terms.selfAgentAddress?.toLowerCase() ?? null,
    source_channel: 'AGENT', token_used: requestedTokenSymbol,
    meter_account_type: meter_account_type || null, customer_email: email || null,
    operator_id: operator_id || null, country_code: country_code || null, product_type_id: product_type_id || null,
    subscription_type: subscription_type || null,
    foreign_amount: foreignAmount || null, display_amount: displayAmount || null,
    payment_method: 'X402',
  };
  try {
    // The client's X-PAYMENT header, decoded. Structure is checked where each part is read.
    let decodedPayload: { payload?: { signature?: unknown; [k: string]: unknown }; signature?: unknown; [k: string]: unknown };
    try {
      decodedPayload = JSON.parse(Buffer.from(paymentHeader, 'base64').toString('utf-8'));
    } catch {
      return NextResponse.json({ x402Version: X402_RESPONSE_VERSION, error: 'Malformed X-PAYMENT header', accepts: [acceptEntry] }, { status: 402 });
    }

    // 🔴 x402 v2 PAYLOADS CARRY `scheme` INSIDE `accepted`, NOT AT THE TOP LEVEL.
    //
    // Our own app sends the flat v1 shape ({ x402Version, scheme, network, payload }). A generic
    // v2 client (the kind an agent-facing endpoint gets from directories and Celo's buy CLI) sends
    // { x402Version: 2, accepted: { scheme, network, asset, … }, payload }. We settle as v1 (see
    // settleX402Version), so a v2 payload went to the facilitator with no top-level scheme and was
    // refused "unsupported_scheme" after the payer had already signed. Normalize to v1 here:
    // lift scheme from `accepted` and drop the v2-only block.
    {
      const accepted = decodedPayload.accepted as { scheme?: unknown } | undefined;
      if (accepted && typeof accepted === 'object') {
        if (!decodedPayload.scheme) decodedPayload.scheme = typeof accepted.scheme === 'string' ? accepted.scheme : 'exact';
        delete decodedPayload.accepted;
      }
    }

    // 🔴 CHECK THE PAYLOAD BEFORE SPENDING A FACILITATOR ROUND-TRIP ON IT.
    //
    // An authorization that cannot settle comes back from the facilitator as
    // "unable to estimate gas" — a revert during simulation, with no clue which of EIP-3009's
    // several revert conditions caused it. That is the message that was reported on Base, and
    // it cost the payer a Telegram alert, a dead rail and two extra prompts on the fallback.
    // The conditions this can decide (expired window, a clock-skewed validAfter, an amount that
    // disagrees with what we are about to declare as required) are decided HERE, where each one
    // has a specific answer and a specific message. See src/lib/x402Settle.ts.
    const auth = readAuthorization(decodedPayload);
    settledAuth = auth; // kept for the on-chain "was this nonce spent?" check on failure
    settledSignature = typeof (decodedPayload?.payload?.signature ?? decodedPayload?.signature) === "string"
      ? String(decodedPayload?.payload?.signature ?? decodedPayload?.signature) : "";
    const authCheck = checkAuthorization({
      auth,
      payTo,
      requiredWei,
      nowSec: Math.floor(Date.now() / 1000),
    });

    if (!authCheck.ok) {
      console.error(`[Pay/x402] Authorization refused before settling (${chainKey}):`, authCheck.code, 'required:', requiredWei.toString(), 'signed:', auth?.value);
      // 🔴 AND IT IS ANNOUNCED. This gate refuses a payment BEFORE the facilitator is ever
      // called, so it produced no facilitator error, no database row and — until now — no alert:
      // a rejection whose only trace was a console line in the hosting platform's logs. That is
      // how a gate that was refusing the first attempt of EVERY payment went unattributed while
      // the payer simply signed a second time. Anything that turns a payer away belongs on the
      // same channel as everything else that costs them a prompt.
      sendTelegramAlert(
        `⚠️ *x402 AUTHORIZATION REFUSED BEFORE SETTLING (${chainKey})*\n\n` +
        `\`${authCheck.code}\` — the facilitator was never called, so nothing moved.\n\n` +
        `required \`${requiredWei.toString()}\` · signed \`${auth?.value ?? 'none'}\`\n` +
        `payer \`${auth?.from ?? 'unknown'}\` · retryable \`${authCheck.retryable}\``,
      ).catch(() => {});
      return NextResponse.json(
        // `retryable` is what the client reads to decide between re-signing once on this rail
        // and dropping to the contract call — see X402PaymentError.retryable. `accepts` carries
        // a CURRENT challenge, so a re-sign is made against today's price and a fresh window.
        { x402Version: X402_RESPONSE_VERSION, error: authCheck.message, errorCode: authCheck.code, retryable: authCheck.retryable, accepts: [acceptEntry] },
        { status: 402 },
      );
    }

    // 🔴 THE REQUIREMENTS MUST DECLARE WHAT WAS SIGNED, NOT WHAT WE RECOMPUTED.
    //
    // `acceptEntry` is rebuilt from scratch on the settle request, and its price comes from the
    // exchange rate — which is cached for 30 seconds and can therefore differ from the rate the
    // CHALLENGE was priced at, if the payer took a moment to approve. The facilitator receives
    // both the payload and the requirements and reconciles them; hand it a pair that disagrees
    // and it refuses, opaquely. checkAuthorization has already established that the signed value
    // covers this bill and is not wildly above it, so the signed value is the honest figure for
    // both — and the figure the user is actually charged, which is what gets recorded.
    chargedWei = authCheck.chargedWei;
    chargedCrypto = Number(chargedWei) / 10 ** usdc.decimals;

    // The second pre-settlement refusal (see MISSING_BILL_DETAILS above): the signer is not the
    // wallet this request names. Used to settle first and refund after (PAYER_MISMATCH).
    if (auth && wallet_address && auth.from.toLowerCase() !== String(wallet_address).toLowerCase()) {
      return NextResponse.json({
        x402Version: X402_RESPONSE_VERSION,
        error: 'This payment was signed by a different wallet than the one paying — nothing was charged.',
        errorCode: 'PAYER_MISMATCH',
        retryable: false,
        accepts: [acceptEntry],
      }, { status: 400 });
    }

    // A shortfall inside the tolerance band is settled rather than refused (see MAX_UNDERPAY_RATIO)
    // — but it is never silent. One is a rounding difference; one on EVERY payment is a pricing
    // bug between the challenge and the settle, and this is the line that makes that visible
    // instead of leaving it to be absorbed a few wei at a time.
    if (authCheck.shortfallWei && authCheck.shortfallWei > BigInt(0)) {
      console.warn(`[Pay/x402] Settled under the recomputed price (${chainKey}): required ${requiredWei.toString()}, signed ${chargedWei.toString()}, short by ${authCheck.shortfallWei.toString()}`);
      sendTelegramAlert(
        `ℹ️ *x402 SETTLED UNDER THE RECOMPUTED PRICE (${chainKey})*\n\n` +
        `Accepted inside tolerance — the payer signed the price they were quoted, and was charged exactly that. If this appears on every payment, the challenge and the settle are pricing the same bill differently.\n\n` +
        `required \`${requiredWei.toString()}\` · signed \`${chargedWei.toString()}\` · short \`${authCheck.shortfallWei.toString()}\``,
      ).catch(() => {});
    }
    const settleRequirements = { ...acceptEntry, amount: chargedWei.toString(), maxAmountRequired: chargedWei.toString() };

    // 🔴 RECOVER THE SIGNER BEFORE SPENDING A FACILITATOR ROUND-TRIP ON IT.
    //
    // A signature that does not recover to `from` makes transferWithAuthorization revert on
    // signature recovery, which makes gas estimation fail, which CDP reports as
    // "unable to estimate gas" / invalid_payload — a sentence it also uses for expiry, balance,
    // a spent nonce, a blacklisted address and a paused token. Reproduced exactly, byte for byte,
    // by sending CDP a well-formed authorization with a deliberately bad signature.
    //
    // EIP-712 is deterministic, so this is decidable here for nothing: rebuild the typed data,
    // recover, compare. When it fails we can name the address that actually signed instead of
    // handing the payer an estimation error and an alert nobody can act on.
    const signature = decodedPayload?.payload?.signature ?? decodedPayload?.signature;
    if (auth && typeof signature === 'string') {
      const typedData = transferAuthorizationTypedData({
        auth,
        chainId: Number(String(chainCfg.caip2).split(':')[1]),
        asset: usdc.address,
        domainName: tokenDomain.name,
        domainVersion: tokenDomain.version,
      });

      // 🔴 VALIDATE THE SIGNATURE THE WAY THE TOKEN WILL. THE ORDER IS THE WHOLE BUG.
      //
      // USDC (FiatTokenV2_2) checks signatures through SignatureChecker: when
      // `from.code.length > 0` it calls ERC-1271 `isValidSignature` on the account and NEVER
      // falls back to ecrecover. This code did the opposite — ecrecover first, 1271 only if that
      // failed — so a signature ecrecover accepts sailed through to the facilitator even when the
      // token would refuse it.
      //
      // Not hypothetical. The reported Base failures came from a wallet that is an EIP-7702
      // DELEGATED EOA on Base (code 0xef0100… → delegate 0x490aac77…) and a PLAIN EOA on Celo:
      //   • ecrecover recovers the payer perfectly — a real private key did sign it — so we passed
      //   • the token sees code, asks the delegate over 1271, is refused, and reverts with
      //     "FiatTokenV2: invalid signature" (confirmed by simulating the call on Base)
      //   • CDP surfaces that revert as "unable to estimate gas"
      // which is precisely why the SAME wallet always worked on Celo and kept failing on Base.
      //
      // Mirroring the token's order turns that into a precise local refusal: no facilitator
      // round-trip, no opaque alert, and the page falls back to the contract call — which a 7702
      // account signs and sends perfectly well, since only EIP-3009 consults 1271.
      // ⚡ THE ON-CHAIN CHECK IS THE AUTHORITY, BECAUSE IT IS THE ONE THE TOKEN PERFORMS.
      //
      // viem's public-client `verifyTypedData` already branches exactly as SignatureChecker does:
      // an account WITH code is asked over ERC-1271 (6492-aware), an account without is verified
      // by ecrecover. So it is asked FIRST and on its own, rather than being a fallback after an
      // offline ecrecover that the token would never have consulted.
      //
      // 🔴 THE EARLIER VERSION HAD A HOLE. It read eth_getCode itself and, if that call failed
      // for any reason, quietly set `payerHasCode = false` and accepted an offline ecrecover —
      // the precise combination that lets a delegated account's signature through to the
      // facilitator. An RPC hiccup should never widen what we accept.
      //
      // 🔴 A SECOND, DEEPER HOLE: viem's `verifyTypedData`/`verifyHash` (viem/actions) is NOT a
      // faithful stand-in for "what will SignatureChecker decide", even though it looks like one.
      // Read its source (verifyHash.js): when the ERC-1271/6492 call THROWS — which is exactly
      // what happens when `isValidSignature` answers anything other than the magic value —
      // it catches that and falls back to `recoverAddress` (plain ecrecover) on its own, wrapped
      // in a comment that says so outright: "Fallback attempt to verify the signature via ECDSA
      // recovery". That is precisely the fallback this whole check exists to NOT have for a
      // code-having account. So `verifyTypedDataOnChain` reported this exact payment's signature
      // as valid — confirmed live: it returned `true` for the payer above — while a RAW
      // `isValidSignature` call (no library, no fallback) against the same digest returns
      // `0xffffffff`, and simulating `transferWithAuthorization` itself reverts with
      // "FiatTokenV2: invalid signature". Three ways of asking the same question, and viem's own
      // convenience wrapper is the one that disagrees with the token — because it quietly widens
      // "invalid" back into "valid" the moment the delegate says no.
      //
      // The fix is to stop asking viem's wrapper the question at all and ask the token's own
      // check directly: `isValidSignature` via `readContract`, nothing upstream of it, no catch
      // that turns a refusal into ecrecover. A revert here (a delegate with no ERC-1271 at all)
      // is treated the same as an explicit `0xffffffff` — both mean the account will not vouch
      // for this signature, which is all `transferWithAuthorization` cares about either way.
      let payerHasCode = false;
      let signerOk = false;
      let onChainAnswered = false;
      // 🔎 TEMPORARY DIAGNOSTIC — see the matching note in page.tsx's processX402Payment.
      // Captured regardless of outcome so a refusal alert carries the exact digest and the
      // ERC-1271 call's own error (currently swallowed to `null` for the pass/fail decision,
      // which is correct there — a revert must mean "refused", same as an explicit 0xffffffff —
      // but throws away the *reason*, which is exactly what's missing to root-cause a refusal
      // that comes and goes on the same wallet).
      let debugDigest: string | undefined;
      let debugMagicError: string | undefined;
      let debugRevert: string | undefined;
      let authorizationAlreadyUsed = false;
      try {
        const publicClient = getPublicClient(chainKey);
        const code = await publicClient.getCode({ address: auth.from as `0x${string}` }).catch(() => undefined);
        payerHasCode = Boolean(code && code !== '0x');
        debugDigest = hashTypedData(typedData);

        // Kept purely as an observation for the alert — it is NO LONGER what decides. When the
        // simulation and this disagree, the simulation is right and this line is the evidence of
        // the disagreement, which is exactly how the false refusal above was caught.
        if (payerHasCode) {
          const magic = await publicClient.readContract({
            address: auth.from as `0x${string}`,
            abi: ERC1271_IS_VALID_SIGNATURE_ABI,
            functionName: 'isValidSignature',
            args: [debugDigest as `0x${string}`, signature as `0x${string}`],
          }).catch((err: unknown) => { debugMagicError = errorMessage(err); return null; });
          debugMagicError = debugMagicError ?? `returned ${magic}`;
        }

        // 🔴 THE AUTHORITATIVE CHECK: simulate the facilitator's own call against the token.
        // Matched to the overload CDP actually submits (0xe3ee160e, the v/r/s one) for a plain
        // 65-byte signature, and the `bytes` overload for anything longer — a smart account's
        // wrapped signature has no v/r/s to split and must go through as opaque bytes.
        const sigHex = signature as `0x${string}`;
        const sigBytes = (sigHex.length - 2) / 2;
        const simArgs = [
          auth.from as `0x${string}`, auth.to as `0x${string}`, BigInt(auth.value),
          BigInt(auth.validAfter), BigInt(auth.validBefore), auth.nonce as `0x${string}`,
        ] as const;
        try {
          if (sigBytes === 65) {
            await publicClient.simulateContract({
              address: usdc.address as `0x${string}`,
              abi: TRANSFER_WITH_AUTHORIZATION_VRS_ABI,
              functionName: 'transferWithAuthorization',
              args: [...simArgs, parseInt(sigHex.slice(130, 132), 16),
                     `0x${sigHex.slice(2, 66)}` as `0x${string}`, `0x${sigHex.slice(66, 130)}` as `0x${string}`],
              // transferWithAuthorization is permissionless — the submitter is irrelevant to
              // whether it reverts, so any sender simulates the facilitator faithfully.
              account: auth.from as `0x${string}`,
            });
          } else {
            await publicClient.simulateContract({
              address: usdc.address as `0x${string}`,
              abi: TRANSFER_WITH_AUTHORIZATION_BYTES_ABI,
              functionName: 'transferWithAuthorization',
              args: [...simArgs, sigHex],
              account: auth.from as `0x${string}`,
            });
          }
          signerOk = true;
        } catch (err) {
          const reason = errorMessage(err);
          debugRevert = reason;
          // ⚠️ "Already used" is NOT a bad signature and MUST NOT fall back — the money has
          // moved. Let the settle path and authorizationWasConsumed handle it as they already do,
          // rather than sending the payer to sign a second payment for a bill they just paid.
          //
          // Tether's EIP3009 says it as "TetherToken: auth invalid" (a bad signature is "TetherToken:
          // invalid signature"). 2026-10-16: an agent re-sent a USA₮ header that had just settled;
          // that revert was reported as a signature mismatch and the agent told "nothing was
          // charged". Wording differs per token, so when it matches nothing, ask the token itself.
          authorizationAlreadyUsed = /authorization is used|already (been )?used|nonce.{0,20}used|auth invalid/i.test(reason)
            || (await authorizationWasConsumed(chainKey, isMainnet, usdc.address, auth)) === true;
          signerOk = authorizationAlreadyUsed;
        }
        onChainAnswered = true;
      } catch {
        onChainAnswered = false;
      }

      if (!onChainAnswered) {
        // The chain could not be reached at all. Offline ecrecover is the only thing left, and it
        // is correct for a plain EOA — which is the overwhelming majority. Logged, because if a
        // delegated account slips through here the facilitator error will be the opaque one again
        // and this line is the only thing that will explain why.
        console.warn(`[Pay/x402] On-chain signature check unavailable (${chainKey}); falling back to ecrecover for`, auth.from);
        try {
          signerOk = await verifyTypedData({ ...typedData, address: auth.from as `0x${string}`, signature: signature as `0x${string}` });
        } catch { signerOk = false; }
      }

      if (!signerOk) {
        let recovered = 'unrecoverable';
        try { recovered = await recoverTypedDataAddress({ ...typedData, signature: signature as `0x${string}` }); } catch { /* keep the placeholder */ }

        console.error(`[Pay/x402] Signature does not authorise this payment (${chainKey}): claimed`, auth.from, 'recovered', recovered);
        // Two different faults land here and they deserve different words. A SMART/DELEGATED
        // account whose 1271 refuses the signature is not a mismatched signature — the key that
        // signed is the payer's, and ecrecover proves it; the ACCOUNT simply will not vouch for
        // it. Saying "didn't match your wallet" about that sends everyone hunting the wrong thing.
        // Full signature to the access-controlled server log only; Telegram gets a fingerprint
        // (see sigFingerprint: with the auth fields below it, the whole value is a usable
        // authorization).
        console.error(`[Pay/x402] refused signature (${chainKey}, nonce ${auth.nonce}):`, signature);
        // A synthetic probe (an all-zero signature, or a placeholder payer like 0x1111…1111) is
        // refused the same way but isn't worth a Telegram alert: no wallet signed anything.
        if (!isSyntheticX402Probe(String(auth.from), String(signature))) sendTelegramAlert(
          `⚠️ *x402 SIGNATURE REFUSED BY THE PAYER'S ACCOUNT (${chainKey})*\n\n` +
          (payerHasCode
            ? 'The account has CODE (smart account, or an EIP-7702 delegated EOA), so the token validates via ERC-1271 — and the account refused its own signature. ecrecover is not consulted for such accounts. Sent to the contract-call rail, which these accounts sign fine.'
            : 'Refused before the facilitator was called — this is what its "unable to estimate gas" actually meant.') + '\n\n' +
          `payer \`${auth.from}\`${payerHasCode ? ' · has code ⚠️' : ''}\n` +
          `ecrecover gives \`${recovered}\`\n` +
          `domain \`${tokenDomain.name}\` v\`${tokenDomain.version}\` · chainId \`${Number(String(chainCfg.caip2).split(':')[1])}\`\n` +
          `asset \`${usdc.address}\`` +
          `\n\n*why*\n` +
          // The token's own verdict, in its own words — this is what decided, not the 1271 read.
          `simulated \`transferWithAuthorization\` reverted:\n\`${(debugRevert || 'n/a').slice(0, 300)}\`\n\n` +
          `*diagnostic*\n` +
          `digest \`${debugDigest || 'n/a'}\`\n` +
          `signature \`${sigFingerprint(signature)}\` (full value in the server log)\n` +
          `erc-1271 (observation only) \`${debugMagicError || 'n/a'}\`\n` +
          `auth \`${JSON.stringify({ value: String(auth.value), validAfter: String(auth.validAfter), validBefore: String(auth.validBefore), nonce: auth.nonce, to: auth.to })}\`\n` +
          `client \`${JSON.stringify(body?._clientDiag || 'not sent')}\``,
        ).catch(() => {});

        return NextResponse.json(
          {
            x402Version: X402_RESPONSE_VERSION,
            error: payerHasCode
              ? "Your wallet's smart-account mode can't authorise this fast payment, so nothing was charged. Switching to the standard payment — approve once more."
              : "That payment approval didn't match your wallet, so nothing was charged. Please try again.",
            errorCode: payerHasCode ? 'SMART_ACCOUNT_UNSUPPORTED' : 'SIGNATURE_MISMATCH',
            // Not retryable on this rail either way: signing again from the same wallet over the
            // same domain reproduces it exactly. The contract call is the honest next step.
            retryable: false,
            accepts: [acceptEntry],
          },
          { status: 402 },
        );
      }
    }

    // 🔐 RECORD THE PAYMENT BEFORE ANY MONEY MOVES (ABAPAY_FULL_AUDIT.md P-3).
    //
    // This row used to be written only after the facilitator had settled — unchecked. A failed
    // insert, or the function dying between the facilitator's reply and the insert, left the
    // payer's money in the vault with no row, no vend, no refund, and a reply claiming it was
    // "already being processed". Now: no row, no settlement.
    //
    // Keyed by (payer, authorization nonce) — the thing that makes an EIP-3009 payment unique —
    // so the SAME signed header submitted twice (a client retry, a race) finds the first row and
    // is answered from it instead of being settled again. If this request dies at any point
    // after here, src/lib/reconcileX402.ts finishes or expires the intent by asking the token
    // whether the authorization was spent.
    if (!auth) {
      return NextResponse.json({ x402Version: X402_RESPONSE_VERSION, error: 'The payment authorization was incomplete.', retryable: false, accepts: [acceptEntry] }, { status: 402 });
    }
    const payerLower = auth.from.toLowerCase();
    const nonceLower = auth.nonce.toLowerCase();

    const { data: priorIntent } = await supabase.from('transactions')
      .select('id, status, tx_hash')
      .eq('x402_payer', payerLower).eq('x402_nonce', nonceLower)
      .maybeSingle();
    if (priorIntent) {
      console.warn(`[Pay/x402] Authorization already recorded (${chainKey}) — answering from the existing row, not settling again:`, priorIntent.status);
      return NextResponse.json(
        priorIntent.status === 'SUCCESS'
          ? { success: true, status: 'SUCCESS', tx_hash: String(priorIntent.tx_hash).startsWith('0x') ? priorIntent.tx_hash : undefined }
          : { success: false, status: 'TIMEOUT', message: 'This payment is already being processed — check History shortly. Do not pay again.' },
      );
    }

    intentKey = x402IntentKey(chainKey, payerLower, nonceLower);
    const validBeforeSec = Number(auth.validBefore);
    const { data: intentRow, error: intentError } = await supabase.from('transactions').insert({
      ...intentRowFields,
      tx_hash: intentKey, request_id: vtRequestId, status: 'PENDING',
      amount_usdt: chargedCrypto, wallet_address: payerLower,
      x402_payer: payerLower, x402_nonce: nonceLower,
      x402_valid_before: Number.isFinite(validBeforeSec) ? new Date(validBeforeSec * 1000).toISOString() : null,
    }).select('id').single();

    if (intentError || !intentRow) {
      if (intentError?.code === '23505') {
        // Lost a race with a concurrent submission of this same authorization.
        return NextResponse.json({ success: false, status: 'TIMEOUT', message: 'This payment is already being processed — check History shortly. Do not pay again.' });
      }
      console.error(`[Pay/x402] Could not record the payment intent (${chainKey}) — refusing to settle:`, intentError?.message);
      sendTelegramAlert(
        `🚨 *x402 INTENT WRITE FAILED (${chainKey})*\n\nCouldn't record the payment before settling, so it was NOT settled — nothing moved.\n\n` +
        `payer \`${auth.from}\` · ${requestedTokenSymbol} ${chargedCrypto.toFixed(4)}\n🛑 ${intentError?.message || 'no row returned'}`,
      ).catch(() => {});
      return NextResponse.json(
        // Retryable: nothing was sent to the facilitator, so a fresh signature cannot double-pay.
        { x402Version: X402_RESPONSE_VERSION, error: "Couldn't start this payment — nothing was charged. Please try again.", retryable: true, accepts: [acceptEntry] },
        { status: 503 },
      );
    }
    intentRowId = intentRow.id;
    metric('payment_intents_total', 1, { rail: 'x402', chain: chainKey });
    // Which agent is paying, for the admin ledger only (src/lib/payerIdentity.ts). After the response.
    recordPayerAfterResponse(intentRow.id, payerLower, clientInfoFromRequest(req, body?._clientDiag));

    // ⚡ `resource` ON THE PAYLOAD, NOT ONLY ON THE REQUIREMENTS.
    //
    // `decodedPayload` is what the CLIENT sent us. `resourceUrl` is added here as a courtesy
    // since it costs nothing and some facilitator implementations key on it directly — it does
    // NOT, on its own, explain why this resource never got catalogued; see the note just below.
    //
    // 🔴 THE ACTUAL MECHANISM, PER x402's OWN DOCUMENTED SPEC (x402.gitbook.io/x402 →
    // "Troubleshooting catalog visibility"): cataloging happens when a facilitator processes a
    // PaymentPayload that includes the ECHOED bazaar extension — the same block the challenge
    // advertised, sent BACK by the client at settle time. A server-side declaration alone
    // catalogs nothing if no paying client echoes it. x402Pay.ts never read the challenge's
    // `extensions` field at all until now (see parseX402Challenge), so `decodedPayload.extensions`
    // was always undefined here — every settlement forwarded a payload with nothing to catalog,
    // no matter how correct the challenge's own declaration was. The spread below now carries
    // whatever the client echoed straight through to CDP; nothing else needed to change here.
    const facilitatorPaymentRequirements = { ...settleRequirements, network: chainCfg.settleNetworkName };
    // v2 (Celo, when switched on): the full v2 PaymentPayload — the route as resource.url, the
    // requirements as `accepted`, the payer's signed authorization as `payload`, and the bazaar
    // block if the client echoed it. Only the envelope changes; the signed authorization is the same.
    const facilitatorPaymentPayload = chainCfg.settleX402Version === 2
      ? {
          x402Version: 2,
          resource: { url: resourceUrl, description: acceptEntry.description, mimeType: acceptEntry.mimeType },
          accepted: facilitatorPaymentRequirements,
          payload: decodedPayload.payload,
          ...(decodedPayload.extensions ? { extensions: decodedPayload.extensions } : {}),
        }
      : { ...decodedPayload, resource: resourceUrl, x402Version: chainCfg.settleX402Version, network: chainCfg.settleNetworkName };

    const authHeaders = await chainCfg.authFor(CDP_FACILITATOR_SETTLE_PATH);
    if (!authHeaders) {
      return NextResponse.json({ success: false, status: 'FAILED_VENDING', message: 'This payment method is temporarily unavailable on this network.' }, { status: 500 });
    }

    // ⚡ ONE SILENT RETRY, AND ONLY WHERE IT CANNOT POSSIBLY COST MONEY.
    //
    // 🔴 THE REPORT THIS ANSWERS: "it fails and switches to the contract call, but if I cancel
    // and retry the same x402 it goes through." The facilitator refused with
    // `unable to estimate gas` — a simulation that reverted against state it could not read —
    // and the identical payload settled moments later. That second attempt is one the SERVER can
    // make, without the user's wallet being asked anything at all.
    //
    // Safe by construction, and the reason is EIP-3009 itself: the authorization carries a
    // single-use nonce, so the token contract will accept it AT MOST ONCE no matter how many
    // times it is submitted. A retry can therefore duplicate a request but never a transfer.
    // The two conditions guarding it are about honesty rather than safety: retry only a refusal
    // the facilitator actually returned (never a network error, where we cannot know what it
    // did), and never one that names a transaction hash.
    const SETTLE_ATTEMPTS = 2;
    const SETTLE_RETRY_DELAY_MS = 1_200;

    const attemptSettle = async () => {
      // A fresh CDP JWT per attempt — they are short-lived and bound to this exact request.
      const perAttemptAuth = (await chainCfg.authFor(CDP_FACILITATOR_SETTLE_PATH)) || authHeaders;
      // facilitator_settle_latency_ms{chain, status} (M5): how long the facilitator takes to answer.
      const settleStarted = Date.now();
      const res = await fetch(chainCfg.facilitatorSettleUrl, {
        method: 'POST',
        headers: { ...perAttemptAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          x402Version: chainCfg.settleX402Version,
          paymentPayload: facilitatorPaymentPayload,
          paymentRequirements: facilitatorPaymentRequirements,
        }),
      });
      // ⚡ Capture the RAW response — the old code did `.json()` and then only read
      // `errorReason`/`errorMessage`, which logged "undefined undefined" whenever the
      // facilitator returned a DIFFERENT error shape (or a non-JSON / non-200 body). That hid
      // the actual reason a settlement was rejected. Log status + full raw body so the real
      // cause is always visible.
      const text = await res.text();
      metric('facilitator_settle_latency_ms', Date.now() - settleStarted, { chain: chainKey, status: res.status });
      return { status: res.status, ok: res.ok, text };
    };

    let parsed: Partial<CeloSettleResponse> | null = null;
    for (let attempt = 1; ; attempt++) {
      const res = await attemptSettle();
      settleHttpStatus = res.status;
      settleRawText = res.text;
      try { parsed = JSON.parse(res.text); } catch { parsed = null; }

      if (res.ok && parsed?.success === true) break;

      const movedSomething = settleResponseNamesTransaction(parsed);
      const worthRetrying = !movedSomething
        && attempt < SETTLE_ATTEMPTS
        && parsed !== null
        && isRetryableSettleFailure(res.status, res.text);
      if (!worthRetrying) break;

      // 🔴 AND ONLY IF THE CHAIN SAYS THE AUTHORIZATION IS STILL UNSPENT.
      //
      // The single-use nonce makes a resubmission safe for the PAYER's balance, but it does not
      // make it honest: if the first attempt broadcast successfully and merely lost its response,
      // resubmitting produces a revert ("nonce already used"), which the facilitator reports as
      // `unable to estimate gas` — and that manufactured error then OVERWRITES the real outcome
      // in settleRawText, so a settled payment is reported to the payer as a failure. Asking the
      // token first means the retry only ever happens when there is genuinely nothing to lose.
      const stillUnspent = settledAuth
        ? await authorizationWasConsumed(chainKey, isMainnet, usdc.address, settledAuth)
        : null;
      if (stillUnspent !== false) {
        console.warn(`[Pay/x402] Settle refused (${chainKey}); NOT retrying — authorization is spent or unreadable:`, stillUnspent);
        break;
      }

      console.warn(`[Pay/x402] Settle refused (${chainKey}), retrying once:`, res.status, res.text.slice(0, 300));
      await new Promise((resolve) => setTimeout(resolve, SETTLE_RETRY_DELAY_MS));
    }

    if (parsed === null) {
      console.error(`[Pay/x402] Settle returned non-JSON (${chainKey}):`, settleHttpStatus, settleRawText.slice(0, 500));
      return NextResponse.json(
        { x402Version: X402_RESPONSE_VERSION, error: `Facilitator error (${settleHttpStatus})`, retryable: true, accepts: [acceptEntry] },
        { status: 402 },
      );
    }
    settleResult = parsed as CeloSettleResponse;
  } catch (err) {
    // 🔴 NOT RETRYABLE, DELIBERATELY. A fetch that threw tells us nothing about what the
    // facilitator did with the request — it may have settled and lost the response. Signing
    // again here could pay twice; the contract-call rail at least prompts the user first.
    console.error(`[Pay/x402] ${chainKey} facilitator unreachable:`, errorMessage(err));
    return NextResponse.json({ x402Version: X402_RESPONSE_VERSION, error: 'Facilitator temporarily unavailable', accepts: [acceptEntry] }, { status: 402 });
  }

  if (!settleResult.success) {
    const allText = settleRawText || JSON.stringify(settleResult);
    const namesTransaction = settleResponseNamesTransaction(settleResult);
    // Retryable = a fresh signature is worth one prompt. Never when a transaction was named:
    // money may already have moved, and the client must not sign anything else.
    let retryable = !namesTransaction && isRetryableSettleFailure(settleHttpStatus, allText);
    const reason = settleResult.errorMessage || settleResult.errorReason || settleResult.error || settleResult.message || 'Payment could not be settled';

    // 🔴 BEFORE OFFERING A RETRY, ASK THE CHAIN WHETHER THE MONEY ALREADY MOVED.
    //
    // The facilitator's `unable to estimate gas` is the same sentence for "nothing has happened
    // yet" and "it already happened" — re-simulating a spent EIP-3009 nonce necessarily reverts,
    // and a revert during estimation is reported exactly that way. Reading it as the former is
    // what charged a payer 1.4925 USDC twice, 140 seconds apart, for one bill: the refusal named
    // no transaction, so it looked safe, and the re-sign carried a fresh nonce the token
    // accepted. No parsing of that message can tell the two apart, so we stop parsing and ask
    // the token: `authorizationState(payer, nonce)` is the chain's own record of the answer.
    let settledWithoutHash = false;
    // What the chain says about this authorization: true = spent, false = provably unspent,
    // null = unreadable, undefined = not asked yet.
    let consumedState: boolean | null | undefined;
    if (retryable && settledAuth) {
      const consumed = await authorizationWasConsumedAfterSettling(chainKey, isMainnet, usdc.address, settledAuth);
      consumedState = consumed;
      if (consumed !== false) {
        // `true` (spent) and `null` (could not read it) both land here on purpose. The cost of
        // being wrong is asymmetric: a needless contract-call fallback costs two prompts, while
        // a wrongly-offered retry costs the payer a second, real payment.
        retryable = false;
        settledWithoutHash = consumed === true;
      }
    }

    if (!settledWithoutHash && intentRowId) {
      // Settle the intent row's fate. A refusal the chain PROVES moved nothing closes the row as
      // FAILED_PAYMENT: nothing to refund, hidden from History, and — importantly — no longer a
      // PENDING row, so it can't make the page's contract-call fallback look like a duplicate of
      // itself. Anything the chain can't vouch for stays PENDING for src/lib/reconcileX402.ts,
      // which keeps asking until the authorization is spent (vend it) or expires (close it).
      if (consumedState === undefined && settledAuth) {
        consumedState = await authorizationWasConsumed(chainKey, isMainnet, usdc.address, settledAuth);
      }
      const refusalNote = `Facilitator refused (HTTP ${settleHttpStatus}): ${allText.slice(0, 300)}`;
      const { error: closeError } = await supabase.from('transactions')
        .update(consumedState === false
          ? { status: 'FAILED_PAYMENT', error_code: 'X402_SETTLE_REFUSED', api_response: refusalNote }
          : { api_response: `${refusalNote} — authorization state unknown; left for reconciliation.` })
        .eq('id', intentRowId).eq('status', 'PENDING');
      if (closeError) console.error(`[Pay/x402] Could not record the refusal on the intent row (${chainKey}):`, closeError.message);
    }

    console.error(`[Pay/x402] Settle rejected (${chainKey}):`, settleHttpStatus, 'token:', requestedTokenSymbol, 'asset:', usdc.address, 'retryable:', retryable, 'authorizationSpent:', settledWithoutHash, 'raw:', allText.slice(0, 800));

    if (settledWithoutHash) {
      // 🔴 THIS IS THE ROW THAT WAS MISSING. The alert used to say "reconcile this one by hand"
      // while leaving NOTHING to reconcile — no transactions row, invisible to History, invisible
      // to Admin, the payer's only proof their own wallet balance moving. Confirmed against a
      // real incident: a Celo USA₮ payment settled on-chain (transferWithAuthorization, signed by
      // the facilitator's own signer, mined minutes later) while this branch told the payer it
      // had failed and recorded nothing anywhere.
      //
      // No real tx_hash exists yet — the facilitator never returned one — so a unique synthetic
      // one is used instead, in the SAME shape History's query already excludes preflight rows
      // by (`not tx_hash like 'preflight_%'`) so this one, deliberately NOT matching that prefix,
      // stays visible. status/error_code follow the pattern the webhook already uses for
      // "something is wrong, an admin needs to look" (FAILED_VENDING + a specific code) rather
      // than inventing a new status the rest of the admin UI does not know how to render.
      //
      // Not vended, not refunded automatically: we know the authorization was consumed, not that
      // it went where THIS row expects — the honest move is to make the payment visible and flag
      // it, not to guess at the rest.
      //
      // The intent row recorded before settling IS that row now: renamed out of the `preflight_`
      // namespace (so History shows it) and flagged. Written through the same intent — never a
      // second insert — so a retry of this request can't create a duplicate.
      const unconfirmedTxHash = x402UnconfirmedKey(chainKey, settledAuth?.nonce ?? vtRequestId);
      const { error: flagError } = await supabase.from('transactions').update({
        tx_hash: unconfirmedTxHash,
        status: 'FAILED_VENDING', error_code: 'X402_SETTLED_UNCONFIRMED',
        api_response: `Facilitator refused (${allText.slice(0, 300)}) but the chain shows the authorization was consumed — money moved, hash unknown. Needs manual reconciliation.`,
      }).eq('id', intentRowId).eq('status', 'PENDING');
      if (flagError) console.error(`[Pay/x402] Could not flag the unconfirmed settlement (${chainKey}):`, flagError.message);

      sendTelegramAlert(
        `🚨 *x402 PAID BUT UNCONFIRMED (${chainKey})*\n\n` +
        `The facilitator refused, but the chain says the payer's authorization WAS spent — the money moved and no transaction hash came back. A row is now recorded (\`${unconfirmedTxHash}\`) so this is visible in Admin and the payer's History; reconcile the real tx hash by hand. The payer has NOT been asked to pay again.\n\n` +
        `${requestedTokenSymbol} ${chargedCrypto.toFixed(4)} · payer \`${settledAuth?.from}\`\n` +
        `nonce \`${settledAuth?.nonce}\`\n` +
        `\`${allText.slice(0, 300)}\``,
      ).catch(() => {});

      return NextResponse.json(
        {
          x402Version: X402_RESPONSE_VERSION,
          // `settled` is what stops the page falling back to the contract call — see x402Pay.ts.
          settled: true,
          error: "Your payment went through, but we couldn't confirm it automatically. Don't pay again — check your History tab, and contact support if it hasn't appeared shortly.",
          retryable: false,
        },
        { status: 402 },
      );
    }

    // "0 credits" also comes back as a settle failure per Celo's own docs ("the facilitator
    // returns 402 Payment Required until you top up") — that's an operator problem, not a
    // payer one, so alert rather than silently telling the payer to just retry. Scan every
    // stringy field on the response, not just the two we used to know about, since the
    // facilitator's error shape has varied.
    //
    // 🔴 THIS USED TO SAY "top up credits at x402.celo.org" REGARDLESS OF WHICH CHAIN FAILED.
    // Harmless for Celo (the only facilitator that actually works this way — see the proactive
    // low-credits check above), but a wrong, confusing pointer if the word "credit" ever showed
    // up in a CDP/Base response for an unrelated reason. Named per-chain now instead of assuming.
    //
    // ⚡ AND CDP/BASE GETS ITS OWN CHECK, BECAUSE IT HAS NO CREDITS TO RUN OUT OF.
    //
    // Coinbase's own docs describe CDP's facilitator as consumption-billed against the
    // developer's CDP account (1,000 free transactions/month, then $0.001 each) — there is no
    // prepaid balance for this route to watch the way Celo's `credits` field allows. The
    // equivalent failure mode there is the CDP ACCOUNT itself — an expired/invalid API key, a
    // suspended account, a declined payment method on file — which shows up as the facilitator
    // rejecting the request outright (401/403) rather than refusing one specific payment's
    // signature or amount. That is worth its own alert instead of blending into the generic
    // "SETTLEMENT REJECTED" below, which reads as a per-payment problem when this is an
    // every-payment-from-now-on one.
    if (chainKey === 'BASE' && (settleHttpStatus === 401 || settleHttpStatus === 403)) {
      sendTelegramAlert(
        `🚨 *x402 CDP FACILITATOR AUTH FAILURE*\n\n` +
        `Base settlements are being rejected with HTTP ${settleHttpStatus} — the CDP API key or account itself, not this one payment. ` +
        `Every Base x402 payment will fail until this is fixed: check the CDP dashboard for an expired key, a suspended account, or a billing issue.\n\n` +
        `${allText.slice(0, 300)}`,
      ).catch(() => {});
    } else if (/credit/i.test(allText)) {
      sendTelegramAlert(
        `🚨 *x402 FACILITATOR OUT OF CREDITS (${chainKey})*\n\n` +
        `${chainKey} x402 settlement is failing.` +
        (chainKey === 'CELO' ? ' Top up at x402.celo.org.' : '') +
        `\n\n${allText.slice(0, 300)}`,
      ).catch(() => {});
    } else {
      // 🔴 A CONSOLE LINE IS NOT A REPORT. A rejected settlement leaves NO database row (the row
      // is only written once money has moved), so this console line was the single trace that
      // it happened — and reading it means having the hosting platform's logs open at the time.
      // Meanwhile the user is bounced onto the contract-call rail and asked to approve all over
      // again, with nobody the wiser about why. Send the facilitator's own words to the operator
      // on the channel every other money-affecting failure already uses.
      //
      // ⚡ AND SAY WHAT HAPPENS NEXT. This alert used to state flatly that the payer "has been
      // sent to the contract-call rail", which stopped being true: a retryable refusal has
      // already been re-sent to the facilitator once by then, and is about to be re-signed once
      // on this rail before anything falls back. An alert that describes the old behaviour is
      // worse than none — it sends whoever reads it looking for the wrong thing.
      // ⚡ AND CARRY THE AUTHORIZATION ITSELF. "unable to estimate gas" names none of the six
      // things that actually revert transferWithAuthorization, so an alert without these fields
      // sends whoever reads it to the RPC to reconstruct them by hand. `nowSec` is included
      // because the two window fields are only meaningful next to the clock they are judged
      // against — a validAfter above it is a revert, and nothing else in the message says so.
      const nowSec = Math.floor(Date.now() / 1000);
      // ⚡ AND THE PAYER'S ON-CHAIN BALANCE, BECAUSE THE MARGIN IS THE ONE THING THAT VARIES.
      //
      // 🔴 EVERY OTHER CAUSE HAS BEEN ELIMINATED FROM THE OUTSIDE. Against CDP directly: the
      // network/scheme/version combination is what /supported lists, the payload SHAPE is
      // accepted (a real signature replayed through /verify reached a precise, named window
      // error), and "unable to estimate gas" is reproducible byte for byte with a bad signature
      // — but the signature is verified HERE now, before this point, so it is not that either.
      // On-chain: window valid, nonce unspent, neither address blacklisted, token not paused.
      //
      // What the two failures share is how close the payment sat to the payer's whole balance —
      // 0.042 USDC of headroom on one, 0.000518 on the next — while the payments that settled
      // had orders of magnitude more. That is the remaining variable, so it goes in the alert
      // rather than being reconstructed by hand afterwards.
      //
      // The SIGNATURE goes in too. Everything else about a failure can be re-derived from the
      // chain; the signature cannot, and without it a failed settlement cannot be replayed
      // against the facilitator to see what it actually objects to.
      let balanceLine = '';
      try {
        const balData = `0x70a08231${'0'.repeat(24)}${String(settledAuth?.from ?? '').replace(/^0x/, '').toLowerCase()}`;
        for (const url of rpcUrlsFor(Number(String(chainCfg.caip2).split(':')[1]))) {
          const r = await fetch(url, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: usdc.address, data: balData }, 'latest'] }),
            signal: AbortSignal.timeout(5_000),
          });
          const b = await r.json();
          if (typeof b?.result === 'string' && /^0x[0-9a-f]+$/i.test(b.result)) {
            const bal = BigInt(b.result);
            const need = BigInt(settledAuth?.value ?? '0');
            const spare = bal - need;
            balanceLine =
              `balance \`${bal.toString()}\` · spare \`${spare.toString()}\`` +
              `${spare < BigInt(0) ? ' ⛔ SHORT' : spare < BigInt(10_000) ? ' ⚠️ RAZOR-THIN' : ''}\n`;
            break;
          }
        }
      } catch { /* diagnostics must never break the error path */ }

      // 🔴 THE FULL SIGNATURE NEVER GOES TO TELEGRAM. With the authorization's fields beside it
      // (this alert prints value, window and nonce) it IS a valid EIP-3009 authorization: anyone
      // reading the chat could submit it before validBefore. Funds would still only reach our
      // vault, but the payer's authorization would be spent outside our records. It stays in
      // the server log, which is access-controlled, for the operator replay it exists for.
      if (settledSignature) console.error(`[Pay/x402] settle-rejected signature for replay (${chainKey}, nonce ${settledAuth?.nonce}):`, settledSignature);
      const sigForReplay = settledSignature ? sigFingerprint(settledSignature) : '';

      const authLine = settledAuth
        ? `payer \`${settledAuth.from}\` -> \`${settledAuth.to}\`\n` +
          `value \`${settledAuth.value}\` · asset \`${usdc.address}\`\n` +
          balanceLine +
          `validAfter \`${settledAuth.validAfter}\`${Number(settledAuth.validAfter) > nowSec ? ' ⛔ IN THE FUTURE' : ''} · ` +
          `validBefore \`${settledAuth.validBefore}\`${Number(settledAuth.validBefore) <= nowSec ? ' ⛔ EXPIRED' : ''} · now \`${nowSec}\`\n` +
          `maxTimeoutSeconds \`${acceptEntry.maxTimeoutSeconds}\` · window left \`${Number(settledAuth.validBefore) - nowSec}\`\n` +
          `nonce \`${settledAuth.nonce}\`\n` +
          (sigForReplay ? `sig \`${sigForReplay}\` (full value in the server log)\n` : '')
        : '';

      sendTelegramAlert(
        `⚠️ *x402 SETTLEMENT REJECTED (${chainKey})*\n\n` +
        // ⚡ SAY WHAT ACTUALLY HAPPENS NEXT, WHICH IS NO LONGER A SECOND PROMPT.
        //
        // This claimed the payer's "wallet is being asked to sign once more" whenever the refusal
        // was retryable. That stopped being true when payWithX402's default dropped to a single
        // attempt: `retryable` now only means the SERVER re-sent the same authorization by
        // itself. An alert describing a prompt the user never sees sends whoever reads it looking
        // for the wrong thing — which is the same mistake this alert was written to fix.
        'The payer signed and the facilitator refused' +
        (retryable ? ' twice — the server re-sent the same authorization once by itself. ' : '. ') +
        'Their wallet was asked to sign once, and only once; the bill has gone to the contract-call rail.' + '\n\n' +
        `HTTP ${settleHttpStatus} · ${requestedTokenSymbol} · ${chargedCrypto.toFixed(4)}\n` +
        authLine +
        `\`${allText.slice(0, 400)}\``,
      ).catch(() => {});
    }

    return NextResponse.json(
      { x402Version: X402_RESPONSE_VERSION, error: reason, retryable, accepts: [acceptEntry] },
      { status: 402 }
    );
  }

  const txHash = String(settleResult.transaction || '').toLowerCase();
  const explorerUrl = `${explorerBase}/tx/${txHash}`;
  // The payer is the SIGNER of the authorization, which the facilitator cannot change — not
  // the `payer` field of its reply, which is only its own account of the same thing.
  const settledWallet = (settledAuth?.from || settleResult.payer || wallet_address || 'UNKNOWN').toLowerCase();

  // ⚡ WARN BEFORE ZERO, NOT JUST AFTER. "my balance just ran to zero on the facilitator end and
  // the transaction just failed" — the only alert that existed before this fired reactively,
  // AFTER a payment had already been refused with a message containing the word "credit" (see
  // the OUT OF CREDITS alert further up this file). This runs on every SUCCESSFUL Celo
  // settlement instead, reading the balance the facilitator already hands back for free, and
  // fires while there is still runway to top up before the next payer hits a real failure.
  //
  // Threshold is a low-water mark, not a percentage of the top-up size (which this route has no
  // way to know) — `X402_CELO_LOW_CREDITS_THRESHOLD` overrides it per-deployment; 20 is a
  // deliberately cautious default (roughly 20 payments of runway, which is comfortably more
  // than the couple of minutes an operator needs to see a Telegram alert and top up).
  if (chainKey === 'CELO' && typeof settleResult.credits === 'number') {
    const threshold = Number(process.env.X402_CELO_LOW_CREDITS_THRESHOLD) || 20;
    if (settleResult.credits <= threshold) {
      const now = Date.now();
      if (now - lastLowCreditsAlertAt > LOW_CREDITS_ALERT_COOLDOWN_MS) {
        lastLowCreditsAlertAt = now;
        const urgent = settleResult.credits <= Math.max(1, Math.floor(threshold / 4));
        sendTelegramAlert(
          `${urgent ? '🚨' : '⚠️'} *x402 CELO FACILITATOR CREDITS ${urgent ? 'CRITICALLY ' : ''}LOW*\n\n` +
          `\`${settleResult.credits}\` credit${settleResult.credits === 1 ? '' : 's'} left (1 credit = 1 settled payment). ` +
          `Top up at x402.celo.org before this reaches 0 — every Celo x402 payment fails with a 402 the moment it does.`,
        ).catch(() => {});
      }
    } else if (lastLowCreditsAlertAt !== 0) {
      // A real top-up landed — clear the cooldown so a FUTURE dip warns immediately rather than
      // waiting out a cooldown that was measured from before the top-up.
      lastLowCreditsAlertAt = 0;
    }
  }

  // 🔐 THE FACILITATOR'S WORD IS NOT THE PROOF (ABAPAY_FULL_AUDIT.md P-7). `success` and
  // `transaction` came from its reply; the chain is what decides. Require the token's own
  // Transfer log — signer -> vault, at least the signed amount — in that transaction before
  // anything is vended. `payTo` is the vault the challenge named and the payer signed over.
  const transfer = await verifyTokenTransfer(txHash, {
    blockchain: chainKey,
    tokenSymbol: requestedTokenSymbol,
    from: settledWallet,
    to: payTo,
    minAmountWei: chargedWei,
  }, { waitMs: 30_000 });

  if (!transfer.ok) {
    if (UNDECIDED_PROOF_FAILURES.has(transfer.code)) {
      // The chain can't answer yet. Keep the facilitator's hash on the intent and leave it
      // PENDING — the reconciler re-checks it — instead of either vending on trust or telling a
      // payer whose money may well have moved that it failed.
      await supabase.from('transactions').update({ x402_settle_tx: txHash }).eq('id', intentRowId).eq('status', 'PENDING');
      return NextResponse.json(
        { success: false, status: 'TIMEOUT', verifying: true, tx_hash: txHash, message: 'Payment sent — confirming it on-chain. Check History shortly; do not pay again.' },
        { status: 202 },
      );
    }
    console.error(`[Pay/x402] Facilitator reported success but the chain disagrees (${chainKey}):`, transfer.code, transfer.detail, txHash);
    await supabase.from('transactions').update({
      x402_settle_tx: txHash, status: 'FAILED_VENDING', error_code: 'X402_TX_UNVERIFIED',
      api_response: `Facilitator reported ${txHash}, but: ${transfer.detail}`.slice(0, 500),
    }).eq('id', intentRowId).eq('status', 'PENDING');
    sendTelegramAlert(
      `🚨 *x402 SETTLEMENT NOT FOUND ON-CHAIN (${chainKey})*\n\nThe facilitator reported success, but \`${transfer.code}\`: ${transfer.detail}\nNothing was vended. Check the facilitator and the payer's balance by hand.\n\n` +
      `payer \`${settledWallet}\` · ${requestedTokenSymbol} ${chargedCrypto.toFixed(4)}\n🔗 ${explorerUrl}`,
    ).catch(() => {});
    return NextResponse.json(
      // No tx_hash in the body on purpose: x402Pay.ts reads a tx_hash as "money moved", and on
      // the chain's own evidence it did not arrive where it should have.
      { x402Version: X402_RESPONSE_VERSION, success: false, status: 'FAILED_VENDING', error: "We couldn't confirm this payment on-chain. It has been flagged for review — don't pay again; contact support if your balance changed.", retryable: false },
      { status: 402 },
    );
  }

  // ⚡ CLAIM + LOCK — one conditional write on the intent row: attach the proven hash (the
  // UNIQUE tx_hash index refuses it if another row already carries it), take PENDING ->
  // PROCESSING. If the reconciler already picked this intent up, nothing matches and it
  // finishes the job instead.
  const { data: lockedRecord, error: lockError } = await supabase.from('transactions')
    .update({ tx_hash: txHash, status: 'PROCESSING', x402_settle_tx: txHash })
    .eq('id', intentRowId)
    .eq('status', 'PENDING')
    .select()
    .maybeSingle();

  if (lockError?.code === '23505') {
    sendTelegramAlert(`🚨 *x402 SETTLEMENT HASH ALREADY CLAIMED (${chainKey})*\n\`${txHash}\` is already attached to another transaction — not vended twice. Check intent \`${intentKey}\`.`).catch(() => {});
    return NextResponse.json({ success: false, status: 'TIMEOUT', message: 'This payment is already being processed.', tx_hash: txHash });
  }
  if (!lockedRecord || lockError) {
    return NextResponse.json({ success: true, status: 'TIMEOUT', message: 'This payment is already being processed.', tx_hash: txHash });
  }

  // 🔐 CUSTOMER VERIFICATION — the same VTpass merchant-verify pass MCP's pay_bill already
  // requires before money moves (see requiresVerifiedName/verifyAccount in mcpTools.ts), and
  // the same category set /api/pay's own needsVerification flag uses. x402 can't run this
  // BEFORE settlement without opening an unauthenticated, VTpass-cost-bearing probe on this
  // endpoint — a 402 challenge requires no wallet, no PIN, no payer-scoped rate limit, so
  // anyone could hit merchant-verify for free all day. It runs here instead, right after the
  // payer has actually put money down, alongside the missingBillDetails check above: a
  // wrong-but-plausible meter/smartcard/JAMB-ID/bank-account number is caught and refunded
  // automatically, before VTpass is ever asked to vend against it — closing the one gap the
  // existing missingBillDetails/payerMismatch checks don't cover (a real, correctly-shaped,
  // but WRONG account number).
  // A verified agent's bank transfer was name-checked before settlement and is never sent to VTpass.
  const needsVerification = !isForeign && !manualBank && !cngnOrder && (
    serviceCategory === 'ELECTRICITY' ||
    serviceCategory === 'BANK' ||
    (serviceCategory === 'EDUCATION' && serviceID === 'jamb') ||
    (serviceCategory === 'CABLE' && network !== 'SHOWMAX')
  );

  if (needsVerification && billersCode) {
    // Electricity's type is prepaid/postpaid; JAMB and bank transfers pass their chosen
    // product/bank code as `variation_code` — same split /api/verify's own comment documents
    // ("pass the variation code for JAMB, Bank Transfers, and Electricity"). Cable never sends
    // a type here, matching MCP's own verifyAccount call.
    const verifyType = serviceCategory === 'ELECTRICITY' ? meterType : (variation_code || undefined);
    const va = await verifyAccount(String(serviceID), billersCode, verifyType);
    if (!va.success) {
      const reason = va.message || 'Could not verify that account.';
      await supabase.from('transactions').update({ status: 'FAILED_VENDING', error_code: 'FAILED_VERIFICATION', api_response: reason }).eq('tx_hash', txHash);
      try {
        await enqueueRefund({
          txHash,
          walletAddress: settledWallet,
          tokenUsed: requestedTokenSymbol,
          amountCrypto: chargedCrypto,
          amountNaira: vendAmount ?? undefined,
          blockchain: chainKey,
          reason,
          vtpassError: 'FAILED_VERIFICATION',
          userMessage: reason,
          serviceCategory: serviceCategory || undefined,
          sourceChannel: 'AGENT',
        });
      } catch (refundErr) {
        console.error('[Pay/x402] Failed to queue refund for failed verification:', refundErr);
      }
      return NextResponse.json({
        success: false,
        status: 'FAILED_VENDING',
        message: `${reason} Your payment is being refunded automatically.`,
        tx_hash: txHash,
      }, { status: 400 });
    }
  }

  // Vended from the row recorded before settlement — the bill the payer's signature was
  // collected for — the same rule /api/pay follows.
  const vendResult = await executeVend(vendInputFromRow(lockedRecord, { txHash, explorerUrl, baseRate }));

  // The client never sees this transaction directly (the facilitator submits it, not the
  // browser's wallet) — unlike the contract-call path, so it has to come back explicitly.
  return NextResponse.json({ ...vendResult, tx_hash: txHash });
}

export async function POST(req: Request) {
  try {
    // Self Agent ID (src/lib/selfAgent.ts): verified agents are shown as verified (header +
    // `self_agent` on the JSON); a Self signature that doesn't check out is refused before anything
    // is priced or settled; no Self headers at all changes nothing.
    return await withSelfAgent(req, handleX402Request, (detail) => NextResponse.json(
      { x402Version: X402_RESPONSE_VERSION, success: false, errorCode: 'SELF_AGENT_INVALID', error: `${detail} Nothing was charged.`, retryable: false },
      { status: 401 },
    ));
  } catch (error) {
    console.error('[Pay/x402] error:', error);
    return NextResponse.json({ success: false, status: 'SYSTEM_CRASH', message: 'System error settling payment.' }, { status: 500 });
  }
}

/* source_channel is always 'AGENT' on this route. AbaPay's own app stopped paying through x402 on
 * 2026-11-20 (it pays by contract call), so a request that says source_channel 'WEB' is an agent
 * claiming to be the app. Older rows keep the 'WEB' they were recorded with. */

// x402 discovery crawlers (and some clients) probe with GET to confirm a resource is a
// real, valid x402 endpoint before ever attempting a real payment — without this, they see
// a 405 (no handler for GET) instead of the 402 challenge they're looking for. AbaPay's own
// app never uses this path (it always POSTs full bill details), so a GET here always falls
// back to the nominal minimum price and can never actually vend anything.

/**
 * The x402 version every reply to the client declares. 2: our offers name their network in CAIP-2
 * ("eip155:42220"), which is the v2 form — a body that said 1 while carrying CAIP-2 networks made
 * v1 clients (Celo's `buy` CLI, 2026-10-20, celo-org/buy-skill#58) read the Celo offers as
 * "not Celo" and refuse to pay. The payment-required header already carried the same v2 challenge;
 * now the body agrees with it. What we send the FACILITATOR is separate (settleX402Version).
 */
const X402_RESPONSE_VERSION = 2;

export async function GET(req: Request) {
  try {
    return await handleX402Request(req);
  } catch (error) {
    console.error('[Pay/x402] error:', error);
    return NextResponse.json({ success: false, status: 'SYSTEM_CRASH', message: 'System error settling payment.' }, { status: 500 });
  }
}
