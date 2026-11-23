# Runbook: Listing Relayer

## What the worker does

The listing relayer follows **finalized** blocks of the Lunes chain and reacts
to three contract events:

| Event | Emitted by | Relayer action |
|-------|-----------|----------------|
| `TokenListed` | ListingManager | paired with `LiquidityLocked` of the same extrinsic, then `GET /api/v1/listing/token/:address` and `POST /api/v1/listing/:id/activate` |
| `LiquidityLocked` | LiquidityLock | paired with `TokenListed` (see above) |
| `LiquidityUnlocked` | LiquidityLock | `POST /api/v1/listing/lock/onchain/:lockId/withdraw-finalized` |

Only events emitted by the two configured contract addresses are considered;
every other `contracts.ContractEmitted` record is ignored. Events are decoded
with the contracts' ink! metadata, never by slicing bytes. The API re-verifies
every proof (SubQuery evidence) before it changes a listing or a lock, so the
relayer is a trigger, not an authority.

Source: `spot-api/src/workers/listing-relayer.ts`, compiled into the API image
as `dist/workers/listing-relayer.js`.

## How it runs

- Production: compose service `listing-relayer`, same image as `api`,
  `working_dir: /app`, command `node dist/workers/listing-relayer.js`. It needs
  no `.env` file: everything comes from the container environment.
- Local: `npm run listing:relayer` (repo root or `spot-api/`). It reads
  `spot-api/.env` when the file exists; variables already set in the
  environment take precedence. `npx ts-node scripts/listing-relayer.ts` still
  works (thin entry point that starts the same worker).

## Environment

| Variable | Required | Default | Notes |
|----------|----------|---------|-------|
| `LISTING_MANAGER_CONTRACT_ADDRESS` | yes | — | must differ from the lock address |
| `LIQUIDITY_LOCK_CONTRACT_ADDRESS` | yes | — | |
| `ADMIN_SECRET` | yes | — | sent only as `Authorization: Bearer …`, never in a URL |
| `LUNES_WS_URL` | yes in production | `ws://127.0.0.1:9944` | |
| `SPOT_API_URL` | yes in production | `http://localhost:4000` | production: `http://api:<INTERNAL_HTTP_PORT>` (see below) |
| `LISTING_MANAGER_METADATA_PATH` | no | `spot-api/abis/ListingManager.json` (`/app/abis/…` in the image) | |
| `LIQUIDITY_LOCK_METADATA_PATH` | no | `spot-api/abis/LiquidityLock.json` (`/app/abis/…` in the image) | |
| `LISTING_RELAYER_STATE_FILE` | no | `spot-api/.state/listing-relayer-state.json` (`/app/.state/…`) | production sets it explicitly on the `listingrelayerdata` volume |
| `LISTING_RELAYER_START_BLOCK` | no | — | first block of the first replay when there is no cursor |
| `LISTING_RELAYER_REPLAY_BLOCKS` | no | `128` | size of the replay window on start |
| `LISTING_RELAYER_METRICS_PORT` | no | `9471` | `0` disables the metrics server |

The process exits at startup when a required variable is missing, when both
contract addresses are the same, or when either metadata file is missing, is
not JSON, or does not declare the events above.

### Reaching the API

In production the API refuses plain-HTTP writes on its public port unless the
reverse proxy marked them as HTTPS. Services on the private network therefore
call a second listener of the same API process, enabled with
`INTERNAL_HTTP_PORT` on the `api` service:

- `SPOT_API_URL=http://api:<INTERNAL_HTTP_PORT>` for the relayer (and the
  admin server actions). In `docker/docker-compose.prod.yml` the `api` service
  sets `INTERNAL_HTTP_PORT: 4002`, and `listing-relayer` and `admin` use
  `SPOT_API_URL: http://api:4002`. The `api` healthcheck and the Prometheus
  `lunex_api` job use the same port.
- The internal port is never published and is never a reverse-proxy upstream.
  Requests that carry proxy headers (`Forwarded`, `X-Forwarded-*`,
  `X-Real-IP`) are refused there with `INTERNAL_LISTENER_FORWARDED`.
