import { userAgent } from "./userAgent.js";
import { getAddress } from "viem";
import { createSiweMessage } from "viem/siwe";
import type { Signer } from "./types.js";
import { AbaPayError } from "./types.js";
import { DEFAULT_BASE_URL } from "./x402.js";
import { selfAgentHeaders, type SelfAgentKey } from "./selfAgent.js";

// ⚡ THE OTHER WAY IN — a reusable version of examples/agent-quickstart.mjs (verified live
// against production 2026-09-11: a throwaway key ran this exact request shape, got a real
// api_key back, called check_balance with it, then unlinked itself). Unlike x402.ts, this path
// links a wallet ONCE (a signature, not a deposit) and then calls the fuller MCP tool catalog
// with an api_key + a PIN on every payment — see https://agents.abapays.com/#a2a for why the
// two paths have genuinely different trust models.

export type ApprovedChain = "CELO" | "BASE";

export interface LinkParams {
  signer: Signer & { signMessage: (args: { message: string }) => Promise<`0x${string}`> };
  /** 6 digits. Yours to pick; AbaPay never generates or stores it in recoverable form. */
  pin: string;
  approvedChain?: ApprovedChain;
  approvedToken?: string;
  /** Shown in AbaPay's Agent Hub UI so a human can tell which integration minted this key. */
  label?: string;
  baseUrl?: string;
}

interface LinkResponse {
  success: boolean;
  api_key?: string;
  message?: string;
}

interface McpCallResponse {
  result?: { content?: { type: string; text?: string }[] };
  error?: { message?: string };
}

/**
 * A linked AbaPay agent session — one api_key, reusable across as many tool calls as needed.
 * Get one via {@link AbaPayAgent.link}.
 */
export class AbaPayAgent {
  private constructor(
    public readonly apiKey: string,
    public readonly walletAddress: string,
    private readonly baseUrl: string,
    private readonly selfAgent?: SelfAgentKey,
  ) {}

  /**
   * The same session, with every MCP call signed by a Self Agent ID (the agent key registered at
   * https://app.ai.self.xyz). AbaPay shows the result on each response and with each payment.
   */
  withSelfAgent(key: SelfAgentKey): AbaPayAgent {
    return new AbaPayAgent(this.apiKey, this.walletAddress, this.baseUrl, key);
  }

  /**
   * Prove ownership of a wallet with a plain signed message (no OAuth, no browser) and mint an
   * Agent Hub api_key. This does NOT grant AbaPay any spending allowance by itself — that's a
   * separate on-chain step (`approve` + `setSpendingAllowance`, see README.md's AbaPayV4
   * section or `examples/agent-quickstart.mjs`), deliberately left to the caller rather than
   * done here, since it moves the caller's own funds and shouldn't happen implicitly inside a
   * "just log in" call.
   *
   * @throws {AbaPayError} if the signature is rejected or the PIN is malformed.
   */
  static async link(params: LinkParams): Promise<AbaPayAgent> {
    const { signer, pin, approvedChain = "CELO", approvedToken, label, baseUrl = DEFAULT_BASE_URL } = params;
    if (!/^\d{6}$/.test(pin)) {
      throw new AbaPayError("PIN must be 6 digits.");
    }

    // Sign-In with Ethereum (EIP-4361): the message names AbaPay's domain, carries a single-use
    // nonce from /api/auth/nonce, and states what's being approved, so the signature can't be
    // replayed or reused on another site. Same message the AbaPay app signs (src/lib/siwe.ts).
    const root = baseUrl.replace(/\/$/, "");
    const nonceRes = await fetch(`${root}/api/auth/nonce?purpose=action`, { headers: { "User-Agent": userAgent() } });
    const nonceData = (await nonceRes.json().catch(() => ({}))) as { nonce?: string; message?: string };
    if (!nonceRes.ok || !nonceData.nonce) {
      throw new AbaPayError(nonceData.message || `Could not start wallet verification (HTTP ${nonceRes.status}).`);
    }
    const origin = new URL(root);
    const now = new Date();
    const message = createSiweMessage({
      domain: origin.host,
      uri: origin.origin,
      address: getAddress(signer.address),
      chainId: approvedChain === "BASE" ? 8453 : 42220,
      nonce: nonceData.nonce,
      version: "1",
      issuedAt: now,
      expirationTime: new Date(now.getTime() + 5 * 60 * 1000),
      statement: "Link an AI agent or chat account to this wallet, protected by the PIN you chose. It does not move any money by itself.",
      resources: ["abapay:action:POST:/api/agent/link"],
    });
    const signature = await signer.signMessage({ message });

    const res = await fetch(`${root}/api/agent/link`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": userAgent(),
        "x-wallet-address": signer.address,
        "x-wallet-signature": signature,
        // base64 because a header can't carry the message's newlines.
        "x-wallet-siwe": Buffer.from(message, "utf8").toString("base64"),
      },
      body: JSON.stringify({
        wallet_address: signer.address,
        channel: "MCP",
        pin,
        approved_chain: approvedChain,
        approved_token: approvedToken,
        mcp_key_label: label || "abapay-sdk",
      }),
    });
    const data = (await res.json()) as LinkResponse;
    if (!data.success || !data.api_key) {
      throw new AbaPayError(data.message || `Link failed (HTTP ${res.status}).`, undefined, data);
    }
    return new AbaPayAgent(data.api_key, signer.address, baseUrl);
  }

  /** Reattach to an api_key minted earlier (e.g. one saved from a previous {@link link} call) — no new signature needed. */
  static fromApiKey(apiKey: string, walletAddress: string, baseUrl = DEFAULT_BASE_URL): AbaPayAgent {
    return new AbaPayAgent(apiKey, walletAddress, baseUrl);
  }

  /** Low-level: call any MCP tool by name. `checkBalance`/`payBill`/etc. below cover the common ones with typed args. */
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const url = `${this.baseUrl.replace(/\/$/, "")}/api/mcp`;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: { api_key: this.apiKey, ...args } },
    });
    const self = this.selfAgent ? await selfAgentHeaders(this.selfAgent, { method: "POST", url, body }) : {};
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": userAgent(), ...self },
      body,
    });
    const data = (await res.json()) as McpCallResponse;
    if (data.error) throw new AbaPayError(data.error.message || "MCP tool call failed.", undefined, data);
    const text = data.result?.content?.find((c) => c.type === "text")?.text;
    if (text === undefined) throw new AbaPayError("MCP tool returned no text content.", undefined, data);
    return text;
  }

  checkBalance(chain: ApprovedChain = "CELO"): Promise<string> {
    return this.callTool("check_balance", { chain });
  }

  payBill(args: {
    pin: string;
    service: string;
    provider: string;
    account_number: string;
    amount_ngn: number;
    chain?: ApprovedChain;
    token?: string;
    variation_code?: string;
    /** A unique id for THIS payment (8-128 chars, e.g. crypto.randomUUID()). Retrying with the
     *  same key returns the first result instead of paying twice. Strongly recommended. */
    idempotency_key?: string;
  }): Promise<string> {
    return this.callTool("pay_bill", args);
  }

  scheduleBill(args: Record<string, unknown>): Promise<string> {
    return this.callTool("schedule_bill", args);
  }

  transactionHistory(args: Record<string, unknown> = {}): Promise<string> {
    return this.callTool("transaction_history", args);
  }

  /** One payment's status by tx hash or request id: delivered, still confirming, failed or refunded. */
  getPaymentStatus(reference: string): Promise<string> {
    return this.callTool("get_payment_status", { reference });
  }
}
