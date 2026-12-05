import 'server-only';
import { supabaseAdmin as supabase } from '@/utils/supabase';
import { sendTelegramAlert } from '@/lib/telegram';
import { sendAbaPaySms } from '@/lib/messaging';
import { getHeaders } from '@/lib/vtpass';
import { vtpassHasNoRecord } from '@/lib/vtpassReply';
import { enqueueRefund } from '@/lib/refunds';
import { buildReceiptEmail } from '@/lib/receiptEmail';
import { requeryMonnifyTransfer, finalizeMonnifyTransfer } from '@/lib/monnifyVend';
import { classifyTransferStatus, extractMonnifyFailureReason } from '@/lib/monnify';
import { Resend } from 'resend';
import { normalizePurchasedCode, issuesTokenOrPin } from '@/lib/purchasedCode';
import { pointsForPayment } from '@/lib/points';
import { errorMessage } from '@/lib/errors';
import type { TransactionRow } from '@/lib/rows';
import { isManualBankOrder, queueBankPayout } from '@/lib/bankPayouts';
import { isCngnOrder, deliverCngnOrder } from '@/lib/cngnPayout';
import { vendInputFromRow } from '@/lib/vendInput';

const resend = new Resend(process.env.RESEND_API_KEY || 're_dummy_key_for_build');

// ⚡ STUCK-PROCESSING / STUCK-PENDING RECONCILIATION ⚡
//
// Every money route (contract-call /api/pay, x402 /api/pay/x402, the DeAI agent's direct
// relayer payment, and the scheduler's autonomous relayer payment) follows the same pattern:
// atomically lock a transaction row PENDING -> PROCESSING, THEN call executeVend() (which
// calls VTpass). If the serverless function crashes, times out, or the connection drops
// ANYWHERE between the lock and the vend completing, the row is stuck at PROCESSING forever
// — with the user's crypto already moved (on-chain success already confirmed before the lock
// in every one of those routes) and VTpass possibly never even contacted.
//
// executeVend() can also reset a row back down to PENDING: if the fetch to VTpass /pay
// itself throws (network error), it writes `status: 'PENDING'` on a row that was already
// locked to PROCESSING with a real tx_hash and request_id — i.e. crypto already moved. So a
// real (non-preflight) PENDING row that's been sitting for a while is exactly as stuck as a
// PROCESSING one and needs the same treatment.
//
// Nothing else in the codebase catches this:
//   - cleanupStalePreflights only ever touches PENDING rows with a `preflight_` tx_hash —
//     it explicitly never touches PROCESSING, or a PENDING row with a real tx_hash.
//   - The Alchemy webhook's fast pre-check treats ANY non-PENDING status (including a
//     stuck PROCESSING) as "already handled" and does nothing further.
//   - The VTpass status webhook only fires if VTpass itself calls back — if our server
//     crashed before ever reaching the VTpass /pay call, VTpass has nothing to call back about.
//
// This sweep finds those stuck rows and reconciles them SAFELY:
//   1. Ask VTpass /requery (read-only, no side effects, cannot double-vend) what actually
//      happened to this request_id.
//   2. delivered/successful -> complete it now, exactly like /api/requery's manual path
//      (atomic claim guards against a race with a webhook finishing it in parallel).
//   3. failed -> mark FAILED_VENDING and auto-enqueue the SAME refund path every other
//      failure path already uses (idempotent by tx_hash).
//   4. VTpass has no record of this request_id at all (our crash happened BEFORE the /pay
//      call ever went out) -> genuinely ambiguous, so this does NOT guess. It alerts the
//      operator with everything needed to act from the admin dashboard (Requery / manual
//      refund) rather than risk a double-vend from a blind automatic retry.

const STUCK_MINUTES = 5; // executeVend normally completes in seconds — 5 min is a generous floor
let lastRun = 0;
const MIN_INTERVAL_MS = 5 * 60 * 1000;

export async function reconcileStuckProcessing(opts: { force?: boolean } = {}) {
  const now = Date.now();
  if (!opts.force && now - lastRun < MIN_INTERVAL_MS) {
    return { ok: true, skipped: true, reconciled: 0, alerted: 0 };
  }
  lastRun = now;

  const cutoff = new Date(now - STUCK_MINUTES * 60 * 1000).toISOString();

  const { data: stuck, error } = await supabase
    .from('transactions')
    .select('*')
    .in('status', ['PROCESSING', 'PENDING'])
    .not('tx_hash', 'like', 'preflight_%')
    .lt('created_at', cutoff)
    .limit(25); // bounded — a real backlog this size means something else is badly wrong

  if (error) {
    console.error('[Reconcile] load failed:', error.message);
    return { ok: false, error: error.message, reconciled: 0, alerted: 0 };
  }
  if (!stuck || stuck.length === 0) return { ok: true, reconciled: 0, alerted: 0 };

  const appMode = process.env.NEXT_PUBLIC_APP_MODE || 'sandbox';
  const baseUrl = appMode === 'live' ? 'https://vtpass.com/api' : 'https://sandbox.vtpass.com/api';

  let reconciled = 0;
  let alerted = 0;

  for (const record of stuck as TransactionRow[]) {
    try {
      const outcome = await reconcileStuckRow(record, baseUrl);
      if (outcome === 'reconciled') reconciled++;
      else if (outcome === 'alerted') alerted++;
    } catch (err) {
      console.error('[Reconcile] error processing stuck row:', record.tx_hash, errorMessage(err));
    }
  }

  return { ok: true, reconciled, alerted };
}

