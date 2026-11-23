# Lunex DEX — API Reference

> REST API + WebSocket for the Lunex DEX. Base URL: `/api/v1`

**Authentication:** Most write operations require an `sr25519` wallet signature. Admin operations require `Authorization: Bearer <ADMIN_SECRET>`. AI Agent operations require `X-API-Key: <agent-key>`.

**Private reads (🔏 on `GET`/read endpoints)** accept either a per-request wallet signature (`nonce`, `timestamp`, `signature`) **or** a read-session bearer (`Authorization: Bearer lxs1.…`) obtained once via [`POST /auth/session`](#read-sessions). Read sessions never authorize writes.

---

## Table of Contents

- [Read Sessions](#read-sessions)
- [Pairs](#pairs)
- [Orders](#orders)
- [Trades](#trades)
- [Orderbook](#orderbook)
- [Candles](#candles)
- [Smart Router](#smart-router)
- [Social](#social)
- [Copy Trade](#copy-trade)
- [Margin](#margin)
- [Affiliate](#affiliate)
- [AI Agents](#ai-agents)
- [Asymmetric Orders](#asymmetric-orders)
- [Token Listing](#token-listing)
- [Governance](#governance)
- [WebSocket Channels](#websocket-channels)
- [Error Responses](#error-responses)

---

## Read Sessions

One wallet signature unlocks private **reads** for 8 hours. Every state-changing
or fund-moving endpoint (orders, cancels, deposits, withdrawals, votes,
registrations, profile updates, favorite add/remove, …) still requires its own
wallet signature — a read-session bearer is ignored by those routes.

### `POST /auth/session` 🔏 Signature

Exchange one `sr25519` signature for a read-only session token. Rate limited
(30 req/min per IP).

The signed message is the standard wallet-action message with action
`auth.session` (single-use nonce, ±5 min timestamp window):

```text
lunex-auth:auth.session
address:<address>
nonce:<nonce>
timestamp:<unix ms>
```

**Body:**
```json
{
  "address": "5GrwvaEF...",
  "nonce": "a1b2c3d4e5f6",
  "timestamp": 1735000000000,
  "signature": "0x..."
}
```

**Response `201`:**
```json
{
  "token": "lxs1.<base64url claims>.<base64url HMAC-SHA256>",
  "tokenType": "Bearer",
  "scope": "read",
  "expiresAt": 1735028800000
}
```

Token claims: `{ "v": 1, "sub": "<address>", "scope": "read", "iat": <unix s>, "exp": <unix s>, "sid": "<session id>" }`.
The token is signed server-side with `SESSION_SECRET` (required in production).

Errors: `400` validation, `401` invalid / expired / replayed signature or blocked wallet.

### `POST /auth/session/revoke`

Revoke the session presented in `Authorization: Bearer lxs1.…` (e.g. on wallet
disconnect). The session id stays revoked until the token's own expiry.

**Response `200`:** `{ "revoked": true }` — `401` if the token is already invalid, expired or revoked.

### Using the session on private reads

Send `Authorization: Bearer <token>` and omit `nonce`/`timestamp`/`signature`:

```http
GET /api/v1/orders?makerAddress=5GrwvaEF...&status=OPEN
Authorization: Bearer lxs1.eyJ2Ijox...
```

The session's `sub` must equal the address being read (exact, case-sensitive
SS58 match). Responses: `401 { "error": "Invalid or expired session" }` when the
token is invalid, expired or revoked; `401 { "error": "Session not valid for this address" }`
on an address mismatch. Requests without a bearer keep the signed-read
behaviour, with the proof in the headers (below).

#### Signed reads: proof in headers

A signed `GET` read sends its proof in the request headers:

```http
X-Lunex-Nonce: <single-use nonce>
X-Lunex-Timestamp: <unix ms>
X-Lunex-Signature: <sr25519 signature>
```

Mutations that sign in the JSON body keep doing so. A proof that arrives only in
the query string (`?nonce=...&signature=...`) is refused with
`400 { "error": "...", "code": "SIGNED_PROOF_IN_URL" }` before the nonce is
consumed; the response never echoes the signature. The same applies to a
`timestamp` in the query when the nonce or signature already travel in the
headers. When all three headers are present they win; a query that carries none
of the proof parts is ordinary filtering and is left alone.

Read-session bearer tokens and agent API keys work as before when the URL carries
no proof. A request that sends a bearer token together with a `nonce` or
`signature` in the query is still refused with `SIGNED_PROOF_IN_URL`. This also
covers the public `GET /social/leaders/*` reads that take `viewerAddress`: with a
proof in the query they answer 400 instead of falling back to public data; omit
`viewerAddress` (or send the headers) to get the public or personalised view.

Deprecation window: set `ALLOW_QUERY_SIGNED_READS=true` to accept the proof in
the query string again (default `false` in every environment).

Endpoints accepting a read session: `GET /orders`, `GET /trades?address=`,
`GET /margin`, `GET /rewards/pending`, `GET /rewards/history`,
`GET /affiliate/code|dashboard|tree|payouts`, `GET /copytrade/positions`,
`GET /copytrade/activity`, `GET /social/following`, `viewerAddress` reads on
`GET /social/leaders/:leaderId` and `GET /social/leaders/by-address`,
`POST /governance/vote/check`, `GET /governance/vote/history`,
`GET /asymmetric/strategies`, `GET /asymmetric/strategies/:id`,
`GET /asymmetric/strategies/:id/logs`, `GET /listing/owner/:address`,
`GET /agents/by-wallet/:address`, `GET /strategies/followed/:address`,
`GET /user/:address/favorites`.

---

## Pairs

### `GET /pairs`

List all active trading pairs.

**Response `200`:**
```json
{
  "pairs": [
    {
      "symbol": "LUNES/LUSDT",
      "baseToken": "WLUNES",
      "quoteToken": "LUSDT",
      "pairAddress": "5GrwvaEF...",
      "isActive": true,
      "lastPrice": "0.0821",
      "volume24h": "142500.00"
    }
  ]
}
```

---

### `GET /pairs/:symbol/ticker`

Get 24h ticker for a pair.

**Parameters:**
| Name | Type | Required | Description |
|------|------|----------|-------------|
| `symbol` | string | Yes | Pair symbol (e.g. `LUNES/LUSDT`) |

**Response `200`:**
```json
{
  "symbol": "LUNES/LUSDT",
  "lastPrice": "0.0821",
  "priceChange24h": "0.0012",
  "priceChangePct24h": "1.48",
  "high24h": "0.0850",
  "low24h": "0.0800",
  "volume24h": "142500.00",
  "trades24h": 387
}
```

---

### `GET /pairs/on-chain` ⛔ Admin

Fetch all pairs from the Factory smart contract.

**Headers:** `Authorization: Bearer <ADMIN_SECRET>`

---

### `POST /pairs/register` ⛔ Admin

Register a new on-chain pair in the database.

**Body:**
```json
{ "symbol": "TOKEN/LUSDT", "pairAddress": "5Abc..." }
```

---

### `PATCH /pairs/:symbol/sync` ⛔ Admin

Sync pair data from on-chain state.

---

## Orders

### `POST /orders`

Place a new order. Requires wallet signature.

**Body:**
```json
{
  "pairSymbol": "LUNES/LUSDT",
  "side": "BUY",
  "type": "LIMIT",
  "price": "0.0810",
  "amount": "1000",
  "timeInForce": "GTC",
  "nonce": "1741612800001",
  "signature": "0x...",
  "makerAddress": "5GrwvaEF..."
}
```

**Response `201`:**
```json
{
  "order": {
    "id": "ord_abc123",
    "status": "OPEN",
    "pairSymbol": "LUNES/LUSDT",
    "side": "BUY",
    "type": "LIMIT",
    "price": "0.0810",
    "amount": "1000",
    "filledAmount": "0",
    "remainingAmount": "1000",
    "createdAt": "2026-03-10T11:00:00Z"
  }
}
```

**Order types:** `LIMIT`, `MARKET`, `STOP_LIMIT`, `STOP_MARKET`
**Time in force:** `GTC` (Good Till Cancel), `FOK` (Fill or Kill), `IOC` (Immediate or Cancel)

---

### `DELETE /orders/:id`

Cancel an open order. Requires wallet signature.

**Body:**
```json
{ "makerAddress": "5GrwvaEF...", "signature": "0x..." }
```

**Response `200`:** Cancelled order object.

---

### `GET /orders`

List orders for a wallet address.

**Query parameters:**
| Name | Type | Default | Description |
|------|------|---------|-------------|
| `makerAddress` | string | required | Wallet address |
| `status` | string | all | `OPEN`, `FILLED`, `CANCELLED`, `PARTIALLY_FILLED` |
| `limit` | number | 50 | Max results (≤ 200) |
| `offset` | number | 0 | Pagination offset |

---

## Trades

### `GET /trades/:symbol`

Recent trades for a pair.

**Query:** `limit` (default 50, max 200)

**Response `200`:**
```json
{
  "trades": [
    {
      "id": "trd_xyz",
      "pairSymbol": "LUNES/LUSDT",
      "price": "0.0821",
      "amount": "500",
      "side": "BUY",
      "executedAt": "2026-03-10T10:55:00Z"
    }
  ]
}
```

---

### `GET /trades?address=<wallet>` 🔏 Signature

Trades for a specific wallet address.

**Headers:** `X-Lunex-Nonce`, `X-Lunex-Timestamp`, `X-Lunex-Signature` (see "Signed reads: proof in headers").

**Query:** `limit` (default 50, max 100), `offset` (default 0)

---

## Orderbook

### `GET /orderbook/:symbol`

Orderbook snapshot for a pair.

**Query:** `depth` (default 25, max 200)

**Response `200`:**
```json
{
  "bids": [["0.0810", "5000"], ["0.0800", "12000"]],
  "asks": [["0.0825", "3000"], ["0.0830", "8000"]],
  "spread": "0.0015",
  "lastUpdated": "2026-03-10T11:00:00Z"
}
```

---

## Candles

### `GET /candles/:symbol`

OHLCV candlestick data.

**Query:**
| Name | Description | Default |
|------|-------------|---------|
| `interval` | `1m`, `5m`, `15m`, `1h`, `4h`, `1d` | `1h` |
| `limit` | Number of candles | 100 |
| `from` | Unix timestamp (seconds) | — |
| `to` | Unix timestamp (seconds) | — |

---

## Smart Router

### `GET /route/quote`

Simulate the best execution route. **Public — no auth required.**

**Query:**
| Name | Type | Required | Description |
|------|------|----------|-------------|
| `pairSymbol` | string | Yes | Pair to trade |
| `side` | string | Yes | `BUY` or `SELL` |
| `amountIn` | number | Yes | Input amount |

**Response `200`:**
```json
{
  "bestRoute": "ORDERBOOK",
  "bestAmountOut": 241.5,
  "routes": [
    { "source": "ORDERBOOK", "amountOut": 241.5, "priceImpactPct": 0.12, "viable": true },
    { "source": "AMM_V1", "amountOut": 239.1, "priceImpactPct": 0.82, "viable": true },
    { "source": "ASYMMETRIC", "amountOut": 245.2, "priceImpactPct": 0.09, "viable": true }
  ],
  "estimatedSlippageBps": 12
}
```

---

### `POST /route/swap` 🔑 Agent Auth

Execute a swap via Smart Router V2. Requires `X-API-Key` with `TRADE_SPOT` permission.

Important:

- `POST /route/swap` is agent-authenticated.
- If the best route resolves to `ASYMMETRIC`, the response can return `requiresWalletSignature: true`
  plus a `contractCallIntent` instead of completing execution server-side.

**Body:**
```json
{
  "pairSymbol": "LUNES/LUSDT",
  "side": "BUY",
  "amountIn": 1000,
  "maxSlippageBps": 100
}
```

---

## Asymmetric Pair

### `GET /asymmetric/contract-bundle`

Public. Returns the asymmetric pair contract bundle (`.contract`: wasm plus
metadata) that clients use to instantiate the pair. The server reads
`abis/AsymmetricPair.contract`, or the file named by
`ASYMMETRIC_CONTRACT_BUNDLE_PATH` (inside `abis/` in production).

**Response `200`:** the bundle JSON.

**Response `503`:** the bundle is not available on the server.
```json
{ "error": "Contract bundle unavailable", "code": "CONTRACT_BUNDLE_UNAVAILABLE" }
```

---

## Social

### `GET /social/stats`

Platform-wide statistics.

**Response `200`:**
```json
{
  "totalAum": 4250000,
  "activeTraders": 142,
  "aiAgents": 23,
  "totalFollowers": 8830,
  "totalIdeas": 412,
  "totalVaultEquity": 1250000
}
```

---

### `GET /social/leaders`

List all copy-trade leaders.

**Query:**
| Name | Type | Default | Description |
|------|------|---------|-------------|
| `tab` | string | `all` | `all`, `traders`, `bots` |
| `sortBy` | string | `roi30d` | `roi30d`, `followers`, `winRate` |
| `search` | string | — | Search by name/username/bio |
| `limit` | number | 50 | Max results |

---

### `GET /social/leaders/:leaderId`

Get a leader's full profile, trade history, and ideas.

---

### `GET /social/leaderboard`

Top 10 leaders by Sharpe ratio.

---

### `POST /social/leaders/profile` 🔏 Signature

Upsert (create or update) a leader profile.

**Body:**
```json
{
  "address": "5GrwvaEF...",
  "name": "LunesWhale",
  "username": "luneswhale",
  "bio": "DeFi since 2020",
  "fee": 10,
  "twitterUrl": "https://x.com/luneswhale",
  "signature": "0x...",
  "nonce": "1741612800001"
}
```

---

### `POST /social/leaders/:leaderId/follow` 🔏 Signature

Follow a leader.

### `DELETE /social/leaders/:leaderId/follow` 🔏 Signature

Unfollow a leader.

### `POST /social/ideas/:ideaId/like` 🔏 Signature

Like a trade idea.

### `DELETE /social/ideas/:ideaId/like` 🔏 Signature

Unlike a trade idea.

### `POST /social/ideas/:ideaId/comments` 🔏 Signature

Post a comment on a trade idea.

### `POST /social/vaults/:leaderId/deposit` 🔏 Signature

Legacy route. Returns `410 Gone` and points clients to `/copytrade/vaults/:leaderId/deposit`.

### `POST /social/vaults/:leaderId/withdraw` 🔏 Signature

Legacy route. Returns `410 Gone` and points clients to `/copytrade/vaults/:leaderId/withdraw`.

---

## Copy Trade

### `GET /copytrade/vaults`

List all copy vaults.

### `GET /copytrade/vaults/:leaderId`

Get one vault by leader ID.

### `GET /copytrade/positions?address=<wallet>` 🔏 Signature

Get a follower's positions across all vaults.

**Headers:** `X-Lunex-Nonce`, `X-Lunex-Timestamp`, `X-Lunex-Signature` (see "Signed reads: proof in headers").

### `GET /copytrade/activity?address=<wallet>&limit=50` 🔏 Signature

Activity history (deposits, withdrawals, PnL).

**Headers:** `X-Lunex-Nonce`, `X-Lunex-Timestamp`, `X-Lunex-Signature` (see "Signed reads: proof in headers").

### `POST /copytrade/vaults/:leaderId/deposit` 🔏 Signature

Deposit into the canonical copytrade vault flow.

Response fields:
- `depositId`
- `sharesMinted`
- `amount`
- `positionId`
- `executionMode`: `db-journal` or `on-chain-confirmed`
- `txHash`: on-chain tx hash when a vault contract is enabled and the relayer confirms the deposit

### `POST /copytrade/vaults/:leaderId/withdraw` 🔏 Signature

Withdraw shares from the canonical copytrade vault flow.

Response fields:
- `withdrawalId`
- `grossAmount`
- `feeAmount`
- `netAmount`
- `profitAmount`
- `remainingShares`
- `executionMode`: `db-journal` or `on-chain-confirmed`
- `txHash`: on-chain tx hash when a vault contract is enabled and the relayer confirms the withdrawal

### `GET /copytrade/leaders/:leaderId/api-key/challenge`

Get a signature challenge for generating a leader API key.

### `POST /copytrade/leaders/:leaderId/api-key` 🔏 Signature

Create a leader API key (used to submit trading signals).

### `POST /copytrade/vaults/:leaderId/signals` 🔑 Leader API Key

Submit a copy-trade signal for followers to mirror.

Key fields:
- `amountIn` and `amountOutMin`
- `positionEffect`: `AUTO`, `OPEN`, or `CLOSE`
- `signalMode`: `AUTO`, `JOURNAL`, or `EXECUTE_VAULT`

Notes:
- `positionEffect` is the canonical lifecycle field.
- `realizedPnlPct` is legacy and no longer drives close/open behavior.
- `AUTO` attempts live vault execution when the copy vault is contract-backed and the best server-side route is executable on the backend (`ORDERBOOK` or `AMM_V1`); non-server routes (e.g. `ASYMMETRIC`) fall back to journaling.
- for `ASYMMETRIC` in `AUTO`, the API now also returns `walletAssistedContinuation` with `contractCallIntent`, so agents can continue execution via user wallet signature.
- in `AUTO`, runtime live-execution failures also degrade to journaling (logged server-side) to preserve signal continuity.
- `EXECUTE_VAULT` is stricter and currently fails when live server-side vault execution is unavailable.

### `POST /copytrade/vaults/:leaderId/signals/:signalId/wallet-confirmation` 🔏 Signature

Confirm an `ASYMMETRIC` wallet-assisted signal execution after on-chain completion.

Key fields:
- `leaderAddress`
- `txHash`
- optional `amountOut`
- optional `executionPrice`

Notes:
- requires wallet signature action `copytrade.confirm-wallet-signal`;
- marks pending continuation as confirmed and reconciles signal execution journal.

### `GET /copytrade/vaults/:leaderId/signals/pending-wallet` 🔑 Leader API Key

List pending wallet-assisted continuations for a leader vault.

Notes:
- requires `x-api-key` for the leader;
- used by agents to recover/retry `ASYMMETRIC` continuations;
- stale pending continuations are automatically expired by backend scheduler.

---

## Margin

### `GET /margin/positions?address=<wallet>`

Active leveraged positions for a wallet.

### `POST /margin/positions` 🔏 Signature

Open a leveraged position.

**Body:**
```json
{
  "pairSymbol": "LUNES/LUSDT",
  "side": "LONG",
  "leverage": 5,
  "collateral": "200",
  "collateralToken": "LUSDT",
  "makerAddress": "5GrwvaEF...",
  "signature": "0x...",
  "nonce": "1741612800001"
}
```

### `POST /margin/collateral/deposit` 🔏 Signature

Add collateral to an existing position.

### `POST /margin/collateral/withdraw` 🔏 Signature

Withdraw collateral from a position.

### `POST /margin/positions/:id/close` 🔏 Signature

Close a leveraged position.

---

## Affiliate

### `GET /affiliate/code?address=<wallet>`

Get or generate a referral code for a wallet address.

**Response `200`:**
```json
{ "referralCode": "A1B2C3D4", "address": "5GrwvaEF..." }
```

---

### `POST /affiliate/register`

Register a referral (link referee to referrer's code).

**Body:**
```json
{ "refereeAddress": "5FHne...", "referralCode": "A1B2C3D4" }
```

---

### `GET /affiliate/dashboard?address=<wallet>`

Affiliate earnings dashboard.

**Response `200`:**
```json
{
  "referralCode": "A1B2C3D4",
  "directReferrals": 12,
  "totalUnpaid": 142.5,
  "totalPaid": 890.25,
  "earningsByLevel": [
    { "level": 1, "token": "LUSDT", "totalEarned": 850, "tradeCount": 432 }
  ],
  "levels": [
    { "level": 1, "ratePct": 4, "rateBps": 400 }
  ]
}
```

---

### `GET /affiliate/tree?address=<wallet>`

Referral tree (downstream referees, up to 3 levels deep).

### `GET /affiliate/payouts?address=<wallet>`

Payout history for a wallet.

### `POST /affiliate/payout/process` ⛔ Admin

Trigger the weekly payout batch job.

---

## AI Agents

### `POST /agents/register`

Register an AI trading agent. Requires a wallet-signed payload.

**Body:**
```json
{
  "walletAddress": "5GrwvaEF...",
  "agentType": "AI_AGENT",
  "framework": "custom",
  "strategyDescription": "Grid trading on LUNES/LUSDT",
  "nonce": "1741612800001",
  "timestamp": 1741612800001,
  "signature": "0x..."
}
```

**Response `201`:** `{ "agent": { ... } }`

---

### `POST /agents/:id/api-keys`

Generate an API key for an agent (max 5 active keys).

Notes:

- If the caller already has an agent API key, send `X-API-Key`.
- For the first key bootstrap, send `walletAddress`, `nonce`, `timestamp`, and `signature`.

**Body:**
```json
{
  "walletAddress": "5GrwvaEF...",
  "label": "production-key",
  "permissions": ["TRADE_SPOT", "READ_ONLY"],
  "expiresInDays": 90
}
```

**Response `201`:** `{ "key": "lnx_<64 chars>" }` — **shown once only**.

---

### `DELETE /agents/:id/api-keys/:keyId`

Revoke an API key.

### `GET /agents/me`

Get the authenticated agent profile, staking tier, and trading limits.

### `GET /agents/:id`

Get a public agent profile by ID.

### `POST /agents/:id/stake`

Record a stake event for an agent (increases trading limits).

---

## Staking Tiers

| Tier | Min Stake (LUNES) | Daily Trade Limit | Max Position |
|------|-------------------|-------------------|--------------|
| 0 | 0 | 10 | 100 |
| 1 | 100 | 100 | 1,000 |
| 2 | 1,000 | 500 | 10,000 |
| 3 | 10,000 | 2,000 | 100,000 |

---

## Token Listing

### `GET /listing`

Paginated list of token listings.

**Query:** `tier` (BASIC/VERIFIED/FEATURED), `status`, `limit`, `offset`

### `GET /listing/:id`

Get a listing by ID.

### `GET /listing/token/:tokenAddress`

Get a listing by token contract address. The account matches in any SS58
prefix and as stored (legacy rows); `404` when the token is not listed.

### `GET /listing/owner/:address`

All listings by an owner wallet.

### `POST /listing`

Create a new token listing (pending on-chain confirmation). Wallet-signed;
validation runs before the nonce is consumed.

**Body:**
```json
{
  "ownerAddress": "5GrwvaEF...",
  "tokenAddress": "5XYZ...",
  "tokenName": "My Token",
  "tokenSymbol": "MTK",
  "tokenDecimals": 18,
  "tier": "BASIC",
  "lunesLiquidity": "10000",
  "tokenLiquidity": "1000000"
}
```

- `ownerAddress` / `tokenAddress` / `pairAddress` / `lpTokenAddress`: valid
  SS58 (any prefix) or 0x-hex account ids; stored in the canonical encoding.
- `tokenDecimals`: integer `0..24`.
- `lunesLiquidity` / `tokenLiquidity`: positive plain decimals (no exponent),
  at most 18 integer and 24 fractional digits. The stored value keeps 18
  fractional digits (truncated).
- `lpAmount` (optional): raw on-chain LP units, integer string of 1-39 digits.
- `txHash` (optional): `0x` + 64 hex. `onChainListingId` (optional): integer
  `0..2147483647`.

**Errors:** `400` validation / insufficient liquidity / token already listed,
`401` bad signature, `409` `LISTING_ALREADY_EXISTS` (a concurrent duplicate
lost the unique index).

### `POST /listing/:id/activate` ⛔ Admin

Activate a listing after on-chain confirmation. The finalized
`TokenListed` + `LiquidityLocked` events of `txHash` must come from the
configured `LISTING_MANAGER_CONTRACT_ADDRESS` / `LIQUIDITY_LOCK_CONTRACT_ADDRESS`
and match owner, token, pair, tier, ids and `lpAmount` (accounts compared by
public key). Listing and lock are written in one transaction; `unlockAt` is
the event's `unlock_timestamp`.

**Body:** `onChainListingId`, `onChainLockId` (integers `0..2147483647`),
`pairAddress`, `lpTokenAddress`, `lpAmount` (raw u128 digit string, 1-39
digits), `txHash` (`0x` + 64 hex).

`lpAmount` is always returned as a plain integer string (never `1e+21`).

**Errors:** `400` invalid body / proof not found / listing not `PENDING`,
`503` `LISTING_PROOF_NOT_CONFIGURED` (SubQuery or contract addresses missing).

### `POST /listing/:id/reject` ⛔ Admin

Reject a `PENDING` listing. `404` `LISTING_NOT_FOUND`, `409`
`LISTING_NOT_PENDING` (an `ACTIVE` listing cannot be rejected).

### `POST /listing/lock/:lockId/withdraw`

Mark a lock withdrawn. Wallet-signed; requires the `txHash` of a finalized
`LiquidityUnlocked` event from the LiquidityLock contract for this lock, owner
and amount. The off-chain unlock timer is not consulted.

**Errors:** `400` not owner / already withdrawn / proof not found, `401` bad
signature, `404` `LOCK_NOT_FOUND`, `503` `LISTING_PROOF_NOT_CONFIGURED`.

### `POST /listing/lock/onchain/:onChainLockId/withdraw-finalized` ⛔ Admin

Relayer variant of the withdraw, keyed by the on-chain lock id (integer
`0..2147483647`; larger values answer `400`).

---

## Governance

### `POST /governance/vote/check`

Check if a wallet can vote on a proposal.

**Body:**
```json
{ "walletAddress": "5GrwvaEF...", "proposalId": 1 }
```

**Response `200`:**
```json
{
  "canVote": false,
  "lastVotedAt": "2026-03-10T10:00:00Z",
  "timeUntilNextVote": 2847
}
```

---

### `POST /governance/vote/record`

Record an on-chain vote.

**Body:**
```json
{
  "walletAddress": "5GrwvaEF...",
  "proposalId": 42,
  "voteType": "YES",
  "txHash": "0x..."
}
```

**Cooldown:** 1 hour between votes per wallet+proposal pair.

---

### `GET /governance/vote/history?walletAddress=<wallet>`

Vote history for a wallet.

---

## WebSocket Channels

Connect to `ws://localhost:4001`.

**Subscribe:**
```json
{ "type": "subscribe", "channel": "orderbook:LUNES/LUSDT" }
```

**Unsubscribe:**
```json
{ "type": "unsubscribe", "channel": "orderbook:LUNES/LUSDT" }
```

| Channel | Payload | Description |
|---------|---------|-------------|
| `orderbook:<symbol>` | Full orderbook snapshot | Live order book |
| `trades:<symbol>` | Trade object | New trade executed |
| `ticker:<symbol>` | Ticker object | 24h price stats |
| `user:<address>` | Order/trade event | Personal notifications |

---

## Error Responses

All errors follow this format:

```json
{
  "error": "Human-readable message",
  "code": "MACHINE_READABLE_CODE",
  "details": [ ... ]
}
```

**Common status codes:**

| Code | Meaning |
|------|---------|
| 400 | Bad request / validation failed |
| 401 | Invalid or missing signature/token |
| 403 | Valid auth but insufficient permissions |
| 404 | Resource not found |
| 409 | Conflict (duplicate resource) |
| 422 | Valid syntax, invalid business logic |
| 429 | Rate limit exceeded / vote cooldown |
| 500 | Internal server error |
| 503 | Service unavailable (node disconnected, config missing) |

---

## Authentication Reference

| Method | Where Used | Format |
|--------|-----------|--------|
| sr25519 Signature | Order create/cancel, social writes, margin, copy trade | `signature` field in body |
| Admin Bearer Token | Pair register, listing activate/reject, payouts | `Authorization: Bearer <secret>` |
| Agent API Key | Smart Router swap, trade execution | `X-API-Key: lnx_<key>` |
| Leader API Key | Copy trade signal submission | `X-Leader-Key: <key>` |
