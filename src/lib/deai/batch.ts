import 'server-only';
import { supabaseAdmin as supabase } from '@/utils/supabase';
import { getRemainingAllowance, relayPayBillFor } from '@/lib/deai/relayer';
import { fetchCryptoBalances } from '@/lib/deai/services';
import { executeVend, getStrictRequestId } from '@/lib/vend';
import { getActiveDiscountForService, computeDiscountNgn } from '@/lib/discounts';
import { isMainnetEnv } from '@/lib/chain';
import { isDuplicateElectricity } from '@/lib/parity';
import { sendTelegramAlert } from '@/lib/telegram';
import { computeServiceFee } from '@/lib/serviceRules';
import { markCommitted } from '@/lib/idempotency';
import { errorMessage } from '@/lib/errors';
import { recordAgentPaymentClient } from '@/lib/payerIdentity';
import { getAgentPolicy, agentTerms } from '@/lib/agentPolicy';
import { currentSelfAgent } from '@/lib/selfAgent';

// ⚡ MULTI-RECIPIENT (BATCH) PAYMENTS — shared between the in-app chat (/api/deai/chat) and
// the social channels (/api/deai/core). The intent engine emits `recipients` whenever a user
// names 2+ people in one message ("send 500 airtime to 08011111111 and 1000 to 08033333333");
// both surfaces need the SAME capacity maths and grouping, so it lives here rather than being
// duplicated per route and drifting apart.
//
// A batch can freely mix chains/tokens per recipient, so capacity is checked PER (chain, token)
// group against that group's own subtotal — a Celo/USDC shortfall must not block a Base/USDT
// group that's perfectly funded.

export interface BatchItem {
  serviceCategory: string;
  serviceID: string;
  provider: string | null;
  billersCode: string;
  amountNgn: number;
  meterType?: string;
  chain: string;
  tokenSymbol: string;
  // ⚡ INTERNATIONAL (foreign-airtime) — all optional and unused by every existing caller
  // (scheduler, domestic MCP pay_bill), populated only when serviceCategory === 'INTERNATIONAL'.
  // executeVend's isForeign branch charges VTpass the FOREIGN amount, not amountNgn — amountNgn
  // here is still required (it's the NGN-equivalent that prices the on-chain crypto charge).
  isForeign?: boolean;
  foreignAmount?: string | number;
  displayAmount?: string;
  operatorId?: string | number;
  countryCode?: string;
  productTypeId?: string | number;
  // ⚡ DATA plans are fixed-price VTpass products, not an arbitrary amount like airtime — a
  // batch DATA item needs its own variation_code same as a single-recipient one does. Optional
  // because AIRTIME/ELECTRICITY/TV items never set it; when absent, executeAgentPayment falls
  // back to its existing params.variationCode/meterType logic exactly as before.
  variationCode?: string;
}

export async function checkAutonomousCapacity(
  wallet: string, chain: string, tokenSymbol: string, totalNgn: number, exchangeRate: number
) {
  const neededCrypto = totalNgn / exchangeRate;
  const [allowance, balances] = await Promise.all([
    getRemainingAllowance(wallet, tokenSymbol, chain),
    fetchCryptoBalances(wallet, chain),
  ]);
  const balance = Number(balances[tokenSymbol] ?? 0);

  if (!allowance.ok || allowance.remaining < neededCrypto) {
    return {
      ok: false as const, neededCrypto, allowanceRemaining: allowance.ok ? allowance.remaining : 0, balance,
      reason: `You don't have enough approved agent limit for ${tokenSymbol} on ${chain} — need ${neededCrypto.toFixed(4)}, approved: ${allowance.ok ? allowance.remaining.toFixed(2) : '0'}.\n\nApprove a higher limit for ${tokenSymbol} on ${chain} in the Agent Hub tab, then ask me again.`,
    };
  }
  if (balance < neededCrypto) {
    return {
      ok: false as const, neededCrypto, allowanceRemaining: allowance.remaining, balance,
      reason: `Your ${tokenSymbol} balance (${balance.toFixed(2)}) on ${chain} won't cover this — you need about ${neededCrypto.toFixed(4)}. Top up first, then ask me again.`,
    };
  }
  return { ok: true as const, neededCrypto, allowanceRemaining: allowance.remaining, balance };
}

