# ADR 2026-11: Deploying the listing relayer from the spot-api image

- Status: accepted
- Date: 2026-11-13
- Scope: `spot-api` (worker, HTTP transport policy, contract metadata, social
  indexer address source). Deploy files under `docker/` follow in a separate
  change.

## Context

The production compose file runs a `listing-relayer` service from the API
image with `node dist/workers/listing-relayer.js`, and the image build
requires that file plus every contract metadata file the code loads. Before
this change:

- The relayer lived in `scripts/listing-relayer.ts`, outside the image build
  context, so `dist/workers/listing-relayer.js` was never produced.
- It read `../spot-api/.env`, defaulted its ListingManager metadata to the
  DEX UI tree (`lunes-dex-main/src/abis`) and had no default for the
  LiquidityLock metadata, which is not versioned anywhere.
- Several services loaded metadata through `../../../lunes-dex-main/src/abis`,
  a path that only exists in the monorepo; the image papered over it with a
  symlink. `spot-api/abis` held only `Factory.json` and `Staking.json`.
- In production every request on the API port without
  `X-Forwarded-Proto: https` is refused (writes) or redirected to the public
  origin (reads). The relayer and the admin server actions call
  `http://api:4000` directly on the private network, so their writes were
  refused.
- The social indexer's RPC path read `deployed-addresses.json` through a
  monorepo-relative path that resolves outside `/app` in the image, and
  swallowed the error, leaving it running with no contract decoders.

## Decisions

### A. The relayer is a spot-api worker

`spot-api/src/workers/listing-relayer.ts`, compiled by the normal `tsc` build
to `dist/workers/listing-relayer.js` and started from `/app`.

- `.env` loading is a local convenience: `spot-api/.env` is read only when it
  exists, never overriding the environment. The image has no `.env`.
- Metadata defaults come from the resolver (`/app/abis/ListingManager.json`,
  `/app/abis/LiquidityLock.json`), overridable with
  `LISTING_MANAGER_METADATA_PATH` / `LIQUIDITY_LOCK_METADATA_PATH`. Startup
  still exits when either file is missing, invalid or lacks the decoded
  events.
- The state file default moves to `<spot-api>/.state/` (`/app/.state` in the
  image; production sets it explicitly anyway).
- `scripts/listing-relayer.ts` becomes a three-line entry point that calls
  `runListingRelayer()` from the worker. It is kept, not deleted, because
  existing instructions (README, `deploy-listing-contracts.ts` output, the
  listing deploy workflow) tell operators to run
  `npx ts-node scripts/listing-relayer.ts`; those files are outside this
  change. It holds no logic, and a test fails if logic is added there. The
  root `npm run listing:relayer` delegates to `spot-api`
  (`ts-node src/workers/listing-relayer.ts`), so the worker is compiled with
  spot-api's strict settings in every path.

### B. An internal listener for service-to-service calls

The API process can open a second HTTP listener, `INTERNAL_HTTP_PORT`
(disabled when blank). `createHttpsEnforcer` lets requests through when the
socket that accepted the connection is the internal listener
(`req.socket.localPort === internalPort`) and the request carries none of
`Forwarded`, `X-Forwarded-For`, `X-Forwarded-Proto`, `X-Forwarded-Host`,
`X-Real-IP`. A request on the internal listener that carries one of them is
refused with `400 INTERNAL_LISTENER_FORWARDED`. The public listener keeps the
existing behaviour unchanged. The relayer and the admin server actions use
`http://api:<INTERNAL_HTTP_PORT>`.

How this meets the constraints:

- *Public HTTPS requirement not weakened for proxied traffic.* nginx forwards
  only to the public port (`api:4000`). The internal port is not an upstream
  and not published; were it ever wired behind the proxy, the proxy's own
  `X-Forwarded-For` / `X-Forwarded-Proto` would make every request fail
  instead of skipping the check.
- *Not selectable by any request header.* The exemption depends on which
  local port accepted the TCP connection, which no header can change. Tests
  send `Host`, `X-Forwarded-Port`, `Forwarded: host=…`, custom headers to the
  public listener and all are still refused.
- *ADMIN_SECRET never in a URL.* The relayer sends it only as
  `Authorization: Bearer`; a test checks every use in the worker source.
- *Same mechanism for the admin.* The admin container sets its server-side
  API URL to the internal port; no admin code change is needed.
- Authentication does not change: admin routes still require the bearer
  secret on both listeners, signatures still apply. The internal listener
  only changes the transport policy for callers that are already on the
  private network — and those callers could already reach port 4000 and
  supply `X-Forwarded-Proto: https` themselves, so no capability is added.
- Configuration errors fail at boot: `INTERNAL_HTTP_PORT` must be a TCP port
  different from `PORT` and `WS_PORT`.

Tests: `spot-api/src/__tests__/hardening/internalListener.test.ts` (real
sockets on two listeners, client-supplied proxy headers on both, parsing), next to the
unchanged `hardening/httpSecurity.test.ts`.

### C. One metadata resolver

