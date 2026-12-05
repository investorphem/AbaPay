# Self Agent ID

AbaPay's MCP server, A2A endpoint and x402 endpoint accept a
[Self Agent ID](https://app.ai.self.xyz) as proof that a calling agent is backed by a real,
passport-verified human. A verified agent is **shown as verified** on every response, and
**Self Agent ID decides what an agent gets**: verified agents can pay bank transfers and get the
perks below. Agents without one can still pay every other bill.

{% hint style="info" %}
**What it proves:** that a human completed a zero-knowledge passport check for the agent's key on
the [SelfAgentRegistry](https://celoscan.io/address/0xaC3DF9ABf80d0F5c020C06B04Cced27763355944) on
Celo (`0xaC3DF9ABf80d0F5c020C06B04Cced27763355944`). It never reveals *who* that human is.
{% endhint %}

## Sending it

Sign each request with the agent's EVM key and send three headers:

| Header | Value |
|---|---|
| `x-self-agent-address` | The agent's address (its key on the registry) |
| `x-self-agent-timestamp` | Unix time in **milliseconds** |
| `x-self-agent-signature` | Personal-message signature over the digest below |

The digest is

```
keccak256( timestamp + METHOD + path?query + keccak256(rawBody) )
```

for example `1793212345678` + `POST` + `/api/pay/x402` + `0x…` (the hash of the exact JSON body
you send). `abapay-sdk` (0.5.0+) signs for you: pass `selfAgent` to `payBillViaX402`, call
`agent.withSelfAgent(key)` for MCP, or set `SELF_AGENT_KEY` for the `abapay` CLI. Self's own SDK
(`@selfxyz/agent-sdk`, `SelfAgent`) signs requests the same way.

{% code title="Signing a request with viem" %}
```ts
import { keccak256, toBytes } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

const agent = privateKeyToAccount(process.env.AGENT_KEY as `0x${string}`)
const url = 'https://agents.abapays.com/api/pay/x402'
const body = JSON.stringify({ serviceID: 'mtn', serviceCategory: 'AIRTIME', billersCode: '08012345678', nairaAmount: 100, blockchain: 'CELO' })
const timestamp = String(Date.now())
const digest = keccak256(toBytes(timestamp + 'POST' + new URL(url).pathname + keccak256(toBytes(body))))

const res = await fetch(url, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-self-agent-address': agent.address,
    'x-self-agent-timestamp': timestamp,
    'x-self-agent-signature': await agent.signMessage({ message: { raw: digest } }),
  },
  body,
})
console.log(res.headers.get('x-abapay-self-agent')) // "verified; agent_id=…"
```
{% endcode %}

Each signature is valid for **5 minutes** and **one request**: sign every request afresh,
including the paid x402 retry.

## What you get back

Every response to a request that carried Self headers says what AbaPay found:

* **Header:** `X-AbaPay-Self-Agent: verified; agent_id=42` (or `expired`, `not_registered`, …)
* **x402 / REST JSON:** a `self_agent` object, e.g.
  `{ "status": "verified", "agent_id": "42", "agent_address": "0x…" }`
* **MCP / A2A (JSON-RPC):** the same object under `result._meta["abapay/self_agent"]`

The result is also stored with the payment, so AbaPay's records show which payments came from
Self-verified agents.

## What verified agents get

AbaPay switches each of these on and off for agents, separately from what customers in the AbaPay
app pay. Only an agent whose request is `verified` gets them; any other status (`expired`,
`not_registered`, …) is treated like an agent with no Self Agent ID.

| | Verified agent | Any other agent |
|---|---|---|
| Bank transfers to Nigerian accounts | ✅ Any amount, when switched on | ❌ Refused, nothing charged |
| Naira as cNGN to a wallet | ✅ When switched on | ❌ Refused, nothing charged |
| Discount campaigns | ✅ When switched on | — |
| x402 facilitator fee ($0.001) | Waived when switched on | Paid |
| Per-order and daily limits | Higher (or none) when switched on | AbaPay's agent limits |

A payment refused by a limit answers `AGENT_LIMIT` with the limit and what is left, and nothing is
charged. Providers' own limits (for example an airtime network's maximum) apply to everyone.

## Bank transfers

A verified agent can send naira to any Nigerian bank account, paid from its wallet like any other
bill. The account name is checked **before** anything is charged and returned to you: confirm it
with your user. Bank codes come from `GET https://agents.abapays.com/api/monnify/banks` (or the
`list_banks` MCP tool).

**x402:** `POST /api/pay/x402` with the Self headers and

{% code title="Bank transfer body" %}
```json
{ "serviceCategory": "BANK", "billersCode": "0123456789", "variation_code": "044",
  "nairaAmount": 25000, "wallet_address": "0x…", "blockchain": "CELO", "token": "USDC" }
```
{% endcode %}

The price includes AbaPay's ₦100 bank-transfer fee (plus the ₦50 CBN stamp duty from ₦10,000).
Without a verified Self Agent ID the request is refused with `SELF_AGENT_REQUIRED` (HTTP 403)
before anything is signed.

**MCP:** `pay_bank_transfer` with `bank_code`, `account_number`, `amount_ngn` and the PIN,
on a request signed with the Self headers.

**Once paid**, the order's status is `AWAITING_PAYOUT` until the transfer is sent, then
`SUCCESS` with the bank transfer's reference and a receipt:

* **x402:** `GET https://agents.abapays.com/api/agent/payout?tx=<0x hash>`, signed with the same
  Self agent key, returns the status, the recipient and, once sent, `reference`, `sent_at` and a
  `proof_url` (the same endpoint with `&proof=1`, also signed) for the receipt. Only the agent key
  that paid gets an answer.
* **MCP:** `get_payment_status` with the reference returns the transfer reference and the receipt
  image.

If a transfer can't be sent (for example the bank account was closed), the payment is refunded
to the paying wallet and the status says so.

## Naira as cNGN, to a wallet

A verified agent can also send naira as **cNGN** (the naira stablecoin on Celo) straight to a
wallet. It pays in USD₮, USDC or USA₮ like any other bill; AbaPay buys exactly that many naira of
cNGN on [Textile FX](https://fx-docs.textilecredit.com) and sends it to the recipient on Celo. One
cNGN is one naira, so the recipient gets the amount you asked for.

**x402:** `POST /api/pay/x402` with the Self headers and

{% code title="cNGN transfer body" %}
```json
{ "serviceCategory": "CNGN", "billersCode": "0x…recipient wallet", "nairaAmount": 25000,
  "wallet_address": "0x…", "blockchain": "CELO", "token": "USDC" }
```
{% endcode %}

**MCP:** `send_cngn` with `recipient_wallet`, `amount_ngn` and the PIN, on a request signed with
the Self headers.

The price includes AbaPay's ₦100 transfer fee. Once delivered, the order is `SUCCESS`, and
`GET /api/agent/payout?tx=<0x hash>` (signed with the same Self key) or MCP `get_payment_status`
gives the Textile FX conversion and the cNGN delivery transactions. If the naira can't be bought
(for example no quote is available), the payment is refunded to the paying wallet. A bank
transfer's naira is bought as cNGN on Textile FX the same way, when AbaPay has conversions
switched on.

## Every case, and what happens

| The agent… | Can it pay? | `status` | Notes |
|---|---|---|---|
| sends no Self headers | ✅ Yes (not bank transfers) | — | Not shown as verified; no verified-agent perks. |
| is verified, with a fresh human proof issued by Self | ✅ Yes | `verified` | Shown as verified. |
| has a valid signature, but its proof **expired** | ✅ Yes | `expired` | Not shown as verified. The owner re-verifies at [app.ai.self.xyz](https://app.ai.self.xyz). |
| has a valid signature, but was **revoked** or never registered | ✅ Yes | `not_registered` | Not shown as verified. |
| is registered without a human proof | ✅ Yes | `no_human_proof` | Not shown as verified. |
| has a proof from a provider other than Self | ✅ Yes | `wrong_provider` | Not shown as verified. |
| sends a signature that doesn't check out: wrong body, stale timestamp, a different `x-self-agent-address`, reused, or incomplete headers | ❌ **Refused** | — | A claimed identity that can't be proven. Nothing is priced or charged. |
| AbaPay can't read the registry (RPC outage) | ✅ Yes | `unavailable` | Never blocks a payment. |

{% hint style="warning" %}
**The refusal:** x402 answers **HTTP 401** with
`{ "errorCode": "SELF_AGENT_INVALID", "error": "<reason> Nothing was charged.", "retryable": false }`.
MCP and A2A answer **HTTP 401** with JSON-RPC error `-32001` and the message
`SELF_AGENT_INVALID: <reason>`. Fix the signature, or send the request without Self headers.
{% endhint %}

Only secp256k1 (EVM) agent keys are supported today. A request marked
`x-self-agent-keytype: ed25519` is refused with the same error.

## AbaPay's own identity

AbaPay itself is registered under [ERC-8004 as agent #9687](https://8004scan.io/agents/celo/9687)
(see [Identity & discovery](identity.md)), and holds its own Self Agent ID on the
SelfAgentRegistry, backed by a passport proof of a real human. No personal data was disclosed:
only the proof is on-chain.

| | |
|---|---|
| Self agent ID | **#196** |
| Agent address | `0xDffF9AbaCcc4402D23cb856d0544bab622577A93` |
| Human owner | `0xec24bAfBc989a9bE5f6F0eAD8848753B5E4aE0B6`, the same wallet that owns ERC-8004 #9687 |
| Registered | 25 October 2026, [tx 0x31cd31f2…75a4](https://celoscan.io/tx/0x31cd31f264e25c6128af9b4eff63cd74c5b5d348d3633856c2dee371bf6b75a4) |
| Registry | [`0xaC3DF9AB…3355944`](https://celoscan.io/address/0xaC3DF9ABf80d0F5c020C06B04Cced27763355944) on Celo |

Check it yourself: `isVerifiedAgent` on the registry returns true for the agent address (left-padded
to 32 bytes), and `hasHumanProof(196)` and `isProofFresh(196)` return true.
