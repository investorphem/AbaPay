import 'server-only';
import { supabaseAdmin as supabase } from '@/utils/supabase';
import type { PayerIdentity } from '@/lib/payerIdentityTypes';

// 📊 EXTERNAL-AGENT PAYMENTS REPORT — Prezenti grant milestone 1 (S3-F-007, Attachment A).
//
// THE CHAIN IS THE JUDGE. The payments counted are the Celo vault payments the on-chain indexer
// recorded (onchain_payments, src/lib/onchain/indexer.ts) inside the window: amount, token, payer,
// vault and time all come from the chain, whether or not AbaPay's own database has an order for
// them. The database only adds context:
//   • who the agent is (payment_client_info's declared name/ID, payer_identities' ERC-8004 / Self),
//   • which AbaPay channel made it, so the agreement's exclusions can be applied:
//       excluded  AbaPay's own web app (x402 'WEB'), its own Telegram/WhatsApp/X agent and
//                 schedules (relayer rows not from MCP/A2A), orders that weren't delivered
//                 (refunded/failed), and any wallet on the exclusion list (GRANT_EXCLUDED_WALLETS
//                 plus the admin, relayer and server wallets);
//   • an x402 payment with no AbaPay order still counts — it is on chain — flagged onchain_only.
//     A relayer ('agent' rail) payment with no order can't be told apart from AbaPay's own chat
//     agent, so it is listed as excluded rather than guessed.
//   • A REGISTERED AGENT WALLET COUNTS ON EVERY RAIL (owner's rule, 2026-11-21). A wallet the chain
//     shows as an agent (an ERC-8004 identity it owns or is the wallet of, or a Self Agent ID it is
//     the key of or owns; payer_identities, re-read by src/lib/onchain/payerRecheck.ts) is an agent
//     wallet whichever AbaPay surface it pays from, the web app's contract call included. Those
//     payments count with integration 'app'. Web-app and chat-agent payments from wallets that
//     aren't registered agents stay excluded; AbaPay's own wallets stay excluded whatever they hold.
// Agents: only payers we can name (ERC-8004, a declared name, an OAuth client) count as agents;
// unnamed payers are grouped, never one "agent" per wallet.
// AGENTS COUNT OVER THE WHOLE GRANT (owner's rule, 2026-12-06): a named agent counts if it paid
// any time from signing (GRANT_SIGNED_AT) to the end of the window. Payments, wallets, volume and
// the CSV stay inside the 30-day window.
// Targets: ≥5 agents/apps, ≥1,000 payments, ≥25 unique paying wallets, ≥$1,000 volume.

export const GRANT_TARGETS = { agents: 5, payments: 1000, wallets: 25, volumeUsd: 1000 } as const;
/** The grant agreement (S3-F-007) was signed on this day; named agents count from here. */
export const GRANT_SIGNED_AT = '2026-10-19T00:00:00Z';

export interface GrantPayment {
  tx_hash: string;
  date: string;
  token: string;
  amount: number;
  sender: string;
  recipient: string;
  agent: string;
  /** 'app': a registered agent wallet paying through AbaPay's own app or chat agent. */
  integration: 'x402' | 'MCP' | 'A2A' | 'app';
  erc8004_id: string | null;
  self_agent: string | null;
  /** The serviceType from the vault's PaymentReceived event. x402 transfers carry none on chain, so it's empty for them. */
  service: string;
  request_id: string | null;
  /** On chain, but AbaPay has no order for it. */
  onchain_only: boolean;
}

export interface GrantAgent {
  agent: string;
  /** False for the grouped bucket of payers we can't name. */
  identified: boolean;
  integrations: string[];
  erc8004_id: string | null;
  self_agent: string | null;
  payments: number;
  wallets: number;
  volume_usd: number;
  first_tx: string;
}

export interface GrantExclusions {
  excluded_wallet: number;
  abapay_web_app_or_own_agent: number;
  /** Web-app (contract call) payments from wallets that aren't registered agents. */
  app_payer_not_registered: number;
  not_delivered: number;
  relayer_without_order: number;
}

export interface GrantReport {
  from: string;
  to: string;
  source: 'onchain';
  /** When the Celo indexer last ran, and the block it had reached. */
  indexed: { block: number | null; at: string | null };
  /** Every Celo payment into the vaults in the window (every rail), before exclusions. */
  onchain_total: { payments: number; volume_usd: number };
  /** agents: named agents over the grant period; window_agents: named agents inside the window. */
  totals: { payments: number; wallets: number; volume_usd: number; agents: number; window_agents: number };
  /** From signing (or the window start, if earlier) to the window end. */
  grant_period: { from: string; to: string };
  /** Named agents that paid any time in grant_period. */
  grant_agents: GrantAgent[];
  breakdown: { recorded: number; onchain_only: number; unidentified_payments: number };
  excluded: GrantExclusions;
  targets: typeof GRANT_TARGETS;
  met: { payments: boolean; wallets: boolean; volume: boolean; agents: boolean };
  agents: GrantAgent[];
  payments: GrantPayment[];
  excluded_wallets: number;
}