export type StuckRowOutcome = 'reconciled' | 'alerted' | 'pending' | 'skipped' | 'resolved_elsewhere';

/**
 * Reconcile ONE stuck row (the sweep above, and the M6 fulfilment worker, both use this).
 * Same rules as always: requery the provider, never re-send blindly. `pending` = still
 * genuinely processing at the provider; check again later.
 */
export async function reconcileStuckRow(record: TransactionRow, baseUrl: string): Promise<StuckRowOutcome> {
    // 🔴 THE BUG THIS FIXES: every "genuinely ambiguous, alert the operator" branch below
    // fired on EVERY sweep run for as long as a row stayed stuck — with no memory of having
    // already alerted, a row nobody has acted on yet just re-sends the identical Telegram
    // message every 5 minutes forever. STUCK_ALERTED is a sentinel, not a real error code —
    // it only ever means "an operator has already been notified about this exact row",
    // checked here and set right after each alert below. It never touches `status`, so it
    // has no effect on refund eligibility or any other admin tooling.
    if (record.error_code === 'STUCK_ALERTED') return 'skipped';

    // A verified agent's bank transfer was never sent to a provider, so there is nothing to requery:
    // asking one would read as 'no record' and could refund an order about to be paid out.
    // Queue it (idempotent) instead (src/lib/bankPayouts.ts).
    if (isManualBankOrder(record.service_id)) {
      if (record.status === 'PROCESSING' && !String(record.tx_hash || '').startsWith('preflight_')) {
        await queueBankPayout(vendInputFromRow(record, { txHash: String(record.tx_hash), explorerUrl: '', baseRate: 0 }));
      }
      return 'resolved_elsewhere';
    }
    // A verified agent's cNGN transfer: retried by the payout module (delivery only, once it has
    // swapped), never requeried at a bill provider (src/lib/cngnPayout.ts).
    if (isCngnOrder(record.service_id)) {
      if (record.status === 'PROCESSING' && !String(record.tx_hash || '').startsWith('preflight_')) {
        await deliverCngnOrder(vendInputFromRow(record, { txHash: String(record.tx_hash), explorerUrl: '', baseRate: 0 }));
      }
      return 'resolved_elsewhere';
    }

    if (!record.request_id) {
      await sendTelegramAlert(
        `🚨 *STUCK PAYMENT — NO REQUEST ID*\n\nTx \`${record.tx_hash}\` has been ${record.status} for over ${STUCK_MINUTES} min with no request_id to requery. Funds are on-chain; nothing was ever sent to VTpass. Needs manual review in the admin dashboard.\n\n👤 Wallet: \`${record.wallet_address || 'unknown'}\`\n💰 ${record.amount_usdt} ${record.token_used || 'USD₮'} (₦${record.amount_naira})`
      );
      await supabase.from('transactions').update({
        error_code: 'STUCK_ALERTED',
        api_response: 'No request_id was ever recorded — nothing was submitted to the provider before this got stuck.',
      }).eq('id', record.id);
      return 'alerted';
    }

    // ⚡ BANK transfers never touch VTpass at all — they settle through Monnify
    // (see src/lib/monnifyVend.ts). Reconciling a stuck one means asking Monnify's
    // transfer-status endpoint instead of VTpass /requery, then routing through the
    // SAME finalize function the webhook uses, so there is exactly one success/failure
    // side-effect implementation for this rail too.
    if (record.service_category === 'BANK') {
      const monnifyStatus = await requeryMonnifyTransfer(record.request_id);

      if (!monnifyStatus) {
        // Monnify has no record of this reference at all — our crash happened before the
        // initiate call ever went out (or Monnify itself is unreachable right now). Funds
        // are already on-chain; genuinely ambiguous, so alert rather than guess.
        await sendTelegramAlert(
          `🚨 *STUCK TRANSFER — MONNIFY HAS NO RECORD*\n\nTx \`${record.tx_hash}\` has been ${record.status} for over ${STUCK_MINUTES} min. Funds are already on-chain, but Monnify shows no record of reference \`${record.request_id}\`. Needs a manual decision in the admin dashboard: retry the transfer, or refund.\n\n👤 Wallet: \`${record.wallet_address || 'unknown'}\`\n💰 ₦${record.amount_naira} to ${record.network} (${record.account_number})`
        );
        await supabase.from('transactions').update({
          error_code: 'STUCK_ALERTED',
          api_response: 'Monnify has no record of this transfer reference — the initiate request may never have reached them.',
        }).eq('id', record.id);
        return 'alerted';
      }

      const outcome = classifyTransferStatus(monnifyStatus.status);

      if (outcome === 'SUCCESS') {
        await finalizeMonnifyTransfer({ txHash: record.tx_hash, reference: record.request_id, outcome: 'SUCCESS', raw: monnifyStatus.raw });
        return 'reconciled';
      } else if (outcome === 'FAILED') {
        await finalizeMonnifyTransfer({ txHash: record.tx_hash, reference: record.request_id, outcome: 'FAILED', raw: monnifyStatus.raw, failureReason: extractMonnifyFailureReason(monnifyStatus.raw) });
        return 'reconciled';
      }
      // else: PROCESSING, or NEEDS_AUTH (already alerted once at initiation) — leave it,
      // checked again next sweep.
      return 'pending';
    }

    const requeryRes = await fetch(`${baseUrl}/requery`, {
      method: 'POST',
      headers: getHeaders(),
      body: JSON.stringify({ request_id: record.request_id }),
    });
    const requeryData = await requeryRes.json();
    const actualStatus = requeryData?.content?.transactions?.status;

    if (actualStatus === 'delivered' || actualStatus === 'successful') {
      // normalizePurchasedCode: rejects VTpass's "Token : N/A" placeholder so the regex scan
      // below still gets a chance, and a real absence stays null rather than becoming "N/A".
      let dbPurchasedCode = normalizePurchasedCode(
        requeryData.purchased_code || requeryData.token ||
        requeryData.content?.transactions?.token || requeryData.content?.transactions?.purchased_code ||
        requeryData.Pin);
      if (!dbPurchasedCode && (record.service_category === 'ELECTRICITY' || record.service_category === 'EDUCATION')) {
        const tokenMatch = JSON.stringify(requeryData).match(/(?:\b|Token:?\s*)(\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4})\b/i);
        if (tokenMatch) dbPurchasedCode = tokenMatch[1].replace(/[-\s]/g, '');
      }
      const vendedUnits = requeryData.units || requeryData.content?.transactions?.units || null;

      // 🔴 POSTPAID IS EXCLUDED — see issuesTokenOrPin. A postpaid meter never gets a token,
      // so demanding one here would strand a delivered payment as permanently unreconciled.
      const requiresCode = issuesTokenOrPin(record.service_category, record.variation_code);
      if (requiresCode && !dbPurchasedCode) {
        // Delivered per VTpass, but the token/PIN isn't in the response yet — leave it for
        // the next sweep rather than completing without the thing the user actually needs.
        return 'pending';
      }

      // Atomic claim — guards against a race with the VTpass webhook or an admin-triggered
      // requery finishing this same row in parallel.
      const { data: claimed } = await supabase
        .from('transactions')
        .update({ status: 'SUCCESS', purchased_code: dbPurchasedCode, units: vendedUnits?.toString() })
        .eq('id', record.id)
        .eq('status', record.status)
        .select();

      if (!claimed || claimed.length === 0) return 'resolved_elsewhere'; // already resolved elsewhere

      const alertTokenRef = dbPurchasedCode || requeryData.content?.transactions?.transactionId || 'Success';
      const notifications: PromiseLike<unknown>[] = [];

      notifications.push(
        sendTelegramAlert(
          `✅ *RECOVERED STUCK PAYMENT*\n\nThis was ${record.status} for >${STUCK_MINUTES} min (server likely crashed mid-vend) — VTpass confirms it actually delivered. Completed now via reconciliation.\n\n🛒 *Product:* ${record.network} ${record.service_category}\n💰 ₦${record.amount_naira} (${record.amount_usdt} ${record.token_used || 'USD₮'})\n👤 *User:* ${record.account_number}\n🧾 *Ref:* ${alertTokenRef}\n🔗 \`${record.tx_hash}\``
        )
      );

      // Postpaid excluded — see issuesTokenOrPin; a postpaid meter never gets a token.
      if (issuesTokenOrPin(record.service_category, record.variation_code)) {
        const typeLabel = record.service_category === 'ELECTRICITY' ? 'Token' : 'PIN';
        notifications.push(
          sendAbaPaySms(record.phone || record.account_number, `AbaPay: Your ${record.network || record.service_category} ${typeLabel} is ${alertTokenRef}. Amount: N${record.amount_naira}. Thank you.`)
        );
      }

      if (record.customer_email) {
        notifications.push(resend.emails.send({
          from: 'AbaPay Receipts <receipts@abapays.com>',
          to: record.customer_email,
          replyTo: 'support@abapays.com',
          subject: `AbaPay Receipt - ${record.network} ${record.service_category}`,
          html: buildReceiptEmail({
            displayAmount: record.display_amount || `₦${Number(record.amount_naira).toLocaleString()}`,
            serviceLabel: `${record.network || ''} ${record.service_category || ''}`.trim(),
            serviceId: record.service_id,
            serviceCategory: record.service_category,
            variationCode: record.variation_code,
            accountNumber: record.account_number,
            cryptoCharged: `${record.amount_usdt} ${record.token_used || 'USD₮'}`,
            txHash: record.tx_hash,
            purchasedCode: dbPurchasedCode,
            units: vendedUnits ? String(vendedUnits) : null,
            referenceId: record.request_id,
            customerName: record.customer_name,
            customerAddress: record.customer_address,
          }),
        }));
      }

      const points = pointsForPayment(record);
      if (points > 0 && record.wallet_address) {
        notifications.push(supabase.rpc('award_transaction_points', { target_wallet: record.wallet_address.toLowerCase(), points_to_add: points }));
      }

      await Promise.allSettled(notifications);
      return 'reconciled';
    } else if (actualStatus === 'failed' || actualStatus === 'reversed') {
      const { data: claimed } = await supabase
        .from('transactions')
        .update({ status: 'FAILED_VENDING', error_code: 'RECONCILED_FAILED', api_response: 'VTpass confirmed failure via reconciliation requery' })
        .eq('id', record.id)
        .eq('status', record.status)
        .select();

      if (!claimed || claimed.length === 0) return 'resolved_elsewhere';

      try {
        await enqueueRefund({
          transactionId: record.id,
          txHash: record.tx_hash,
          walletAddress: record.wallet_address || '',
          tokenUsed: record.token_used || 'USD₮',
          amountCrypto: Number(record.amount_usdt),
          amountNaira: Number(record.amount_naira),
          blockchain: record.blockchain || 'CELO',
          reason: `Stuck ${record.status} row reconciled — VTpass confirmed the vend failed`,
          vtpassError: JSON.stringify(requeryData).slice(0, 300),
          userMessage: "This didn't go through in the end.",
          serviceCategory: record.service_category,
          sourceChannel: record.source_channel || 'WEB',
        });
      } catch (refundErr) {
        console.error('[Reconcile] Failed to queue refund:', refundErr);
      }

      await sendTelegramAlert(
        `❌ *RECOVERED STUCK PAYMENT — VEND FAILED*\n\nThis was ${record.status} for >${STUCK_MINUTES} min. VTpass confirms it never delivered — refund auto-queued.\n\n🛒 *Product:* ${record.network} ${record.service_category}\n👤 *User:* ${record.account_number}\n🔗 \`${record.tx_hash}\``
      );
      return 'reconciled';
    } else {
      // Neither delivered nor failed — either still genuinely processing at VTpass (leave
      // it, next sweep will re-check), or VTpass has no record of this request_id at all
      // (our crash happened before the /pay call ever went out, or /pay got an error page and
      // VTpass never took the order). Can't safely tell which from here without risking a
      // double-vend, so this alerts rather than guesses. See vtpassHasNoRecord for code 015.
      if (vtpassHasNoRecord(requeryData)) {
        await sendTelegramAlert(
          `🚨 *STUCK PAYMENT — VTPASS HAS NO RECORD*\n\nTx \`${record.tx_hash}\` has been ${record.status} for over ${STUCK_MINUTES} min. Funds are already on-chain, but VTpass's requery shows no record of request_id \`${record.request_id}\` — the order never reached VTpass, so nothing was delivered and nothing can be later. Refund it in the admin dashboard.\n\n👤 Wallet: \`${record.wallet_address || 'unknown'}\`\n💰 ${record.amount_usdt} ${record.token_used || 'USD₮'} (₦${record.amount_naira})\n🛒 ${record.network} ${record.service_category}`
        );
        await supabase.from('transactions').update({
          error_code: 'STUCK_ALERTED',
          api_response: `VTpass has no record of request ${record.request_id} (requery: ${String(requeryData?.code ?? '')} ${String(requeryData?.response_description ?? '')}`.trim() + ') — it never reached them. Nothing was delivered; safe to refund.',
        }).eq('id', record.id);
        return 'alerted';
      }
      // else: genuinely still processing at VTpass — leave alone, checked again next sweep.
    }
  return 'pending';
}
