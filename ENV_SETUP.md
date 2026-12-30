# AbaPay — Environment Variable Setup Guide

Step-by-step instructions for obtaining every environment variable AbaPay needs, whether each
provider is free or paid, and how to wire it into both local development (`.env.local`) and
production (Vercel → Project → Settings → Environment Variables).

**General rule:** any `NEXT_PUBLIC_*` variable is baked into the client bundle at build time —
changing it in Vercel requires a **redeploy** to take effect, not just a restart. Non-public
variables are read at request time by server code, but Vercel still requires a redeploy to pick
up a changed value for most deployment types.

---

## 1. App / Network Config

| Variable | Cost |
|---|---|
| `NEXT_PUBLIC_APP_MODE` | Free — just a string |
| `NEXT_PUBLIC_NETWORK` | Free — just a string|
| `NEXT_PUBLIC_FIXED_RATE` | Free — just a number |
| `NEXT_PUBLIC_APP_URL` | Free — your own domain |

No account needed. Set directly:
```
NEXT_PUBLIC_APP_MODE=sandbox        # or "live" once ready for real VTpass transactions
NEXT_PUBLIC_NETWORK=celo-sepolia    # or "celo" / "base" / "base-sepolia"
NEXT_PUBLIC_FIXED_RATE=1550.00      # fallback NGN/USD rate if the live rate lookup fails
NEXT_PUBLIC_APP_URL=https://abapays.com
```