const lower = (s: unknown) => String(s || '').trim().toLowerCase();
// Values per `in` filter. Hashes and wallets are 42-66 characters in the request URL; 300-500 of
// them made it too long, and the read failed (the same failure src/lib/onchain/payerRecheck.ts had).
const IN_CHUNK = 100;

/** A wallet the chain shows as an agent: an ERC-8004 identity, or a verified Self Agent ID. */
export function isRegisteredAgentWallet(p: Pick<PayerIdentity, 'erc8004_agents' | 'self_verified'> | null | undefined): boolean {
  return !!p && ((p.erc8004_agents ?? []).length > 0 || p.self_verified === true);
}
const round2 = (n: number) => Math.round(n * 100) / 100;

export function excludedWallets(): Set<string> {
  const list = [
    ...String(process.env.GRANT_EXCLUDED_WALLETS || '').split(','),
    process.env.ADMIN_WALLET_ADDRESS, ...String(process.env.ADMIN_WALLET_ADDRESSES || '').split(','),
    process.env.RELAYER_ADDRESS, process.env.THIRDWEB_SERVER_WALLET_ADDRESS, process.env.ABAPAY_OWNER,
  ];
  return new Set(list.map(lower).filter((a) => /^0x[0-9a-f]{40}$/.test(a)));
}

type OnchainRow = {
  tx_hash: string; log_index: number; block_time: string; contract: string; payer: string;
  token_symbol: string; amount_usd: number | string; rail: 'direct' | 'agent' | 'x402';
  service_type: string | null;
};
type TxRow = {
  id: string; status: string; tx_hash: string; x402_settle_tx: string | null; request_id: string | null;
  payment_method: string | null; source_channel: string | null; service_category: string | null; network: string | null;
};
type ClientRow = { transaction_id: string; declared_agent: string | null; declared_agent_id: string | null; user_agent?: string | null; client_diag: Record<string, unknown> | null };

/**
 * An x402 row stored as 'WEB' that was really an outside agent. Before 2026-10-24 (#164) an x402
 * call that didn't name its source was stored as 'WEB', so Earmark's October payments read as our
 * web app. Our web app runs in a browser and declares no agent; a row that declared an agent name
 * or ID, or came from a non-browser client (node, python-requests…), is an outside agent.
 */
function agentCalledAsWeb(client?: Pick<ClientRow, 'declared_agent' | 'declared_agent_id' | 'user_agent'> | null): boolean {
  if (!client) return false;
  if (client.declared_agent || client.declared_agent_id) return true;
  return !!client.user_agent && !/mozilla/i.test(client.user_agent);
}

/** Which agent rail a row came through, or null when it isn't an external-agent payment. */
export function externalRail(
  t: Pick<TxRow, 'payment_method' | 'source_channel'>,
  diag?: Record<string, unknown> | null,
  client?: Pick<ClientRow, 'declared_agent' | 'declared_agent_id' | 'user_agent'> | null,
): GrantPayment['integration'] | null {
  const method = String(t.payment_method || '').toUpperCase();
  const src = String(t.source_channel || '').toUpperCase();
  if (method === 'X402') return src === 'AGENT' || (src === 'WEB' && agentCalledAsWeb(client)) ? 'x402' : null;
  if (method === 'AGENT_RELAY' && (src === 'MCP' || src === 'A2A')) {
    return String(diag?.protocol || src).toUpperCase() === 'A2A' ? 'A2A' : 'MCP';
  }
  return null;
}