`spot-api/src/utils/contractMetadata.ts` maps a contract name to
`<spot-api>/abis/<Name>.json` (`/app/abis` in the image), keeps the existing
env overrides (`LISTING_MANAGER_METADATA_PATH`, `LIQUIDITY_LOCK_METADATA_PATH`,
`FACTORY_CONTRACT_METADATA_PATH`, `STAKING_CONTRACT_METADATA_PATH`) and throws
`ContractMetadataError` naming the contract, the path and the override
variable. It is used by `copyVaultService`, `rebalancerService`,
`socialIndexerService`, the relayer and the Factory/Staking defaults in
`config.ts`. Each caller keeps its own reaction to a missing file (503,
warning, disabled feature) — only the path source changed.
`SPOT_CONTRACT_METADATA_PATH` stays an explicit, production-required setting
in `config.ts`.

A test fails if any non-test spot-api source mentions `lunes-dex-main`
outside comments, so the image symlink is no longer needed.

### D. Metadata presence and sync

- The files the code needs were copied byte for byte from
  `lunes-dex-main/src/abis` into `spot-api/abis`, including
  `ListingManager.json`.
- `scripts/sync-contract-metadata.mjs` (plain Node, no dependency) takes a
  directory of build output named by contract directory
  (`liquidity_lock.json`, …), validates every file (`contract.name`,
  `source.hash`, `spec.messages`, `spec.events`), refuses to write anything
  when one file is invalid or missing, and writes byte-identical copies under
  the canonical names into both `spot-api/abis` and `lunes-dex-main/src/abis`.
  `--check` exits non-zero when the two directories differ from each other or
  from the build. Build files with no consumer (`psp22`, `rewards`,
  `asset_wrapper`) are reported and not copied.
- `contractMetadataPresence.test.ts` fails when a required file is missing
  from `spot-api/abis` or differs from the DEX UI copy. `LiquidityLock.json`
  is a named `it.todo` while it is absent from both directories; once the
  sync writes it, the same test checks it like every other file.

### E. Social indexer address source

`SOCIAL_ANALYTICS_ADDRESSES_PATH` names the deployment address file used by
the RPC indexing path. Outside production it defaults to
`spot-api/deployed-addresses.json` (local devnet); in production there is no
default, so devnet addresses can never apply there. The file must be a JSON
object with valid `router` and `wnative` addresses. When the source is not
usable the RPC path does not connect, logs the reason and records it as the
cursor's `lastError`; the SubQuery path, which does not use the file, is not
affected. Production supplies the file under `/app` (read-only mount or a
file baked into a deploy-specific image layer) and sets the variable.

## Alternatives rejected

- **Relayer and admin send `X-Forwarded-Proto: https` themselves.** Works
  today, but asserts a transport property that is false and makes the header
  meaningless for any future use; nothing distinguishes it from a value any
  other caller could send.
- **Exempt private peer addresses (10/8, 172.16/12, …).** Docker's userland
  proxy and NAT can present outside traffic with a bridge address, and the
  network subnets are not pinned; the decision would depend on deployment
  details invisible to the code.
- **A shared "internal" header secret.** A second secret to rotate, still a
  header-based decision, and it would travel on the same plain-HTTP hop.
- **Disable the HTTPS check for admin routes or when an admin bearer is
  present.** Weakens the policy for proxied traffic and couples transport to
  authentication.
- **Keep the relayer in `scripts/` and copy it in the Dockerfile.** Outside
  the build context and compiled with the non-strict root settings.
- **Delete `scripts/listing-relayer.ts`.** Would break documented commands in
  files outside this change; the shim costs three lines.
- **Keep the `/lunes-dex-main/src/abis` symlink.** Hides missing files until
  runtime and keeps two resolution styles.

## Consequences

- `docker/Dockerfile.api` must list `ListingManager.json` and
  `LiquidityLock.json` in `REQUIRED_ABIS`; the image build therefore fails
  until the contract build output is synced (intended: the relayer cannot run
  without it).
- Compose: `INTERNAL_HTTP_PORT` on `api`, `SPOT_API_URL` of the relayer and
  admin pointing at it, the port never published; the symlink can go.
  Healthchecks and scrapes that call the API without proxy headers
  (`wget http://localhost:4000/health`, Prometheus `api:4000/metrics`) are
  answered with a redirect in production today and can move to the internal
  port.
- The metadata in both directories is older than the contract sources; a sync
  from a fresh build is required before release.
- Replay of a withdrawal: a replayed `LiquidityUnlocked` for a lock already
  marked withdrawn is answered by `withdraw-finalized` with HTTP 400
  `{ "error": "Already withdrawn" }`. The relayer treats exactly that answer
  (status 400 and that exact message, for the lock id it named in the
  request) as done, logs it and moves on, so the startup replay can pass the
  block and the cursor advances. Any other 4xx or 5xx still fails the block.
  The API itself is unchanged; tests in `listingRelayer.worker.test.ts` cover
  both the accepted answer and the answers that must still fail. Alternative
  kept open: making the endpoint return the existing lock for the same
  finalized `txHash` (as activation does) would let the relayer drop the
  message match.