/** Groups items by (chain, token) — each group needs its own independent allowance/balance
 *  check against its own subtotal. */
export function groupByChainToken(items: BatchItem[]): Map<string, BatchItem[]> {
  const groups = new Map<string, BatchItem[]>();
  for (const item of items) {
    const key = `${item.chain}|${item.tokenSymbol}`;
    const list = groups.get(key) || [];
    list.push(item);
    groups.set(key, list);
  }
  return groups;
}

export interface AgentPaymentResult {
  success: boolean;
  txHash?: string;
  /** True when the payment was BROADCAST but not confirmed — never safe to retry. */
  pending?: boolean;
  /** Set when the on-chain payment succeeded but delivering the service failed. */
  vendFailed?: boolean;
  message: string;
}

/**
 * Execute ONE agent-relayed bill payment end-to-end: write the pre-flight row, relay
 * payBillFor() on-chain, rename the row to the real hash, take the atomic PENDING->PROCESSING
 * lock, then vend.
 *
 * This mirrors the same sequence already inlined in /api/deai/core's "Path A" and in
 * scheduler.ts. Those two are deliberately NOT refactored to call this — they're live,
 * working money paths, and rewriting them belongs in its own change with its own testing,
 * not bundled into a feature addition. New batch code uses this; consolidating all three is
 * worthwhile follow-up.
 *
 * Every failure mode returns a result rather than throwing, so a batch can continue (or stop)
 * deliberately instead of dying half-way with no record of what already moved.
 */