async function pagedRows<T>(build: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(from, from + 999);
    if (error) throw new Error(error.message);
    const rows = (data as T[]) || [];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

/** AbaPay's order for each on-chain hash, by tx_hash or (x402) x402_settle_tx. */
async function ordersByHash(hashes: string[]): Promise<Map<string, TxRow>> {
  const out = new Map<string, TxRow>();
  const cols = 'id, status, tx_hash, x402_settle_tx, request_id, payment_method, source_channel, service_category, network';
  for (let i = 0; i < hashes.length; i += IN_CHUNK) {
    const chunk = hashes.slice(i, i + IN_CHUNK);
    const [a, b] = await Promise.all([
      supabase.from('transactions').select(cols).in('tx_hash', chunk),
      supabase.from('transactions').select(cols).in('x402_settle_tx', chunk),
    ]);
    if (a.error || b.error) throw new Error(`orders read failed: ${(a.error || b.error)!.message}`);
    for (const r of [...((a.data || []) as TxRow[]), ...((b.data || []) as TxRow[])]) {
      for (const h of [lower(r.tx_hash), lower(r.x402_settle_tx)]) if (h && !out.has(h)) out.set(h, r);
    }
  }
  return out;
}

type WindowReport = Omit<GrantReport, 'grant_period' | 'grant_agents' | 'totals'> & { totals: Omit<GrantReport['totals'], 'window_agents'> };

export async function buildGrantReport(fromIso: string, toIso: string): Promise<GrantReport> {
  const window = await windowReport(fromIso, toIso);
  const periodFrom = new Date(GRANT_SIGNED_AT) < new Date(fromIso) ? GRANT_SIGNED_AT : fromIso;
  const period = periodFrom === fromIso ? window : await windowReport(periodFrom, toIso);
  const grantAgents = period.agents.filter((a) => a.identified);
  return {
    ...window,
    totals: { ...window.totals, agents: grantAgents.length, window_agents: window.totals.agents },
    met: { ...window.met, agents: grantAgents.length >= GRANT_TARGETS.agents },
    grant_period: { from: periodFrom, to: toIso },
    grant_agents: grantAgents,
  };
}

async function windowReport(fromIso: string, toIso: string): Promise<WindowReport> {
  const onchain = await pagedRows<OnchainRow>((a, b) => supabase.from('onchain_payments')
    .select('tx_hash, log_index, block_time, contract, payer, token_symbol, amount_usd, rail, service_type')
    .eq('chain', 'CELO')
    .gte('block_time', fromIso).lt('block_time', toIso)
    .order('block_time', { ascending: true }).range(a, b));

  const hashes = [...new Set(onchain.map((r) => lower(r.tx_hash)))];
  const orders = await ordersByHash(hashes);

  const orderIds = [...new Set([...orders.values()].map((o) => o.id))];
  const clients = new Map<string, ClientRow>();
  for (let i = 0; i < orderIds.length; i += IN_CHUNK) {
    const { data, error } = await supabase.from('payment_client_info').select('transaction_id, declared_agent, declared_agent_id, user_agent, client_diag').in('transaction_id', orderIds.slice(i, i + IN_CHUNK));
    if (error) throw new Error(`client info read failed: ${error.message}`);
    for (const c of (data || []) as ClientRow[]) clients.set(c.transaction_id, c);
  }
  const wallets = [...new Set(onchain.map((r) => lower(r.payer)))];
  const identities = new Map<string, PayerIdentity>();
  for (let i = 0; i < wallets.length; i += IN_CHUNK) {
    const { data, error } = await supabase.from('payer_identities').select('*').in('wallet', wallets.slice(i, i + IN_CHUNK));
    if (error) throw new Error(`payer identities read failed: ${error.message}`);
    for (const p of (data || []) as PayerIdentity[]) identities.set(p.wallet, p);
  }
  const { data: cursor } = await supabase.from('onchain_cursors').select('last_block, updated_at').eq('chain', 'CELO').maybeSingle();

  const excludedSet = excludedWallets();
  const excluded: GrantExclusions = { excluded_wallet: 0, abapay_web_app_or_own_agent: 0, app_payer_not_registered: 0, not_delivered: 0, relayer_without_order: 0 };
  const payments: GrantPayment[] = [];
  const unidentified = new Set<number>();

  for (const r of onchain) {
    const hash = lower(r.tx_hash);
    const sender = lower(r.payer);
    if (excludedSet.has(sender)) { excluded.excluded_wallet++; continue; }

    const order = orders.get(hash);
    const client = order ? clients.get(order.id) : undefined;
    const diag = client?.client_diag || null;
    const identity = identities.get(sender);
    const registered = isRegisteredAgentWallet(identity);
    let integration: GrantPayment['integration'];
    if (order && order.status !== 'SUCCESS') { excluded.not_delivered++; continue; }
    if (r.rail === 'direct') {
      // A person or an agent paying in the web app by contract call: counts only from a
      // registered agent wallet.
      if (!registered) { excluded.app_payer_not_registered++; continue; }
      integration = 'app';
    } else if (order) {
      const rail = externalRail(order, diag, client);
      if (rail) integration = rail;
      else if (registered) integration = 'app';
      else { excluded.abapay_web_app_or_own_agent++; continue; }
    } else if (r.rail === 'x402') {
      integration = 'x402';
    } else if (registered) {
      integration = 'app';
    } else {
      excluded.relayer_without_order++; continue;
    }

    const erc = identity?.erc8004_agents?.[0];
    const selfSigned = diag?.self_agent && typeof diag.self_agent === 'object' ? diag.self_agent as { status?: string; agent_id?: string } : null;
    const selfAgent = selfSigned?.status === 'verified' ? `verified #${selfSigned.agent_id}`
      : identity?.self_verified ? `verified #${identity.self_agent_id ?? '?'} (wallet)` : null;
    // A verified Self Agent ID names an agent too, even without ERC-8004 or a declared name.
    const selfId = selfSigned?.status === 'verified' ? selfSigned.agent_id : identity?.self_verified ? identity.self_agent_id : null;
    const named = erc ? `${erc.name || 'Agent'} (ERC-8004 #${erc.id})`
      : client?.declared_agent || (typeof diag?.oauth_client_name === 'string' ? `${diag.oauth_client_name} (OAuth client)` : '')
      || (selfId ? `Self Agent #${selfId}` : '');
    const agent = named || (order ? `Unidentified ${integration} payers` : 'Unidentified x402 payers (no AbaPay order)');
    if (!named) unidentified.add(payments.length);

    payments.push({
      tx_hash: hash, date: r.block_time, token: r.token_symbol, amount: Number(r.amount_usd) || 0,
      sender, recipient: lower(r.contract), agent, integration,
      erc8004_id: erc?.id ?? client?.declared_agent_id ?? null, self_agent: selfAgent,
      service: r.service_type || '',
      request_id: order?.request_id ?? null, onchain_only: !order,
    });
  }

  const byAgent = new Map<string, GrantAgent & { _wallets: Set<string>; _int: Set<string> }>();
  payments.forEach((p, i) => {
    const a = byAgent.get(p.agent) || { agent: p.agent, identified: !unidentified.has(i), integrations: [], erc8004_id: p.erc8004_id, self_agent: p.self_agent, payments: 0, wallets: 0, volume_usd: 0, first_tx: p.tx_hash, _wallets: new Set(), _int: new Set() };
    a.payments++; a.volume_usd += p.amount; a._wallets.add(p.sender); a._int.add(p.integration);
    a.self_agent = a.self_agent || p.self_agent; a.erc8004_id = a.erc8004_id || p.erc8004_id;
    byAgent.set(p.agent, a);
  });
  const agents = [...byAgent.values()].map(({ _wallets, _int, ...a }) => ({ ...a, wallets: _wallets.size, integrations: [..._int], volume_usd: round2(a.volume_usd) }))
    .sort((x, y) => Number(y.identified) - Number(x.identified) || y.payments - x.payments);

  const identifiedAgents = agents.filter((a) => a.identified).length;
  const volume = round2(payments.reduce((s, p) => s + p.amount, 0));
  const walletCount = new Set(payments.map((p) => p.sender)).size;
  return {
    from: fromIso, to: toIso, source: 'onchain',
    indexed: { block: cursor?.last_block != null ? Number(cursor.last_block) : null, at: cursor?.updated_at ?? null },
    onchain_total: { payments: onchain.length, volume_usd: round2(onchain.reduce((s, r) => s + (Number(r.amount_usd) || 0), 0)) },
    totals: { payments: payments.length, wallets: walletCount, volume_usd: volume, agents: identifiedAgents },
    breakdown: {
      recorded: payments.filter((p) => !p.onchain_only).length,
      onchain_only: payments.filter((p) => p.onchain_only).length,
      unidentified_payments: unidentified.size,
    },
    excluded,
    targets: GRANT_TARGETS,
    met: { payments: payments.length >= GRANT_TARGETS.payments, wallets: walletCount >= GRANT_TARGETS.wallets, volume: volume >= GRANT_TARGETS.volumeUsd, agents: identifiedAgents >= GRANT_TARGETS.agents },
    agents, payments, excluded_wallets: excludedSet.size,
  };
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** The CSV the final report attaches: one row per counted payment, every figure from the chain. */
export function grantReportCsv(report: GrantReport): string {
  const head = ['tx_hash', 'date', 'token', 'amount', 'sender', 'recipient', 'agent', 'integration', 'erc8004_id', 'self_agent', 'service', 'celoscan'];
  const lines = report.payments.map((p) => [p.tx_hash, p.date, p.token, p.amount, p.sender, p.recipient, p.agent, p.integration, p.erc8004_id, p.self_agent, p.service, `https://celoscan.io/tx/${p.tx_hash}`].map(csvCell).join(','));
  return [head.join(','), ...lines].join('\n') + '\n';
}