- Authentication is unchanged: admin routes still require the bearer secret.

Decision record: `docs/adr/2026-11-listing-relayer-deploy.md`.

## Contract metadata

| File | Used by |
|------|---------|
| `ListingManager.json` | relayer (`TokenListed`) |
| `LiquidityLock.json` | relayer (`LiquidityLocked`, `LiquidityUnlocked`) |
| `AsymmetricPair.json`, `CopyVault.json`, `Pair.json`, `Router.json`, `WNative.json` | API services (rebalancer, copy vault, social indexer) |
| `Factory.json`, `Staking.json`, `SpotSettlement.json` | API services (env paths `FACTORY_/STAKING_/SPOT_CONTRACT_METADATA_PATH`) |

All of them are versioned in `spot-api/abis` (shipped as `/app/abis`) and,
identically, in `lunes-dex-main/src/abis`. spot-api code resolves them through
`spot-api/src/utils/contractMetadata.ts`.

### Producing and syncing

1. Build each contract: `cargo contract build --release --manifest-path Lunex/contracts/<dir>/Cargo.toml`
   (toolchain pinned by `rust-toolchain.toml`).
2. Collect the metadata of each build as `<build-dir>/<dir>.json`
   (`liquidity_lock.json`, `listing_manager.json`, `copy_vault.json`,
   `spot_settlement.json`, `asymmetric_pair.json`, `pair.json`, `router.json`,
   `factory.json`, `staking.json`, `wnative.json`), plus the asymmetric pair
   bundle as `<build-dir>/asymmetric_pair.contract` (metadata and wasm).
3. Sync both directories:
   `node scripts/sync-contract-metadata.mjs <build-dir>`
   The script validates every file first (JSON object, `contract.name`,
   `source.hash`, `spec.messages`, `spec.events`) and writes nothing if one is
   invalid or missing. Files are copied byte for byte. The bundle is copied
   to `spot-api/abis/AsymmetricPair.contract` only; the API serves it at
   `/api/v1/asymmetric/contract-bundle`. `ASYMMETRIC_CONTRACT_BUNDLE_PATH`
   may override its location; in production the file must be inside
   `spot-api/abis`.
4. Verify: `node scripts/sync-contract-metadata.mjs <build-dir> --check`
   (or `--check` alone to compare the two directories with each other).
5. Run the spot-api tests: `contractMetadataPresence.test.ts` fails when a
   required file is missing from `spot-api/abis` or differs from the DEX UI
   copy.

The API image build fails when a required metadata file is missing or is not
JSON (`REQUIRED_ABIS` in `docker/Dockerfile.api`, which includes
`ListingManager.json` and `LiquidityLock.json`), or when the
`AsymmetricPair.contract` bundle (`REQUIRED_BUNDLES`) is missing or has no
`source.wasm`. Run the sync above before building the image.

## State file (cursor)

JSON with `lastFinalizedBlock`, `lastFinalizedHash`, `updatedAt`. It is
written after each finalized block whose API calls all succeeded, through a
temporary file and an atomic rename. An unreadable state file stops the
relayer at startup (it is never silently reset).

## Metrics and healthcheck

`GET http://<host>:9471/metrics` (Prometheus text):

- `lunex_listing_relayer_up`, `lunex_listing_relayer_uptime_seconds`
- `lunex_listing_relayer_last_finalized_block`, `lunex_listing_relayer_cursor_age_seconds`
- `lunex_listing_relayer_processed_blocks_total`, `lunex_listing_relayer_failed_blocks_total`
- `lunex_listing_relayer_decode_failure_total`
- `lunex_listing_relayer_activation_success_total`, `lunex_listing_relayer_activation_failure_total`
- `lunex_listing_relayer_withdraw_success_total`, `lunex_listing_relayer_withdraw_failure_total`

The compose healthcheck fetches this endpoint inside the container.

## Behaviour on errors

