# Changelog

{% hint style="info" %}
Curated, not a raw PR dump — internal chores, reverted debug logging, and pure
test-tooling fixes are left out. Full history: [commits on
GitHub](https://github.com/investorphem/AbaPay/commits/main).
{% endhint %}

## 2026-12-12

* **Bank transfers from the reference agent.** `abapay-reference-agent` 0.3.0 adds
  `pay bank <bank code> <account> <naira>` and `banks <name>` for agents with a verified Self Agent ID.
  The account holder's name is shown with the price before anything is signed.

## 2026-12-09

* **Listed in Celo's x402 discovery catalogue.** Celo x402 payments now settle in the x402 v2
  format (`eip155:42220`, with the route's URL), so Celo's facilitator lists
  `https://agents.abapays.com/api/pay/x402` in its public catalogue:
  [api.x402.celo.org/discovery/resources](https://api.x402.celo.org/discovery/resources?payTo=0x5df8aE2B963165b735B18Ca86B1ea448d2AA032C).
  Catalogues that read it, such as vet402 and agent402, can pick AbaPay up from there.

## 2026-12-05

* **The SDKs name themselves.** `abapay-sdk` 0.5.2 (npm) and `abapay-sdk` 0.3.3 (PyPI) send
  `User-Agent: abapay-sdk/0.5.2` / `abapay-python/0.3.3`, and an optional `client` puts your agent's
  own name first (`client: "my-agent/1.0"`). The reference agent sends
  `abapay-reference-agent/0.2.0`. AbaPay can then tell which payments came through them.

* **Example phone numbers are refused before anything is charged.** The sample numbers in these
  docs (such as `08012345678`), and obvious placeholders like `08011111111`, are refused on x402
  (`EXAMPLE_NUMBER`), MCP and chat, with a message saying so. An agent that copies an example no
  longer pays for it. Error messages no longer suggest a sample number.

* **Naira as cNGN for verified agents.** An agent with a verified [Self Agent ID](self-agent-id.md)
  can send naira as cNGN straight to a wallet on Celo, over x402 (`serviceCategory: "CNGN"`) or MCP
  (`send_cngn`). AbaPay buys exactly that many naira of cNGN on Textile FX and delivers it; the
  conversion and delivery transactions come back with the payment status. A bank transfer's naira
  can be bought as cNGN the same way. MCP now has 14 tools.

## 2026-11-21

* **Self Agent ID decides what an agent gets.** Agents whose requests carry a verified
  [Self Agent ID](self-agent-id.md) can be given discount campaigns, no x402 facilitator fee and
  higher limits, each switched on by AbaPay separately; other agents keep AbaPay's standard agent
  terms. Nothing changes for customers paying in the AbaPay app. MCP and A2A agents now get
  discount campaigns only when verified.

* **Bank transfers for verified agents.** A verified agent can send naira to any Nigerian bank
  account over x402 (`serviceCategory: "BANK"`) or MCP (`list_banks`, `pay_bank_transfer`), with
  no amount limit. The account name is checked before anything is charged. The order reads
  `AWAITING_PAYOUT` until the transfer is sent, then `SUCCESS` with the transfer reference and a
  receipt, which the paying agent reads at `GET /api/agent/payout` (signed with its Self key) or
  with MCP `get_payment_status`. Agents without a verified Self Agent ID are refused before
  anything is signed.

## 2026-11-20

* **The AbaPay app pays by contract call; x402 is for agents.** Payments on abapays.com and in
  MiniPay always go through AbaPay's payment contract, an ordinary approval and payment, so wallets
  no longer show a risk warning on a routine bill. `/api/pay/x402` stays open to agents, who pay
  the published price including the x402 facilitator fee.

* **Network fees in the stablecoin you pay with.** In MiniPay and Valora on Celo, the network fee
  is paid in USDC, USD₮, USA₮ or USDm, whichever you're paying with, so no CELO is needed for gas.

* **stats.abapays.com ranges hold.** Picking 7D, 30D or 90D no longer falls back to all-time
  totals ("range totals unavailable") when the database is busy.

## 2026-11-18

* **NIM app picks the network from the number.** On nim.abapays.com, typing a phone number for
  airtime or data selects its network, as on abapays.com; a ported number can still choose
  another.

## 2026-11-05

* **abapay.eth, verified both ways.** AbaPay's agent file (`/.well-known/agent.json`) now names
  its ENS name, `abapay.eth`, whose records already point to AbaPay's ERC-8004 registrations, so
  the ENSIP-25 check passes in both directions for agent #9687 on Celo and #59561 on Base.

## 2026-10-30

* **USA₮ in the SDKs.** `abapay-sdk` 0.5.1 and `abapay` 0.3.2 (PyPI) pay in USA₮ on Celo with
  `token: "USAT"`, next to USDC and USD₮; the `abapay pay` CLIs take `--token USAT`. The x402 docs,
  quickstarts and `openapi.json` now list all three Celo tokens.

* **NIM discount.** The Nimiq Pay mini app (nim.abapays.com) has its own discount, switched on or
  off with a percentage from the admin dashboard, separate from abapays.com's campaigns. While it
  runs, each NIM order shows "NIM discount applied: X% off" at checkout, on the result, in History
  and on the receipt. While it's off, NIM orders are priced as before.

## 2026-10-25

* **AbaPay has a Self Agent ID.** It is registered on the SelfAgentRegistry as agent **#196**, backed
  by a passport proof of a real human and owned by the same wallet as ERC-8004 #9687. See
  [Self Agent ID](self-agent-id.md).

* **WhatsApp username.** AbaPay's WhatsApp agent can now be found by its username, **@abapays**,
  as well as by its number, +234 707 541 8792.

* **Reference agent.** [abapay-reference-agent](https://github.com/investorphem/abapay-reference-agent)
  is an open-source (MIT) agent that pays bills on Celo over x402, with a spending cap and
  optional Self Agent ID. See [Reference agent](reference-agent.md).

* **Fix: Node.js agents can read AbaPay's x402 price again.** The `payment-required` header had
  grown to about 22 KB, over Node's 16 KB limit, so Node's `fetch` failed before seeing the
  price. The header now carries the discovery block once instead of on every offer (about 6.5 KB).
* **`abapay-sdk` 0.5.0: Self Agent ID signing.** Pass `selfAgent` to `payBillViaX402`, call
  `agent.withSelfAgent(key)` for MCP tool calls, or set `SELF_AGENT_KEY` for the `abapay` CLI.
  Each request is signed afresh, and the result (`self_agent`) comes back with the payment.
  Bills take a `variation_code` (data, cable and exam plans), `phone` and `meter_account_type`,
  so x402 covers more than airtime. The README now opens with a Celo quickstart. See
  [Self Agent ID](self-agent-id.md). **Fix:** `payBillViaX402` now pays with the token you asked
  for on Celo; earlier versions signed the first option in the 402 challenge, so a USDT request
  paid in USDC.
* **`abapay` 0.3.1 (PyPI):** the same token fix for `pay_bill_via_x402`.

## 2026-10-13

* **Pay with NIM in Nimiq Pay.** [nim.abapays.com](https://nim.abapays.com) is AbaPay as a
  Nimiq Pay mini app: airtime, data, electricity, cable TV, exam PINs, bank transfers and
  international top-ups, paid in NIM. The price is fixed when you tap Pay, the payment is
  checked on the Nimiq chain before anything is delivered, and a failed delivery is refunded in
  NIM to the address that paid.

## 2026-10-11

* **Live on-chain stats.** [stats.abapays.com](https://stats.abapays.com), AbaPay's
  own analytics site, shows every payment into its vaults on Celo and Base,
  read directly from the chain every 15 minutes: payments, wallets, volume, rails, daily charts,
  and every transaction linked to the explorer, with a CSV download.
* **AbaPay is on Cursor.** Listed as a plugin at [cursor.directory/plugins/abapay](https://cursor.directory/plugins/abapay).
  Installing it connects AbaPay's MCP server, and Cursor runs the OAuth sign-in. AbaPay now
  accepts Cursor's sign-in callback, which used to be rejected.

## 2026-10-01

* **Wallet sign-in uses Sign-In with Ethereum (EIP-4361).** Every wallet-ownership signature
  (the app's sign-in, linking an agent, changing a PIN, creating or cancelling an automation)
  is now a standard SIWE message. It names AbaPay's website, so your wallet warns you if
  another site asks for it. It also carries a single-use code, so it can't be replayed, and
  says in plain words what you're approving. Nonces come from the new
  `GET /api/auth/nonce`.
* **SDK releases: `abapay-sdk` 0.4.0 (npm) and 0.3.0 (PyPI)** sign the new format. The old
  `AbaPay Agent Action: …` signature, used by earlier SDK versions, is still accepted
  **until 2026-10-31**, then refused. Upgrade before then.
* **Admin dashboard: separate ops wallet and revocable sessions.** Admins sign in with an ops
  wallet, not the vault owner, and get a short-lived session (2h idle, 8h max) with **Sign
  out** and **Sign out everywhere**. Vault operations still require the owner wallet, which
  the contract enforces.

## 2026-09-30

* **The in-app assistant checks who you are before touching your automations.** Listing
  schedules, cancelling one, or proposing a scheduled or multi-recipient payment now requires
  the same wallet sign-in the History tab uses. Cancelling is confirmed with its own wallet
  signature. Help and form prefill work without signing in.

* **SDK releases: `abapay-sdk` 0.3.0 (npm) and 0.2.0 (PyPI).**
  * Linking now requires a 6-digit PIN, matching the server.
  * `payBill` / `pay_bill` accept `idempotency_key`, so a retry never pays twice.
  * New `getPaymentStatus` / `get_payment_status` looks up one payment by tx hash or request
    id.

* **Sponsored gas covers AbaPay payments only.** The Base gas-sponsorship proxy now checks
  what each transaction does, and pays gas only for approving a stablecoin to the AbaPay vault,
  paying a bill, and setting the agent limit. Payers are unaffected. Other transactions are
  refused, and so is too many requests from one wallet.

* **New MCP API keys need a 6-digit PIN.** Creating a key (or changing its PIN) with 4 or 5
  digits now gets a `400`. Existing keys keep working with their current PIN. The TypeScript
  and Python SDKs check this before sending.
* **PIN lockouts hold under parallel guessing.** Every attempt is counted before the PIN is
  checked, so a burst of simultaneous guesses gets no more than the 5 allowed before the
  lockout. If the attempt counter is unreachable, the payment is refused (nothing is charged)
  instead of being let through.
* **A chat payment confirmed twice is paid once.** If the same PIN reply reaches AbaPay twice
  (a double-tap, or Telegram, WhatsApp or X redelivering a message), only the first one runs
  the payment; the second is told it's already being processed. Redelivered messages are
  also recognised by their platform id and ignored, so they no longer get a second reply.
* **`cancel_schedule` no longer cancels everything by default (MCP server 1.1.0).** Cancelling
  one schedule by `id` still needs no PIN. Cancelling several at once now needs the PIN: pass
  `provider`, or `all: true` to cancel every schedule. A call with none of `id`, `provider` or
  `all` is refused. Before, it quietly cancelled every schedule on the wallet.
* **MCP payments are safe to retry.** `pay_bill`, `pay_bill_batch` and `schedule_bill` accept
  an `idempotency_key`. A retry with the same key returns the first result instead of paying
  again, and an identical call without a key within 2 minutes is treated the same way. See
  [Retries never pay twice](mcp.md#retries-never-pay-twice).
* **New MCP tool: `get_payment_status`.** Look up one payment by its transaction hash or
  request id and get its status in plain words: delivered, still being confirmed, failed, or
  refunded, including where any refund stands. It only finds the linked wallet's own payments.

## 2026-09-29

* **x402 records every payment before any money moves.** The payment is written down before
  the facilitator is asked to settle, so a settlement can no longer happen with no record of it.
  An interrupted request is finished (or closed, if the authorization expires unspent) by a
  background reconciler that asks the token whether the authorization was spent.
* **x402 settlements are confirmed on-chain before delivery.** The facilitator's reply alone no
  longer triggers a vend: the token's own `Transfer` log (payer to vault, full amount) must be
  in the reported transaction. A settlement the chain can't confirm yet returns `202` with
  `verifying: true`. Don't pay again. See [What the retry can answer](x402.md#what-the-retry-can-answer).
* **Unpayable x402 requests are refused before settlement.** A request with no bill details, or
  signed by a different wallet than its `wallet_address`, now gets a `400` and is never charged.
  Previously it was settled and refunded.
* **`check_balance` shows the on-chain maximum per agent payment.** A new "Max per payment"
  column reports each vault's `maxAgentPaymentPerTx`. An agent payment above it is now refused up
  front, naming the limit, instead of being broadcast and reverting on-chain. That limit is now
  **50** (USDC, USD₮, USA₮) on both vaults, up from 10.
* **USDm is no longer accepted by any vault.** Pay in USDC, USD₮ or USA₮. The retired Celo
  vaults (V3 and the original V1) no longer accept any token.
* **Paused services are refused before payment on every rail.** The web app's payment API and
  the x402 endpoint now check the same service switches, and VTpass's live amount limits, that
  chat and MCP always did. That check happens before anything is signed or settled. A 402
  challenge is still returned to discovery crawlers.
* **Sales pause automatically when a provider's float runs out.** The first "insufficient
  balance" answer from VTpass or Monnify pauses that provider's services until the float is
  topped up. Payers are told "temporarily unavailable" up front instead of being charged and
  refunded.
* **"Accepted" is no longer reported as "delivered".** When the biller accepts an order but
  hasn't fulfilled it yet, or doesn't answer at all, the payment now shows as being delivered
  rather than as a success. AbaPay then confirms the real outcome with the biller. An order is
  never re-sent in that state, so it can't be delivered twice.
* **The web app's payment check is stricter.** The web app's contract-call payments are now
  verified against the vault's own `PaymentReceived` event (token, amount, account, service and
  payer), and the bill delivered is the one stored when the payment was started.

## 2026-09-23

* **x402 challenge carries a `hint` field.** A wallet that can sign EIP-3009 but has no client
  driving the challenge/sign/retry sequence now gets pointed at the ordinary guided flow
  (abapays.com, no x402 required) instead of a bare 402 with nowhere to go.

## 2026-09-21

* **Dedicated rate-limiting documentation.** Every rate-limited scope (MCP/A2A, OAuth,
  agent-link, chat, verification, Monnify, schedules) now has one canonical table — see [Rate
  limits](rate-limits.md) — instead of partial numbers scattered across call sites.
* **Listed on `awesome-mcp-servers`** (95k+ stars) under Finance & Fintech.

## 2026-09-19 — 2026-09-20

* **Homepage stat bar expanded into a fuller infrastructure dashboard.**
* **Agent-facing metadata domain canonicalized**, SDK domain defaults fixed.
* **MCP now accepts a Bearer-header `api_key`**; stale consumer-app MCP URL fixed.

## 2026-09-17 — 2026-09-18

* **x402 vends only after verifying the meter/smartcard/bank/JAMB account**, closing a gap
  where a bad-but-plausible account number would settle before the check.
* **MCP Playground listing** added to the discovery table.
* **Fees reconciled across MCP, chat, and x402** — the x402 facilitator fee now moves to
  admin-configurable, charged to the payer, with USD led in agent responses.
* **USA₮ mentioned everywhere USDC/USD₮ already were.**

## 2026-09-14 — 2026-09-16

* **`agents.abapays.com` migration completed** — the agent-first front door, Celo-only, fully
  separated from the consumer app. Stdio MCP gateway added; old deploy scripts retired.
* **ERC-8004 agent ID corrected** on the site after the migration.
* **12-chapter GitBook handbook published** at docs.abapays.com, linked into nav and footer.
* **`abapay-sdk` published to PyPI** (Python) — registry submissions in review at the time.
* **Real tool tables, live playgrounds, error codes, and a CLI** added to the agent site.

## 2026-09-11 — 2026-09-13

* **`abapay-sdk` (TypeScript) shipped to npm** — `payBillViaX402()` and `AbaPayAgent`, the two
  functions this handbook's [SDK chapter](sdk.md) documents.
* **Standalone Celo-only agent site redesign** — x402 headline, A2A, single footer, live hero
  stats read from Dune instead of hardcoded.
* **AbaPay listed on the official MCP Registry** as `io.github.investorphem/abapay`.
* **Multi-recipient batch payments** (`pay_bill_batch`) and **per-identity rate limiting** on
  spend actions shipped together.
* **Critical Next.js dependency bump** (unauthenticated RCE fix), same window.

## 2026-09-04 — 2026-09-08

* **Interactive MCP Apps cards** (SEP-1865) for receipts, history, and batch payments, with
  paginated history and `listChanged`/SSE support.
* **Exact-amount token approvals** and a proactive insufficient-balance warning on the web
  wallet flow.
* **Masonode corporate landing page** at `app.abapays.com` for Monnify KYB.

---

Earlier history — Dune dashboards, the A2A server, refund reconciliation, and the initial x402
wallet routing — is on [GitHub](https://github.com/investorphem/AbaPay/commits/main).
