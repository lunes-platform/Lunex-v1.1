#!/bin/sh
# ──────────────────────────────────────────────────────────────────────────────
# subquery-node entrypoint
#
# 1. Renders project.template.yaml → project.yaml, substituting environment
#    variables.
# 2. Renders the emitter allowlist into dist/index.rendered.js, a copy of the
#    built bundle (dist/index.js). The mappings run in a sandbox without
#    process.env, so the allowlist reaches them as a literal in that copy.
#
# Required vars:
#   LUNES_CHAIN_ID    — genesis hash (e.g. mainnet hash)
#   LUNES_WS_URL      — WebSocket endpoint (e.g. wss://ws.lunes.io)
#   LUNES_START_BLOCK — block number to start indexing from (default: 1). Must
#                       not be later than the factory's first block, otherwise
#                       pairs created before it are never registered.
#
# Emitter allowlist (comma-separated lists of 0x-hex public keys or SS58
# addresses). At least one must be set: with none, the render fails instead of
# producing an indexer that accepts nothing (or, worse, everything).
#   LUNEX_ALLOW_FACTORY            pair factory (pairs are learned from it)
#   LUNEX_ALLOW_ROUTER             router
#   LUNEX_ALLOW_STAKING            staking / governance
#   LUNEX_ALLOW_SPOT_SETTLEMENT    spot settlement
#   LUNEX_ALLOW_LISTING_MANAGER    listing manager
#   LUNEX_ALLOW_LIQUIDITY_LOCK     liquidity lock
#   LUNEX_ALLOW_COPY_VAULTS        copy vaults (one entry per vault)
# A role left empty accepts no events of that kind.
#
# LUNEX_APP_DIR overrides the project directory (default /app); used by tests.
# ──────────────────────────────────────────────────────────────────────────────
set -e

APP_DIR="${LUNEX_APP_DIR:-/app}"
TEMPLATE="${APP_DIR}/project.template.yaml"
OUTPUT="${APP_DIR}/project.yaml"
BUNDLE="${APP_DIR}/dist/index.js"
RENDERED_BUNDLE="${APP_DIR}/dist/index.rendered.js"
BUNDLE_TOKEN="__LUNEX_ALLOWLIST_SPEC__"

if [ ! -f "${TEMPLATE}" ]; then
  echo "[entrypoint] FATAL: ${TEMPLATE} not found" >&2
  exit 1
fi

if [ -z "${LUNES_CHAIN_ID}" ]; then
  echo "[entrypoint] FATAL: LUNES_CHAIN_ID is required" >&2
  echo "  Get it via: subkey inspect --network substrate <node-rpc-url>" >&2
  exit 1
fi

if [ -z "${LUNES_WS_URL}" ]; then
  echo "[entrypoint] FATAL: LUNES_WS_URL is required" >&2
  exit 1
fi

START_BLOCK="${LUNES_START_BLOCK:-1}"

# ── Emitter allowlist ────────────────────────────────────────────────────────
ALLOWLIST_SPEC=""
ADDRESS_PATTERN='^(0x[0-9a-fA-F]{64}|[1-9A-HJ-NP-Za-km-z]{46,48})$'

# add_role <role> <var name> <comma-separated addresses>
add_role() {
  role="$1"
  var="$2"
  value="$3"
  entries=""
  count=0
  # Split on commas (positional parameters are local to this function).
  old_ifs="$IFS"
  IFS=','
  set -f
  set -- ${value}
  set +f
  IFS="$old_ifs"
  for item in "$@"; do
    item=$(printf '%s' "${item}" | tr -d ' \t\r\n')
    if [ -n "${item}" ]; then
      if ! printf '%s' "${item}" | grep -Eq "${ADDRESS_PATTERN}"; then
        echo "[entrypoint] FATAL: ${var} contains an entry that is neither a 0x-hex public key nor an SS58 address" >&2
        exit 1
      fi
      if [ -z "${entries}" ]; then entries="${item}"; else entries="${entries},${item}"; fi
      count=$((count + 1))
    fi
  done

  if [ "${count}" -eq 0 ]; then
    echo "[entrypoint] WARN: ${var} is empty: ${role} events will be ignored" >&2
    return 0
  fi
  if [ -z "${ALLOWLIST_SPEC}" ]; then
    ALLOWLIST_SPEC="${role}=${entries}"
  else
    ALLOWLIST_SPEC="${ALLOWLIST_SPEC};${role}=${entries}"
  fi
  echo "[entrypoint]   allowlist ${role}: ${count} address(es)"
}