- **Undecodable event** of a configured contract (unknown event, truncated or
  trailing bytes, id beyond the safe integer range, wrong metadata): the event
  is logged with block number and event index, counted in
  `decode_failure_total`, and skipped. It never becomes an API payload. The
  block still counts as processed and the cursor advances, so the event is not
  retried automatically: fix the metadata (sync from the build, rebuild the
  image), then replay the block (see below).
- **API call fails** (activation or withdraw): the block counts in
  `failed_blocks_total` and the cursor does not advance. On the live
  subscription the next finalized head retries from the cursor; during the
  startup replay the process exits and the container restarts.
- **Node disconnects**: reconnect with exponential backoff and resubscribe;
  the process exits after repeated failures and the container restarts.

## Restart and replay

On start the relayer replays finalized blocks from
`lastFinalizedBlock - LISTING_RELAYER_REPLAY_BLOCKS + 1` (or from
`LISTING_RELAYER_START_BLOCK` / the last `LISTING_RELAYER_REPLAY_BLOCKS`
blocks when there is no cursor) up to the current finalized head, then follows
new finalized heads. `LISTING_RELAYER_START_BLOCK` is only read when there is
no cursor: to replay a block older than the replay window, stop the relayer,
move the state file aside (keep a copy), set `LISTING_RELAYER_START_BLOCK` and
start it again. Activations are idempotent on the API side: replaying the
proof that activated a listing returns the listing unchanged. A replayed
`LiquidityUnlocked` for a lock already marked withdrawn is answered by the API
with HTTP 400 `Already withdrawn`; the relayer logs
`already marked as withdrawn` for that lock and continues. Any other error
from `withdraw-finalized` fails the block, increments the withdraw failure
counter and leaves the cursor where it is, so the block is processed again
on the next finalized head (live) or on the next start (replay).

## Alerts

- `ListingRelayerDown`
- `ListingRelayerCursorStale`
- `ListingRelayerBlockFailures`
- `ListingRelayerActivationFailures`
- `ListingRelayerWithdrawFailures`

## Impact

Token listing applications may remain pending even after finalized on-chain events exist. Liquidity-lock withdraws may also remain unfinalized in the API database. Do not manually activate listings unless finalized SubQuery evidence is present and the API proof verifier accepts it.

## Triage

1. Check `listing-relayer` container status and recent logs.
2. Query `http://listing-relayer:9471/metrics` from inside the Docker network.
3. Compare `lunex_listing_relayer_last_finalized_block` with the current chain finalized head.
4. Check `LISTING_RELAYER_STATE_FILE` contents in the `listingrelayerdata` volume.
5. Verify `ADMIN_SECRET`, `SPOT_API_URL`, `LISTING_MANAGER_CONTRACT_ADDRESS`, and `LIQUIDITY_LOCK_CONTRACT_ADDRESS`.
6. A startup log line naming a metadata file means the image lacks it or the override points to a missing file: sync the metadata and rebuild the image.
7. A `400 HTTPS_REQUIRED` from the API means `SPOT_API_URL` points at the public port instead of `INTERNAL_HTTP_PORT`; `400 INTERNAL_LISTENER_FORWARDED` means a proxy forwards to the internal port.
8. Check SubQuery readiness and GraphQL availability before restarting the relayer.

## Mitigation

1. If the container is down, restart only `listing-relayer`.
2. If activation failures are caused by missing indexed events, wait for SubQuery catch-up or repair/reindex SubQuery first.
3. If the cursor is stale but no API failures exist, inspect blockchain WS connectivity and restart the relayer.
4. If the cursor file is corrupt, preserve a copy, then restart with `LISTING_RELAYER_START_BLOCK` set to the last known safe finalized block.
5. After recovery, verify the listing remains `PENDING` until `TOKEN_LISTED` and `LIQUIDITY_LOCKED` proof is accepted.

## Evidence To Capture

- alert name and firing time
- relayer logs around the failed block
- relayer metrics snapshot
- cursor file contents
- relevant finalized block hash and extrinsic hash
- API response body for failed activation or withdraw finalization