### `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID`
**Free.**
1. Go to [cloud.reown.com](https://cloud.reown.com) (formerly WalletConnect Cloud) → sign up.
2. Create a new project, name it "AbaPay".
3. Copy the **Project ID** shown on the project dashboard.

### `NEXT_PUBLIC_WC_RELAY_URL` (optional — blocked networks)
**Free, and only needed if your users are on a network that filters WalletConnect.**

Some networks block `relay.walletconnect.org`. The relay is a WebSocket, so the block is
silent: no QR code, no error, the Connect button just sits there. There is only ONE
WalletConnect relay network — you can't switch provider — but you can change the URL your app
reaches it through.

1. Stand up a WebSocket reverse proxy on a subdomain you control, forwarding to
   `wss://relay.walletconnect.org`. **Vercel cannot do this** — its functions don't proxy
   long-lived WebSockets. Use Cloudflare Workers (free tier is enough), Fly.io, Railway, or a
   VPS with nginx `proxy_pass` plus the `Upgrade`/`Connection` headers.
2. Set `NEXT_PUBLIC_WC_RELAY_URL=wss://relay.yourdomain.com`.

Leave it unset to use WalletConnect's own relay. Relay traffic is end-to-end encrypted
between wallet and dApp, so the proxy can't read sessions — but it does become an
availability dependency, so monitor it. Confirm what's actually blocked with `/network-check`
before building the proxy: if a carrier filters by IP rather than by domain, a proxy on
different infrastructure is required.

### `ADMIN_WALLET_ADDRESSES` (optional)
Free. These are the ops wallet addresses (comma-separated) allowed to sign in to `/admin`. If
unset, the built-in ops wallet `0x36787A2D3d114b35f687D946B9F248e48d37BA5c` is the admin.
**Never put the vault owner here.** Day-to-day admin should not use the key that controls the
funds. On-chain vault actions (refunds, withdrawals, pause, relayer, tokens) still need the
owner wallet, because the contract enforces that.

The old `ADMIN_WALLET_ADDRESS` is no longer read (a warning is logged if it's still set), and
there is no fallback to the contract's on-chain owner any more. Sign-in is a Sign-In with
Ethereum message. It issues an HttpOnly session cookie (2h idle, 8h max; change the max with
`ADMIN_SESSION_TTL_MINUTES`), revocable from the dashboard's **Sign out everywhere**. This
requires migration `033_admin_sessions.sql`.

### `PAYMASTER_URL` (Base sponsored gas — optional)
**Paid** — you fund the gas being sponsored; Coinbase doesn't charge a platform fee on top, but
every sponsored transaction costs real gas from your CDP balance.
1. Sign up at [coinbase.com/developer-platform](https://www.coinbase.com/developer-platform).
2. Create a project → **Paymaster & Bundler** → copy the RPC URL (this is `PAYMASTER_URL`).
3. Under **Paymaster → Policies**, allowlist your `NEXT_PUBLIC_ABAPAY_BASE_ADDRESS` contract
   (and ideally the specific `payBill`/`approve` selectors), and fund a budget.
4. This only matters if you want Base users to pay with zero gas fees — skip it entirely for
   Celo-only operation.

---

## 2. Smart Contracts / Deploy Keys

| Variable | Cost |
|---|---|
| `CELO_PRIVATE_KEY` | Free to hold — deploying/calling contracts costs gas (a few cents in CELO per tx) |
| `RELAYER_PRIVATE_KEY` / `RELAYER_ADDRESS` | Same — gas only |
| `ABAPAY_OWNER` | Free — optional, defaults to the deployer address |
| `ETHERSCAN_API_KEY` | Free |

### `CELO_PRIVATE_KEY`
This is **your own wallet's private key** — the one that deploys and owns the contracts. Not
issued by anyone; export it from whatever wallet you use (MetaMask → Account Details → Export
Private Key, or similar). ⚠️ Never commit this file or share this key. Fund the address with a
small amount of real CELO for gas before deploying.

### `RELAYER_PRIVATE_KEY` / `RELAYER_ADDRESS`
Generate a **new, separate** wallet for this — never reuse your owner key. E.g.:
```
node -e "const {privateKeyToAccount} = require('viem/accounts'); const pk = '0x' + require('crypto').randomBytes(32).toString('hex'); console.log('Key:', pk); console.log('Address:', privateKeyToAccount(pk).address);"
```
Fund the resulting address with a small amount of CELO (gas only — it should never hold token
balances, since a leaked relayer key can only spend within on-chain allowances, not drain
anything, but there's no reason to give it more exposure than necessary).

### `ETHERSCAN_API_KEY`
**Free.**
1. Sign up at [etherscan.io](https://etherscan.io) → **My Profile → API Keys → Add**.
2. This single key works for contract verification across chains (including Celoscan) via
   Etherscan's V2 unified API — no separate Celoscan account needed.

---

## 3. `AbaPayV3` Contract Address

```
NEXT_PUBLIC_ABAPAY_CELO_ADDRESS=0x...
NEXT_PUBLIC_ABAPAY_BASE_ADDRESS=0x...
```
Free — these are just the addresses printed by `npx hardhat run scripts/deployV4.ts --network
<network>`. **This is the single source of truth for where all payments land** — the classic
contract flow, the admin dashboard's balance/refund/withdrawal tools, and x402's `payTo` all
read this same value. Keep local and production in sync; a mismatch here is exactly what caused
the x402 payTo confusion earlier — always double check Vercel's value matches what you actually
deployed.

---

## 4. Agent Identity — ERC-8004 (one-time registration)

```
ERC8004_AGENT_URI=https://<your-domain>/.well-known/agent.json
NEXT_PUBLIC_ERC8004_AGENT_ID=          # filled in AFTER registering
```
**Free** — registration only costs the gas to call `register()` (a few cents in CELO).
1. Edit `public/.well-known/agent.json` — set `endpoints[0].address` to your real
   `RELAYER_ADDRESS`.
2. Deploy so it's reachable at `https://<your-domain>/.well-known/agent.json`.
3. Set `ERC8004_AGENT_URI` to that URL.
4. `npx hardhat run scripts/register8004.ts --network sepolia` first (testnet dry run), then
   `--network celo` for real.
5. The script prints an agent ID — set `NEXT_PUBLIC_ERC8004_AGENT_ID` to it. Look it up at
   [8004scan.io](https://8004scan.io) once indexed.

---

## 5. x402 Settlement — Celo's own facilitator

```
CELO_X402_API_KEY=x402_...                 # Server-side: settles via api.x402.celo.org
CELO_X402_SETTLE_V2=1                      # Optional: settle Celo mainnet x402 in the v2 format (eip155:42220),
                                           # which lists the route in Celo's /discovery/resources catalogue
```

x402 is the **agent** rail (`/api/pay/x402`). Since 2026-11-20 AbaPay's own app never uses it: it
pays by contract call, with Celo fee abstraction in MiniPay and Valora. `NEXT_PUBLIC_X402_ENABLED`
and `NEXT_PUBLIC_BASE_X402_ENABLED` are no longer read and can be removed from Vercel.

⚠️ **Expect some wallets to warn about the signature.** x402 settles by asking the wallet to
sign an EIP-3009 `transferWithAuthorization` — permission for a third party to move the user's
tokens. Structurally that is what a drainer asks for, so wallet security scanners flag it:
**Zerion has shown AbaPay's own request as "Malicious Request — Approving this may risk total
asset loss. Proceeding is not advised."** on an ordinary bill payment, while the same payment
through the contract call showed *"No Risks Found"*. This is inherent to the protocol — the same
property that makes the payment provable on x402scan is what the scanner objects to — so it is a
trade, not a bug to fix. Support will get asked about it; the answer is that the request is
genuine and the amount and recipient shown in the wallet are the real ones.
**Free** — no billing plan required, unlike thirdweb (see below). Celo's facilitator charges
a flat **$0.001 per settlement** from a prepaid USDC credit balance instead of a percentage
cut or a subscription — you get free credits just for connecting a wallet (500 mainnet /
1,000 testnet at time of writing).

1. Go to [x402.celo.org](https://x402.celo.org) → **Connect wallet** (signs a free message,
   no gas, no transaction).
2. Copy the API key shown — **it's only displayed once**, so save it immediately
   (`CELO_X402_API_KEY`). The same key works for both `api.x402.celo.org` (mainnet) and
   `api.x402.sepolia.celo.org` (testnet), tracked as separate credit pools.
3. When credits run low, deposit USDC from the same dashboard (~$1 ≈ 1,000 credits). At 0
   credits the facilitator returns 402 until topped up — the app sends a Telegram alert when
   this happens rather than failing silently.
4. Nothing is needed client-side. The payer's EIP-3009 authorization is signed by the wallet
   the user already connected, through the app's own viem wallet client (`src/lib/x402Pay.ts`)
   — there is no second wallet SDK to configure. Wallets that cannot return a typed-data
   signature over WalletConnect (Valora is the proven case: it renders the request as "Verify
   wallet" and answers with a *connection*, not a signature) are routed to the contract call
   instead, so they pay in one prompt rather than three.

**Why not thirdweb's own facilitator?** It requires a paid billing plan just to settle on
mainnet at all (`DELEGATION_CHECK_FAILED` — "Mainnets not enabled for this account" —
otherwise), plus a ~0.3% per-transaction cut on top, and routes funds through its own server
wallet before forwarding them on rather than paying the destination directly. Celo's
facilitator has none of those drawbacks for a Celo-only app.

### 5b. x402 Settlement — Base, via Coinbase's CDP facilitator (also what feeds the Bazaar catalog)

```
CDP_API_KEY_ID=...                          # Server-side: Coinbase Developer Platform API key ID
CDP_API_KEY_SECRET=...                      # Server-side: the matching secret
NEXT_PUBLIC_ABAPAY_BASE_ADDRESS=0x...       # Already set in §3 — this is x402's payTo on Base too
```

A completely separate rail from Celo's facilitator above — different host
(`api.cdp.coinbase.com`), different auth (a short-lived Bearer JWT signed from the CDP key
pair, not an `X-API-Key`), different x402 version. `chainConfigFor('BASE')` in
`src/app/api/pay/x402/route.ts` stays dormant — `/api/pay/x402` behaves exactly as if Base
x402 doesn't exist — until **both** `CDP_API_KEY_ID` and `CDP_API_KEY_SECRET` are set. Base
x402 only ever supports USDC (Base USDT has no EIP-3009 `transferWithAuthorization`).

1. Create a CDP API key at [portal.cdp.coinbase.com](https://portal.cdp.coinbase.com) →
   **API Keys** (Secret API Key, not a wallet key).
2. Set `CDP_API_KEY_ID` / `CDP_API_KEY_SECRET` from that key.
3. Confirm `NEXT_PUBLIC_ABAPAY_BASE_ADDRESS` (§3) is the real deployed Base vault — this is the
   `payTo` the CDP facilitator settles into.

**This is also the only rail that can get AbaPay listed in Coinbase's x402 Bazaar** (the
catalog `discover_services`-style agent tools query, alongside pay.sh — see `discover_services`
in whatever agent wallet is checking). The Bazaar indexes a resource the first time a real
payment **settles through CDP's facilitator** for that URL — there's no manual submission
form. `/api/pay/x402` already declares the `extensions.bazaar` block CDP's `/validate` expects
on every challenge (see the `bazaarExtension` comment in `route.ts`), and the client
(`src/lib/x402Pay.ts`) already echoes that block back on settlement, which is the specific
thing that silently blocks cataloging when missing. So: with CDP creds configured, one real
settled Base payment through this endpoint is what triggers indexing — confirm it landed by
reading back `GET https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources` and
checking for `abapays.com`. Celo-side settlements (the default rail) are genuinely visible on
x402scan but do **not** feed the Bazaar — that catalog is CDP/Base-specific.

Separately, **pay.sh** is a second catalog some agent wallets read from; nothing in this repo
integrates with it specifically, and its own docs/onboarding (not covered here) would need
checking for how a service gets added there.

---

## 6. Supabase (Database)

```
NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=...
SUPABASE_SERVICE_ROLE_KEY=...
```
**Free tier available**, paid plans for higher usage/storage/compute — check
[supabase.com/pricing](https://supabase.com/pricing) for current tiers.
1. Sign up at [supabase.com](https://supabase.com) → **New Project**.
2. Once created: **Project Settings → API** → copy **Project URL**
   (`NEXT_PUBLIC_SUPABASE_URL`), **anon/public key** (`NEXT_PUBLIC_SUPABASE_ANON_KEY`), and
   **service_role key** (`SUPABASE_SERVICE_ROLE_KEY` — ⚠️ full DB access, server-only, never
   expose client-side).
3. Run every migration in `supabase/migrations/`, **in numeric order**, in the SQL Editor.

---

## 7. Email — Resend

```
RESEND_API_KEY=re_...
```
**Free tier available** (limited sends/month), paid plans beyond that — check
[resend.com/pricing](https://resend.com/pricing).
1. Sign up at [resend.com](https://resend.com) → **API Keys → Create API Key**.
2. Verify your sending domain (`abapays.com`) under **Domains** so `receipts@abapays.com` /
   `support@abapays.com` can actually send — unverified domains are heavily rate-limited or
   blocked.

---

## 8. AI — Claude (Anthropic)

```
ANTHROPIC_API_KEY=sk-ant-...
DEAI_INTERNAL_SECRET=<any long random string you generate yourself>
```
**Paid, pay-as-you-go** — no meaningful free tier for sustained production use; billed per
token. Check [anthropic.com/pricing](https://www.anthropic.com/pricing) for current rates.
1. Sign up at [console.anthropic.com](https://console.anthropic.com).
2. **Settings → API Keys → Create Key.**
3. Add a payment method under **Settings → Billing** — the API won't work without credits/a
   payment method attached.
4. `DEAI_INTERNAL_SECRET` isn't from Anthropic — generate it yourself:
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

---

## 9. VTpass (Bill Payment Provider)

```
VTPASS_API_KEY=...
VTPASS_PUBLIC_KEY=PK_...
VTPASS_SECRET_KEY=SK_...
VTPASS_MSG_TOKEN=VT_PK_...
VTPASS_MSG_SECRET=VT_SK_...
VTPASS_CONTACT_PHONE=0803XXXXXXX           # Nigerian contact phone VTpass requires on international top-ups (set your own)
```
**This is a commercial business relationship, not a SaaS free/paid tier.** VTpass is a Nigerian
bill-payment aggregator — you need a registered VTpass merchant/business account, and your
VTpass wallet needs to be funded (in Naira) to actually vend airtime/data/electricity/etc., since
VTpass pays the underlying telco/disco/etc. out of your float balance.
1. Sign up at [vtpass.com](https://vtpass.com) as a business/developer account.
2. Get sandbox credentials first (**Sandbox → API Keys**) for `VTPASS_API_KEY`,
   `VTPASS_PUBLIC_KEY`, `VTPASS_SECRET_KEY` — test with `NEXT_PUBLIC_APP_MODE=sandbox`.
3. Once ready for real money, apply for/fund a **live** account, get live keys, and switch
   `NEXT_PUBLIC_APP_MODE=live`.
4. `VTPASS_MSG_TOKEN` / `VTPASS_MSG_SECRET` are separate credentials for VTpass's SMS messaging
   API (used for DND-fallback SMS delivery of electricity tokens) — requested separately from
   VTpass support/dashboard.

---

## 9b. Monnify (Moniepoint's API — Bank Transfer Provider)

```
MONNIFY_MODE=sandbox
MONNIFY_API_KEY=MK_TEST_...
MONNIFY_SECRET_KEY=...
MONNIFY_CONTRACT_CODE=...
MONNIFY_SOURCE_ACCOUNT_NUMBER=...
```
Your money sits at **Moniepoint Microfinance Bank** (the actual bank holding the current/
business account), but the API that triggers transfers, verifies account numbers, and lists
banks is **Monnify** — Moniepoint Inc.'s own API product, same parent company, but **NOT the
same login as your Moniepoint business app**. Confirmed the hard way: a Moniepoint app
username/password gets "Invalid username or password combination" on Monnify — you need a
separate Monnify merchant account.
1. Sign up directly at [app.monnify.com](https://app.monnify.com) (or monnify.com's "Get
   Started" flow) — a fresh registration, not your Moniepoint app credentials. Expect a KYB
   step (CAC registration, BVN, etc.) before live/disbursement access is approved.
2. Once in, get **sandbox** credentials first from **Settings → API Keys & Webhooks** (or a
   "Developers" menu item) for `MONNIFY_API_KEY` / `MONNIFY_SECRET_KEY`; the Contract Code is
   under **Settings → Contracts** → `MONNIFY_CONTRACT_CODE`.
3. `MONNIFY_SOURCE_ACCOUNT_NUMBER` is the wallet/account number disbursements are debited
   from — shown on the same developer page as "Wallet Account Number."
4. `MONNIFY_MODE` is Monnify's **own** sandbox/live switch, deliberately separate from
   `NEXT_PUBLIC_APP_MODE` (which governs VTpass) — this lets you test Monnify sandbox
   credentials while VTpass keeps running live in production, and vice versa. Falls back to
   `NEXT_PUBLIC_APP_MODE` if unset. Set `MONNIFY_MODE=sandbox` for testing (base URL
   `sandbox.monnify.com`).
5. **Turn OFF transaction MFA/OTP approval for this API credential.** With it on, every
   transfer sits at `PENDING_AUTHORIZATION` until a human clicks an email approval link —
   incompatible with AbaPay's automated flow. Look for this under the API credential's
   security settings; the app sends a Telegram alert if it ever hits this state anyway, as a
   safety net.
6. Register a webhook — **Developers → Webhook URLs** has separate fields for *Transaction
   completion*, *Refund completion*, *Disbursement*, and *Settlement*. Put
   `https://www.abapays.com/api/monnify/webhook` specifically in the **Disbursement** field
   (verify your canonical domain first — Monnify does not follow redirects, same trap as every
   other webhook in this app). The webhook is signed with `MONNIFY_SECRET_KEY`
   (HMAC-SHA512, `monnify-signature` header) — nothing extra to generate. The webhook and the
   status check also carry the transfer's interbank Session ID, saved as
   `transactions.bank_session_id` (migration `051`) and shown on the order in Admin.
7. Once ready for real money: apply for/fund a **live** Monnify account, rotate all four values
   above to the live equivalents, and set `MONNIFY_MODE=live` (or just delete it, since it then
   falls back to `NEXT_PUBLIC_APP_MODE`, which is already `live`).

**Optional — low-balance alerting:**
```
VTPASS_LOW_BALANCE_THRESHOLD_NGN=5000    # default 5000 if unset
MONNIFY_LOW_BALANCE_THRESHOLD_NGN=5000   # default 5000 if unset
```
Free — just numbers you set yourself. `src/lib/balanceAlerts.ts` checks both providers'
float every time `/api/cleanup` runs (same external cron already recommended for the stuck-
transaction sweep) and sends a Telegram alert when either drops below its threshold, with a 6h
cooldown per provider so a cron running every few minutes doesn't spam the same warning.

**Automatic float breaker:**
```
CIRCUIT_BREAKER_ENABLED=true   # default true; set "false" to turn the breaker off
```
When VTpass answers `018` or Monnify answers `D04`, that provider's services are refused before
payment until its balance is back above the threshold above. The same thresholds decide when
sales resume. Requires migration `028_provider_circuits.sql`. Without it, the breaker never
opens, and nothing else is affected.

---

## 10. Telegram

```
TELEGRAM_BOT_TOKEN=...            # Admin alerts bot
TELEGRAM_CHAT_ID=...
TELEGRAM_ADMIN_CHAT_ID=...
TELEGRAM_WEBHOOK_SECRET=<any long random string you generate yourself>
DEAI_TELEGRAM_BOT_TOKEN=...        # The user-facing DeAI agent bot
SUPPORT_TELEGRAM_BOT_TOKEN=...     # Support ticket bot
```
**Completely free** — Telegram doesn't charge for Bot API usage at any volume.

This app uses **three separate bots** — don't mix up their tokens:
1. **Admin alerts bot** (`TELEGRAM_BOT_TOKEN`) — sends you (the operator) sale/refund/fraud
   alerts. Message [@BotFather](https://t.me/BotFather) → `/newbot` → follow the prompts → copy
   the token it gives you.
2. **DeAI agent bot** (`DEAI_TELEGRAM_BOT_TOKEN`) — the user-facing bot at `@AbaPayAgentBot`
   that lets users pay bills via chat. Same `/newbot` process with BotFather, separate bot.
3. **Support bot** (`SUPPORT_TELEGRAM_BOT_TOKEN`) — routes support tickets. Same process again.

**Chat IDs:** message your own bot (or the group you want alerts in) once, then call
`https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser — the `chat.id` field in the
response is what you need for `TELEGRAM_CHAT_ID` / `TELEGRAM_ADMIN_CHAT_ID`.

**Webhook registration (critical — this is what broke earlier):**
```
node -e "fetch('https://api.telegram.org/bot' + process.env.DEAI_TELEGRAM_BOT_TOKEN + '/setWebhook', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({url:'https://www.abapays.com/api/telegram/webhook', secret_token: process.env.TELEGRAM_WEBHOOK_SECRET})}).then(r=>r.json()).then(console.log)"
```
⚠️ **Use your actual canonical domain** (check whether it's `abapays.com` or
`www.abapays.com` by hitting either in a browser and seeing which one it redirects to —
Telegram does **not** follow redirects, so registering the wrong one silently breaks
everything). Verify anytime with:
```
curl "https://api.telegram.org/bot<DEAI_TELEGRAM_BOT_TOKEN>/getWebhookInfo"
```

---

## 11. WhatsApp Cloud API (Meta)

```
WHATSAPP_ACCESS_TOKEN=...
WHATSAPP_PHONE_NUMBER_ID=...
WHATSAPP_VERIFY_TOKEN=<any string you make up yourself>
WHATSAPP_APP_SECRET=...
```
**Free up to a monthly allowance, then paid per message** — Meta's
WhatsApp Business Platform pricing is per delivered message. Replies inside the 24-hour
customer-service window are free up to a monthly allowance per number (1,000 since
1 October 2026), then billed; templates (such as the schedule-update fallback) are billed. Check
[developers.facebook.com/docs/whatsapp/pricing](https://developers.facebook.com/docs/whatsapp/pricing)
for current rates.

**Cost controls (src/lib/whatsappBudget.ts).** Every message AbaPay sends on WhatsApp is counted
per month, and the operator gets a Telegram alert at `WHATSAPP_MONTHLY_ALERT_AT` (default 800)
and again when the free allowance (`WHATSAPP_FREE_MONTHLY_REPLIES`, default 1,000) is used up.
Each user gets `WHATSAPP_DAILY_USER_CAP` bot replies a day (default 20; `WHATSAPP_DAILY_USER_CAP_PAID`,
default 10, once the month is past the allowance). Past it they get one note pointing to Telegram
or abapays.com, then no replies until midnight WAT, so nothing more is billed. A chat waiting for
its PIN always gets through.

1. Create a Meta App at [developers.facebook.com](https://developers.facebook.com) → add the
   **WhatsApp** product.
2. Under **WhatsApp → API Setup**: copy the temporary access token to start (generate a
   permanent one later via a System User for production), and the **Phone Number ID**.
3. `WHATSAPP_VERIFY_TOKEN` isn't issued by Meta — you make it up (any random string) and enter
   the *same* string in Meta's webhook config field.
4. `WHATSAPP_APP_SECRET`: **App Settings → Basic → App Secret**.
5. **Webhook config** (same redirect trap as Telegram applies here): **WhatsApp → Configuration
   → Webhook**, callback URL `https://www.abapays.com/api/whatsapp/webhook` (verify which
   domain is canonical first), verify token = your `WHATSAPP_VERIFY_TOKEN`. Subscribe to the
   `messages` field.
6. **Secure PIN entry (optional, recommended).** Set `WHATSAPP_BUSINESS_ACCOUNT_ID` (WhatsApp
   Manager → Account tools → the WABA id) and run `node scripts/whatsapp-pin-flow.mjs --publish`.
   It creates the "AbaPay secure PIN" Flow (src/config/whatsapp-pin-flow.json) and prints its id;
   set that as `WHATSAPP_PIN_FLOW_ID`. The bot then asks for the PIN with an "Enter PIN" button
   that opens a masked WhatsApp form, so the PIN never appears in the chat. To try it before
   publishing, run the script without `--publish` and set `WHATSAPP_PIN_FLOW_MODE=draft`.
7. **Checkout form (optional, recommended — cuts a purchase from 6–8 billed replies to about 3).**
   The whole purchase (service → provider → number and plan or amount → confirm) happens in one
   WhatsApp Flow, answered live by `https://www.abapays.com/api/whatsapp/flow`. Those endpoint
   calls aren't messages, so they aren't billed.
   1. `node scripts/whatsapp-checkout-flow.mjs keys <a folder outside the repo>` generates an
      RSA-2048 key pair. Put the contents of `flow-private.pem` in Vercel as
      `WHATSAPP_FLOW_PRIVATE_KEY` (Sensitive) and redeploy.
   2. Register `flow-public.pem`: in WhatsApp Manager when setting up the Flow's endpoint ("Sign
      public key"), or `node scripts/whatsapp-checkout-flow.mjs upload-key <path>/flow-public.pem`.
   3. Create the Flow from `src/config/whatsapp-checkout-flow.json` with endpoint
      `https://www.abapays.com/api/whatsapp/flow` (WhatsApp Manager, or
      `node scripts/whatsapp-checkout-flow.mjs create`), run Meta's health check, then publish.
   4. Set `WHATSAPP_CHECKOUT_FLOW_ID` to its id. Users who send *menu*, *buy*, *pay* or a greeting
      get a "Start a payment" button. The form's DETAILS step verifies meters and smartcards with
      VTpass and stores the order server-side (`whatsapp_flow_orders`, migration 043); submitting
      it makes the engine run that stored order through its usual checks to the PIN step.

---

## 12. X (Twitter)

```
X_BEARER_TOKEN=...
X_CONSUMER_SECRET=...
X_BOT_ACCOUNT_ID=...
```
**Paid** — X's API has required a paid tier (Basic or higher) for meaningful Account
Activity/webhook access since the free tier was largely eliminated; check
[developer.x.com/en/products/x-api](https://developer.x.com/en/products/x-api) for current
plans.
1. Apply for API access at [developer.x.com](https://developer.x.com), subscribe to a paid tier
   that includes Account Activity API / webhook (DM) access.
2. Create a Project + App → **Keys and Tokens** → generate/copy the **Bearer Token**
   (`X_BEARER_TOKEN`) and **API Secret Key** (`X_CONSUMER_SECRET`).
3. `X_BOT_ACCOUNT_ID` is your bot account's numeric user ID (look it up via any "tweet ID
   lookup" tool using your bot's handle, or via the API itself).
4. **Webhook config** (same redirect trap applies): register
   `https://www.abapays.com/api/x/webhook` as the webhook URL via the Account Activity API's
   registration endpoint — this is API-driven, not a dashboard toggle, so double check the exact
   domain before registering.

---

## 13. On-Chain Webhooks — Alchemy

```
ALCHEMY_WEBHOOK_SECRET=...
ALCHEMY_CELO_WEBHOOK_SECRET=...
```
**Free tier available**, paid plans for higher request volume — check
[alchemy.com/pricing](https://www.alchemy.com/pricing).
1. Sign up at [alchemy.com](https://alchemy.com) → create an app for Base and one for Celo.
2. **Notify → Webhooks → Create Webhook** — Address Activity type, pointed at
   `https://www.abapays.com/api/webhook` (again — verify the canonical domain first).
3. Copy the **Signing Key** shown for each webhook — that's `ALCHEMY_WEBHOOK_SECRET` (Base) /
   `ALCHEMY_CELO_WEBHOOK_SECRET` (Celo).
4. Make sure the **Token** activity category is enabled, not just **External** — under Base
   sponsored-gas transactions, the top-level `to` is the bundler contract, not AbaPay directly;
   only Token-category (ERC-20 Transfer log) monitoring reliably fires regardless of call depth.

---

## 14. Cron / Maintenance

```
CRON_SECRET=<any long random string you generate yourself>
```
Free — not issued by anyone, just protects the manual `/api/cleanup` endpoint. Generate with:
`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

---

## 14c. Fulfilment worker (M6)

```
FULFILMENT_WORKER_ENABLED=true      # default; "false" makes /api/internal/jobs/run a no-op (rollback)
JOBS_BATCH_SIZE=10                  # jobs per run, max 50
HEALTHCHECK_URL_JOBS=https://hc-ping.com/<uuid>   # dead-man ping for the worker (see 14a)
```
Every proven payment gets one job in `fulfilment_jobs`, created by a database trigger in the
same transaction as the claim (migration `034_fulfilment_jobs.sql`). Usually the request
delivers the bill itself and the job just confirms it. If the request died, the worker
finishes it:
- it delivers a payment that was **never sent** to the biller;
- otherwise it **requeries** the biller, and never re-sends.

`executeVend` stamps `vend_dispatched_at` in one conditional update right before calling the
biller, so a payment is sent at most once whoever tries.

Schedule it **every minute** with the same external cron and `CRON_SECRET` as
`/api/schedules/run-instant`:

```
GET https://<your-domain>/api/internal/jobs/run   (Authorization: Bearer <CRON_SECRET>, or x-cron-secret: <CRON_SECRET>)
```

Jobs that stay unresolved after 8 attempts are parked as `needs_review` and alerted once. See
[docs/runbooks/README.md](docs/runbooks/README.md).

## Grant report — optional

Admin → Grant counts external-agent payments for the Prezenti grant (`src/lib/grantReport.ts`).
The admin, relayer, server and owner wallets are always left out; list any other AbaPay-controlled
or test wallets here so they never count:

```
GRANT_EXCLUDED_WALLETS=0xabc…,0xdef…
```

## 14a. Observability — optional

```
HEALTHCHECK_URL_CLEANUP=https://hc-ping.com/<uuid>     # /api/cleanup
HEALTHCHECK_URL_SCHEDULES=https://hc-ping.com/<uuid>   # /api/schedules/run
HEALTHCHECK_URL_INSTANT=https://hc-ping.com/<uuid>     # /api/schedules/run-instant
HEALTHCHECK_URL_ONCHAIN=https://hc-ping.com/<uuid>     # /api/cron/onchain-index
LOG_LEVEL=info                                         # debug | info | warn | error
LOG_FORMAT=                                            # "plain" for readable text instead of JSON lines
```

**Dead-man switches.** Each cron pings its URL when it finishes, and `<url>/fail` when it
finished with errors. Make a free check per job on [healthchecks.io](https://healthchecks.io)
(or a Better Stack heartbeat) with the job's schedule plus a grace period. The monitor alerts
when a ping is late, which catches a cron that has stopped running at all. With no URL set,
nothing is sent.

**Structured logs.** Money-path code logs one JSON object per line (`src/lib/log.ts`), with PINs,
API keys, signatures, `X-PAYMENT`, OTPs and secrets redacted, and emails and phones masked. Metrics are
log lines with `event: "metric"`: `payment_intents_total`, `payments_verified_total`,
`vend_outcome_total`, `facilitator_settle_latency_ms`, `relayer_gas_balance`, `refunds_pending`,
`refund_age_max_hours`, `unknown_outcome_rows` and `x402_intents_unresolved`. Add a Vercel log
drain (Project → Settings → Log Drains) to graph and alert on them. What each signal means and
what to do: [docs/runbooks/README.md](docs/runbooks/README.md).

---

## 14b. Wallet sign-in (SIWE) — optional

```
LEGACY_WALLET_SIG_ACCEPT_UNTIL=2026-10-31T00:00:00Z   # default; when the old signature format stops working
SIWE_ALLOWED_DOMAINS=                                  # extra hosts allowed in a SIWE message, comma-separated
```
Wallet-ownership proofs are Sign-In with Ethereum (EIP-4361) messages with single-use nonces
from `/api/auth/nonce`. This requires migration `032_auth_nonces.sql`. The older
`AbaPay Agent Action: …` format, still sent by SDKs before 0.4.0 (npm) / 0.3.0 (PyPI), is
accepted until `LEGACY_WALLET_SIG_ACCEPT_UNTIL` and refused after it. Push the date later to
give integrators more time. Every legacy use is logged (`legacy … signature accepted`), so
the logs show who still hasn't upgraded. `abapays.com`, `www.`, `agents.` and `rails.` are
always allowed, as are this project's Vercel previews, plus localhost outside production.

---

## 15. On-chain stats (stats.abapays.com)

No extra variables. The indexer behind stats.abapays.com reads the chain over the same RPC
endpoints as everything else (`CELO_RPC_URL` / `BASE_RPC_URL` first, then the public ones) and
writes to Supabase with the service-role key. What it needs:

* **Migrations 038–040** applied (tables `onchain_payments` and `onchain_cursors`, and
  `onchain_summary()`).
* **A 15-minute trigger:** a free cron-job.org job, `POST https://www.abapays.com/api/cron/onchain-index`
  with header `x-cron-secret: <CRON_SECRET>`. `.github/workflows/onchain-index.yml` runs the same
  call as a backup and has a manual **backfill** mode for reading history from scratch.
* **Optional:** `HEALTHCHECK_URL_ONCHAIN` (see the dead-man switches above) to be alerted if
  the index stops being fed.
* **The domain:** `stats.abapays.com` added to the Vercel project, with a CNAME at the DNS host.
  `middleware.ts` routes it to `src/app/stats/`.

---

## Quick checklist: what's actually paid

| Provider | Free tier? | Paid requirement |
|---|---|---|
| Celo / Base gas | — | Real gas costs (cents per tx), not a subscription |
| Celo x402 facilitator | Yes, free credits on connect | Flat $0.001/settlement, prepaid USDC credits |
| thirdweb | Not used | Removed: settlement is Celo/Coinbase facilitators, signing is the app's own wallet client |
| Supabase | Yes | Paid plans at higher usage |
| Resend | Yes | Paid plans at higher volume |
| Anthropic (Claude) | No meaningful free tier | Pay-as-you-go per token, always |
| VTpass | — | Business account + funded Naira float balance |
| Monnify (Moniepoint) | — | Business account + funded Moniepoint balance to disburse from |
| Telegram | Yes, always free | — |
| WhatsApp Cloud API | Yes, limited | Paid per-conversation beyond free tier |
| X (Twitter) API | No | Paid tier required for webhook/DM access |
| Alchemy | Yes | Paid plans at higher request volume |
| Etherscan | Yes, always free | — |
| WalletConnect/Reown | Yes, always free | — |
| Coinbase Paymaster | Pay-as-you-go | You fund the gas being sponsored |