add_role factory        LUNEX_ALLOW_FACTORY          "${LUNEX_ALLOW_FACTORY:-}"
add_role router         LUNEX_ALLOW_ROUTER           "${LUNEX_ALLOW_ROUTER:-}"
add_role staking        LUNEX_ALLOW_STAKING          "${LUNEX_ALLOW_STAKING:-}"
add_role spotSettlement LUNEX_ALLOW_SPOT_SETTLEMENT  "${LUNEX_ALLOW_SPOT_SETTLEMENT:-}"
add_role listingManager LUNEX_ALLOW_LISTING_MANAGER  "${LUNEX_ALLOW_LISTING_MANAGER:-}"
add_role liquidityLock  LUNEX_ALLOW_LIQUIDITY_LOCK   "${LUNEX_ALLOW_LIQUIDITY_LOCK:-}"
add_role copyVault      LUNEX_ALLOW_COPY_VAULTS      "${LUNEX_ALLOW_COPY_VAULTS:-}"

if [ -z "${ALLOWLIST_SPEC}" ]; then
  echo "[entrypoint] FATAL: the emitter allowlist is empty. Set at least one of LUNEX_ALLOW_FACTORY," >&2
  echo "  LUNEX_ALLOW_ROUTER, LUNEX_ALLOW_STAKING, LUNEX_ALLOW_SPOT_SETTLEMENT," >&2
  echo "  LUNEX_ALLOW_LISTING_MANAGER, LUNEX_ALLOW_LIQUIDITY_LOCK, LUNEX_ALLOW_COPY_VAULTS." >&2
  exit 1
fi

if [ -n "${LUNEX_ALLOW_ROUTER:-}" ] && [ -z "${LUNEX_ALLOW_FACTORY:-}" ]; then
  echo "[entrypoint] WARN: LUNEX_ALLOW_FACTORY is empty: no pair will ever be registered, pair swaps will be ignored" >&2
fi

if [ -n "${LUNEX_ALLOW_FACTORY:-}" ] && [ -z "${LUNEX_ALLOW_ROUTER:-}" ]; then
  echo "[entrypoint] WARN: LUNEX_ALLOW_ROUTER is empty: routed swaps will be counted as direct swaps (the trader is recorded as the router)" >&2
fi

if [ ! -f "${BUNDLE}" ]; then
  echo "[entrypoint] FATAL: ${BUNDLE} not found (run: npm run codegen && npm run build)" >&2
  exit 1
fi
if ! grep -qF "${BUNDLE_TOKEN}" "${BUNDLE}"; then
  echo "[entrypoint] FATAL: ${BUNDLE} has no allowlist placeholder (stale build?). Rebuild: npm run codegen && npm run build" >&2
  exit 1
fi

# The spec only contains [A-Za-z0-9=,;], so it is safe inside a sed replacement.
TMP_BUNDLE="${RENDERED_BUNDLE}.tmp"
sed -e "s#${BUNDLE_TOKEN}#${ALLOWLIST_SPEC}#g" "${BUNDLE}" > "${TMP_BUNDLE}"
if grep -qF -- "${BUNDLE_TOKEN}" "${TMP_BUNDLE}" || ! grep -qF -- "${ALLOWLIST_SPEC}" "${TMP_BUNDLE}"; then
  rm -f "${TMP_BUNDLE}"
  echo "[entrypoint] FATAL: could not render the allowlist into ${RENDERED_BUNDLE}" >&2
  exit 1
fi
mv "${TMP_BUNDLE}" "${RENDERED_BUNDLE}"

echo "[entrypoint] Rendering ${TEMPLATE} → ${OUTPUT}"
echo "[entrypoint]   chainId=${LUNES_CHAIN_ID}"
echo "[entrypoint]   endpoint=${LUNES_WS_URL}"
echo "[entrypoint]   startBlock=${START_BLOCK}"
echo "[entrypoint]   mapping=${RENDERED_BUNDLE}"

# sed escape for special chars in URLs and hashes
escape() { printf '%s' "$1" | sed -e 's/[\/&]/\\&/g'; }

CHAIN_ID_ESC=$(escape "${LUNES_CHAIN_ID}")
WS_URL_ESC=$(escape "${LUNES_WS_URL}")

sed \
  -e "s/__LUNES_CHAIN_ID__/${CHAIN_ID_ESC}/g" \
  -e "s/__LUNES_WS_URL__/${WS_URL_ESC}/g" \
  -e "s/__LUNES_START_BLOCK__/${START_BLOCK}/g" \
  "${TEMPLATE}" > "${OUTPUT}"

# Sanity check — placeholders must all be replaced
if grep -q '__LUNES_' "${OUTPUT}"; then
  echo "[entrypoint] FATAL: unsubstituted placeholders remain in ${OUTPUT}" >&2
  grep '__LUNES_' "${OUTPUT}" >&2
  exit 1
fi

echo "[entrypoint] Project config rendered. Starting subql-node..."
exec "$@"