export async function executeAgentPayment(params: {
  userWallet: string;
  item: BatchItem;
  exchangeRate: number;
  sourceChannel: string;
  email?: string | null;
  customerName?: string | null;
  customerAddress?: string | null;
  variationCode?: string | null;
}): Promise<AgentPaymentResult> {
  const { userWallet, item, exchangeRate, sourceChannel } = params;

  // From here on a repeat of the calling request must not run again — see src/lib/idempotency.ts
  // (a no-op for callers that don't run under a key, e.g. the scheduler and chat).
  markCommitted();

  // ⚡ DUPLICATE ELECTRICITY GUARD — same check the interactive chat flow already enforces
  // (src/app/api/deai/core/route.ts), previously missing here, which meant MCP and the
  // scheduler (the two unattended callers of this function) had no protection at all against
  // double-vending a meter token — a real, if narrower, "wasted spend" risk on the two LEAST
  // supervised surfaces. A hard block, not a warning: returns before the preflight row is
  // even written, so nothing is spent and nothing needs to be refunded.
  if (item.serviceCategory === 'ELECTRICITY') {
    const dup = await isDuplicateElectricity(supabase, userWallet, item.billersCode, item.amountNgn);
    if (dup) {
      return {
        success: false,
        message: `Looks like a duplicate — ₦${item.amountNgn.toLocaleString()} was already paid to meter ${item.billersCode} today. If you really meant to pay again, do it in the app so you can confirm it deliberately.`,
      };
    }
  }

  // Same discount engine as every other channel (web, chat, scheduled) — see
  // src/lib/discounts.ts. Each recipient in a batch is checked independently, since each is its
  // own destination account and may hit its own per-destination cap separately.
  //
  // Outside agents (MCP, A2A) are different since 2026-11-21: a campaign applies to them only when
  // their request carries a verified Self Agent ID and the operator has switched that perk on
  // (src/lib/agentPolicy.ts). AbaPay's own chat agent and the scheduler serve AbaPay's customers
  // and keep campaign discounts as before.
  const outsideAgent = sourceChannel === 'MCP' || sourceChannel === 'A2A';
  const terms = outsideAgent ? agentTerms(currentSelfAgent(), await getAgentPolicy()) : null;
  // Money transfers (bank, cNGN) never take a campaign discount: a campaign that applies to every
  // service would otherwise cut the price of sending money.
  const isTransfer = item.serviceCategory === 'BANK' || item.serviceCategory === 'CNGN';
  const activeDiscount = !isTransfer && (!terms || terms.discounts) ? await getActiveDiscountForService(item.serviceCategory) : null;
  const { discountNgn, discountPhone } = await computeDiscountNgn(item.amountNgn, activeDiscount, userWallet, item.billersCode);
  // ⚡ RECONCILED WITH x402 — this used to charge exactly item.amountNgn/exchangeRate, no fee at
  // all, while /api/pay/x402 charged (vendAmount + serviceFee)/rate for the identical service
  // categories. computeServiceFee (src/lib/serviceRules.ts) is the same rule both now use. Added
  // ONLY here, to what's CHARGED on-chain — item.amountNgn itself, and the `vendAmount` passed
  // to executeVend() further down, stay the real bill amount untouched, so VTpass still gets
  // told to deliver exactly what was asked for, not the bill amount plus AbaPay's own fee.
  const serviceFee = computeServiceFee(item.serviceCategory, item.provider);
  const amountCrypto = ((item.amountNgn + serviceFee - discountNgn) / exchangeRate).toFixed(6);
  const vtRequestId = getStrictRequestId();
  const explorerBase = item.chain === 'BASE'
    ? (isMainnetEnv() ? 'https://basescan.org' : 'https://sepolia.basescan.org')
    : (isMainnetEnv() ? 'https://celoscan.io' : 'https://sepolia.celoscan.io');

  let preflightTxHash: string | null = `preflight_${userWallet}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  try {
    const { data: preflightRow } = await supabase.from('transactions').upsert({
      tx_hash: preflightTxHash, request_id: vtRequestId,
      service_category: item.serviceCategory, service_id: item.serviceID,
      variation_code: params.variationCode || null, network: item.provider || null, blockchain: item.chain,
      account_number: item.billersCode, phone: null,
      amount_usdt: Number(amountCrypto), amount_naira: item.amountNgn, fee_naira: serviceFee,
      discount_ngn: discountNgn, discount_campaign_id: activeDiscount?.id || null, discount_phone: discountPhone,
      self_agent_id: terms?.selfAgentId ?? null, self_agent_address: terms?.selfAgentAddress?.toLowerCase() ?? null,
      status: 'PENDING',
      wallet_address: userWallet.toLowerCase(),
      customer_name: params.customerName || null, customer_address: params.customerAddress || null,
      source_channel: sourceChannel, token_used: item.tokenSymbol,
      meter_account_type: item.meterType || null, customer_email: params.email || null,
      operator_id: item.operatorId || null, country_code: item.countryCode || null, product_type_id: item.productTypeId || null,
      foreign_amount: item.foreignAmount || null, display_amount: item.displayAmount || null,
      payment_method: 'AGENT_RELAY',
    }, { onConflict: 'tx_hash' }).select('id').maybeSingle();
    // MCP/A2A only: which client paid, for the admin ledger (src/lib/payerIdentity.ts). After the response.
    if (preflightRow?.id) recordAgentPaymentClient(String(preflightRow.id), userWallet);

    const res = await relayPayBillFor({
      userWallet,
      tokenSymbol: item.tokenSymbol,
      serviceType: item.serviceID,
      accountNumber: item.billersCode,
      amountCrypto,
      blockchain: item.chain,
      sourceChannel,
      amountNgn: item.amountNgn,
    });

    if (res.success) {
      const txHash = res.txHash as string;
      await supabase.from('transactions').update({ tx_hash: txHash }).eq('tx_hash', preflightTxHash);
      preflightTxHash = null;

      const { data: locked } = await supabase.from('transactions')
        .update({ status: 'PROCESSING' })
        .eq('tx_hash', txHash).eq('status', 'PENDING').select().single();

      if (!locked) {
        // Something else (the webhook) already claimed this exact tx — it's vending. Report
        // success without vending a second time.
        return { success: true, txHash, message: 'Paid — finishing up in the background.' };
      }

      // 🔴 THE BUG THIS FIXES: for ELECTRICITY, VTpass takes prepaid/postpaid in
      // `variation_code` — that is exactly what the web app sends (page.tsx's
      // buildBackendPayload sets `finalVariationCode = meterType` for ELECTRICITY). This
      // path only ever recorded the meter type on the transaction ROW (meter_account_type
      // above) and passed `variation_code: params.variationCode`, which is null for
      // electricity — so every MCP/scheduled electricity vend reached VTpass with no meter
      // type, AFTER the on-chain payment had already settled. Only electricity falls back;
      // data/cable/international all populate params.variationCode themselves.
      const vendVariationCode = item.variationCode
        || params.variationCode
        || (item.serviceCategory === 'ELECTRICITY' ? item.meterType : undefined)
        || undefined;

      const vendResult = await executeVend({
        vtRequestId, txHash, serviceID: item.serviceID, serviceCategory: item.serviceCategory,
        network: item.provider || '', billersCode: item.billersCode, phone: null,
        variation_code: vendVariationCode, subscription_type: undefined,
        amount: amountCrypto, tokenSymbol: item.tokenSymbol, vendAmount: item.amountNgn, isForeign: !!item.isForeign,
        foreignAmount: item.foreignAmount, displayAmount: item.displayAmount,
        operator_id: item.operatorId, country_code: item.countryCode, product_type_id: item.productTypeId,
        email: params.email || null, wallet_address: userWallet, blockchain: item.chain,
        source_channel: sourceChannel, customer_name: params.customerName || null,
        customer_address: params.customerAddress || null,
        baseRate: exchangeRate, explorerUrl: `${explorerBase}/tx/${txHash}`,
      });

      if (vendResult.status === 'FAILED_VENDING') {
        // Money DID move; delivery failed. The refund pipeline is already triggered inside
        // executeVend — say so plainly rather than implying nothing happened.
        return { success: false, vendFailed: true, txHash, message: vendResult.message || 'Paid, but delivery failed — a refund is on its way.' };
      }
      return { success: true, txHash, message: 'Paid' };
    }

    // Broadcast but unconfirmed — may still land. Keep the renamed row for the webhook.
    if (res.pending && res.txHash) {
      await supabase.from('transactions').update({ tx_hash: res.txHash }).eq('tx_hash', preflightTxHash);
      preflightTxHash = null;
      return { success: false, pending: true, txHash: res.txHash, message: 'Sent, still confirming — do not retry this one.' };
    }

    // 🔴 Never broadcast — nothing charged, so there's nothing for the refund pipeline to
    // do (enqueueRefund correctly refuses any tx_hash starting with `preflight_`). But an
    // agent is a machine: it doesn't notice a failed call and complain the way a human
    // would, so if this row is simply deleted the operator never learns the attempt
    // happened at all. Keep it, marked FAILED_PAYMENT, so it shows up in the admin ledger
    // exactly like any other failure — just with no on-chain tx behind it.
    if (preflightTxHash) {
      const failMessage = String(res.message || 'Payment failed').slice(0, 500);
      await supabase.from('transactions').update({
        status: 'FAILED_PAYMENT', error_code: 'AGENT_PREFLIGHT_FAILED', api_response: failMessage,
      }).eq('tx_hash', preflightTxHash);
      try {
        await sendTelegramAlert(
          `🤖 *AGENT PAYMENT NEVER BROADCAST*\n📲 *Source:* ${sourceChannel}\n👤 *Wallet:* ${userWallet}\n🛒 *Product:* ${item.provider || ''} ${item.serviceCategory}\n💰 *Amount:* ₦${item.amountNgn.toLocaleString()}\n🚨 *Reason:* ${failMessage}\n\nNothing charged — no refund needed. Row kept for reference.`,
        );
      } catch { /* best-effort */ }
      preflightTxHash = null;
    }
    return { success: false, message: res.message || 'Payment failed' };
  } catch (err) {
    if (preflightTxHash) {
      const failMessage = String(errorMessage(err) || 'Payment failed unexpectedly.').slice(0, 500);
      try {
        await supabase.from('transactions').update({
          status: 'FAILED_PAYMENT', error_code: 'AGENT_PREFLIGHT_FAILED', api_response: failMessage,
        }).eq('tx_hash', preflightTxHash);
      } catch { /* best-effort */ }
      try {
        await sendTelegramAlert(
          `🤖 *AGENT PAYMENT ERRORED*\n📲 *Source:* ${sourceChannel}\n👤 *Wallet:* ${userWallet}\n🛒 *Product:* ${item.provider || ''} ${item.serviceCategory}\n💰 *Amount:* ₦${item.amountNgn.toLocaleString()}\n🚨 *Error:* ${failMessage}\n\nNothing charged — no refund needed. Row kept for reference.`,
        );
      } catch { /* best-effort */ }
    }
    console.error('[Batch] payment errored:', errorMessage(err));
    return { success: false, message: 'Payment failed unexpectedly.' };
  }
}
