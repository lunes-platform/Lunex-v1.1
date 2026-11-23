#!/bin/sh
# Lunex DEX - PostgreSQL backup.
#
#   sh /backup.sh run         one backup now (manual runs and the scheduler use this)
#   sh /backup.sh daemon      scheduler: one backup per day at BACKUP_HOUR_UTC
#   sh /backup.sh next-sleep  print the seconds until the next scheduled slot
#
# Invariants:
#   - the archive is written to a file (never through a pipe), checked for size
#     and listability with pg_restore, uploaded with server-side encryption and
#     the remote object size is compared with the local one;
#   - any failure exits non-zero and leaves the previous success untouched;
#     both outcomes are published as Prometheus textfile metrics in
#     ${BACKUP_METRICS_DIR} (read by node-exporter, see alert-rules.yml);
#   - local and remote retention are explicit, run only after a verified
#     success, and the remote side always keeps the newest BACKUP_S3_MIN_KEEP;
#   - the scheduler never calls sleep with less than 60 seconds and never loops
#     without sleeping.
#
# The script only needs `date -u +%s` from the date implementation, so it works
# with the busybox date of the Alpine image.

set -eu
set -o pipefail

SELF="$0"
BACKUP_DIR="${BACKUP_DIR:-/backups}"
METRICS_DIR="${BACKUP_METRICS_DIR:-${BACKUP_DIR}/metrics}"
DB_HOST="${DB_HOST:-postgres}"
DB_PORT="${DB_PORT:-5432}"
DB_USER="${DB_USER:-lunex}"
DB_NAME="${DB_NAME:-lunex_spot}"
S3_BUCKET="${S3_BUCKET:-}"
S3_PREFIX="${BACKUP_S3_PREFIX:-postgres-backups}"
S3_ENDPOINT_URL="${BACKUP_S3_ENDPOINT_URL:-}"
S3_SSE="${BACKUP_S3_SSE:-AES256}"
S3_KMS_KEY_ID="${BACKUP_S3_KMS_KEY_ID:-}"
S3_STORAGE_CLASS="${BACKUP_S3_STORAGE_CLASS:-STANDARD_IA}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-7}"
S3_RETENTION_DAYS="${BACKUP_S3_RETENTION_DAYS:-30}"
S3_MIN_KEEP="${BACKUP_S3_MIN_KEEP:-7}"
MIN_BYTES="${BACKUP_MIN_BYTES:-8192}"
HOUR_UTC="${BACKUP_HOUR_UTC:-1}"
RETRY_SECONDS="${BACKUP_RETRY_SECONDS:-3600}"
MAX_AGE_HOURS="${BACKUP_MAX_AGE_HOURS:-26}"
MIN_NAP=60

STAGE="start"
TMP_ARCHIVE=""
TMP_TOC=""

log() { echo "[backup] $*"; }
warn() { echo "[backup] WARNING: $*" >&2; }
fail() {
  echo "[backup] FATAL: $*" >&2
  exit 1
}

is_uint() {
  case "$1" in
    '' | *[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

# Overridable only so the harness can run with a fixed clock.
now_epoch() {
  if [ -n "${BACKUP_NOW_EPOCH:-}" ]; then
    echo "${BACKUP_NOW_EPOCH}"
  else
    date -u +%s
  fi
}

# epoch -> YYYYMMDD (GNU/busybox: -d @N, BSD: -r N)
epoch_ymd() {
  date -u -d "@$1" +%Y%m%d 2>/dev/null || date -u -r "$1" +%Y%m%d 2>/dev/null || true
}

# ── state + metrics ──────────────────────────────────────────────────────────
state_get() { # <name> <default>
  if [ -r "${METRICS_DIR}/state.$1" ]; then
    v="$(cat "${METRICS_DIR}/state.$1")"
    if is_uint "${v}"; then
      echo "${v}"
      return 0
    fi
  fi
  echo "$2"
}

state_put() { # <name> <value>
  printf '%s\n' "$2" >"${METRICS_DIR}/state.$1.tmp"
  mv "${METRICS_DIR}/state.$1.tmp" "${METRICS_DIR}/state.$1"
}

write_metrics() { # <last_run_success 0|1>
  tmp="${METRICS_DIR}/.lunex_backup.prom.$$"
  {
    echo '# HELP lunex_backup_last_run_success 1 if the most recent backup run succeeded, 0 if it failed'
    echo '# TYPE lunex_backup_last_run_success gauge'
    echo "lunex_backup_last_run_success $1"
    echo '# HELP lunex_backup_last_attempt_timestamp_seconds Epoch of the most recent backup attempt'
    echo '# TYPE lunex_backup_last_attempt_timestamp_seconds gauge'
    echo "lunex_backup_last_attempt_timestamp_seconds $(state_get last_attempt 0)"
    echo '# HELP lunex_backup_last_success_timestamp_seconds Epoch of the most recent verified backup (0 = never)'
    echo '# TYPE lunex_backup_last_success_timestamp_seconds gauge'
    echo "lunex_backup_last_success_timestamp_seconds $(state_get last_success 0)"
    echo '# HELP lunex_backup_last_size_bytes Size of the most recent verified archive'
    echo '# TYPE lunex_backup_last_size_bytes gauge'
    echo "lunex_backup_last_size_bytes $(state_get last_size 0)"
    echo '# HELP lunex_backup_last_offsite_verified 1 if the most recent verified archive was uploaded and size-checked off-host'
    echo '# TYPE lunex_backup_last_offsite_verified gauge'
    echo "lunex_backup_last_offsite_verified $(state_get last_offsite 0)"
  } >"${tmp}"
  chmod 644 "${tmp}"
  mv "${tmp}" "${METRICS_DIR}/lunex_backup.prom"
}

on_exit() {
  rc=$?
  trap - EXIT
  [ -z "${TMP_ARCHIVE}" ] || rm -f "${TMP_ARCHIVE}"
  [ -z "${TMP_TOC}" ] || rm -f "${TMP_TOC}"
  if [ "${rc}" -ne 0 ]; then
    echo "[backup] FAILED at stage '${STAGE}' (exit ${rc})" >&2
    if [ -d "${METRICS_DIR}" ]; then
      write_metrics 0 || true
    fi
  fi
  exit "${rc}"
}

# ── S3 helpers ───────────────────────────────────────────────────────────────
aws_cli() {
  if [ -n "${S3_ENDPOINT_URL}" ]; then
    aws --endpoint-url "${S3_ENDPOINT_URL}" "$@"
  else
    aws "$@"
  fi
}

ensure_aws() {
  if command -v aws >/dev/null 2>&1; then
    return 0
  fi
  if command -v apk >/dev/null 2>&1; then
    log "aws-cli not found; installing it from the Alpine repositories (needs egress)"
    n=1
    while [ "${n}" -le 3 ]; do
      if apk add --no-cache aws-cli >/dev/null 2>&1; then
        return 0
      fi
      warn "apk add aws-cli failed (attempt ${n}/3)"
      n=$((n + 1))
      sleep 10
    done
  fi
  fail "the aws client is required to upload backups and is not available (no egress to the package repository?)"
}

upload_archive() { # <file> <key> <size>
  case "${S3_SSE}" in
    AES256)
      aws_cli s3 cp "$1" "s3://${S3_BUCKET}/$2" --storage-class "${S3_STORAGE_CLASS}" --sse AES256 --only-show-errors
      ;;
    aws:kms)
      if [ -n "${S3_KMS_KEY_ID}" ]; then
        aws_cli s3 cp "$1" "s3://${S3_BUCKET}/$2" --storage-class "${S3_STORAGE_CLASS}" --sse aws:kms --sse-kms-key-id "${S3_KMS_KEY_ID}" --only-show-errors
      else
        aws_cli s3 cp "$1" "s3://${S3_BUCKET}/$2" --storage-class "${S3_STORAGE_CLASS}" --sse aws:kms --only-show-errors
      fi
      ;;
  esac
  remote_size="$(aws_cli s3api head-object --bucket "${S3_BUCKET}" --key "$2" --query ContentLength --output text)"
  if [ "${remote_size}" != "$3" ]; then
    fail "uploaded object size (${remote_size}) differs from the local archive size ($3)"
  fi
}

# Remote retention by the date in the object name. Never removes the newest
# S3_MIN_KEEP archives, so a long outage of the backup job cannot empty the
# bucket. Any problem here is reported but does not fail a verified backup.
prune_remote() {
  cutoff="$(epoch_ymd "$(($(now_epoch) - S3_RETENTION_DAYS * 86400))")"
  if ! is_uint "${cutoff}"; then
    warn "could not compute the remote retention cutoff; remote pruning skipped"
    return 0
  fi
  listing="$(aws_cli s3 ls "s3://${S3_BUCKET}/${S3_PREFIX}/" | awk '{print $4}' | grep -E '^lunex_[0-9]{8}_[0-9]{6}\.dump$' | sort || true)"
  total="$(printf '%s\n' "${listing}" | grep -c . || true)"
  removable=$((total - S3_MIN_KEEP))
  [ "${removable}" -gt 0 ] || return 0
  printf '%s\n' "${listing}" | head -n "${removable}" | while read -r name; do
    day="${name#lunex_}"
    day="${day%%_*}"
    if [ "${day}" -lt "${cutoff}" ]; then
      aws_cli s3 rm "s3://${S3_BUCKET}/${S3_PREFIX}/${name}" --only-show-errors
      log "removed remote archive ${name} (older than ${S3_RETENTION_DAYS} days)"
    fi
  done
}

# ── one backup ───────────────────────────────────────────────────────────────
run_backup() {
  mkdir -p "${BACKUP_DIR}" "${METRICS_DIR}"
  trap on_exit EXIT
  state_put last_attempt "$(now_epoch)"

  STAGE="config"
  for v in RETENTION_DAYS S3_RETENTION_DAYS S3_MIN_KEEP MIN_BYTES; do
    eval "val=\${$v}"
    is_uint "${val}" || fail "${v} must be a non-negative integer (got '${val}')"
  done
  case "${S3_SSE}" in
    AES256 | aws:kms) ;;
    *) fail "BACKUP_S3_SSE must be AES256 or aws:kms (got '${S3_SSE}')" ;;
  esac
  OFFSITE=1
  if [ "${BACKUP_ALLOW_LOCAL_ONLY:-false}" = "true" ]; then
    OFFSITE=0
    warn "BACKUP_ALLOW_LOCAL_ONLY=true: archives are not uploaded off-host"
  fi
  if [ "${OFFSITE}" = "1" ]; then
    [ -n "${S3_BUCKET}" ] || fail "S3_BUCKET is required (set BACKUP_ALLOW_LOCAL_ONLY=true only outside production)"
    if [ -z "${AWS_ACCESS_KEY_ID:-}" ] || [ -z "${AWS_SECRET_ACCESS_KEY:-}" ]; then
      fail "AWS credentials are required when S3_BUCKET is set"
    fi
    STAGE="tooling"
    ensure_aws
  fi

  STAGE="dump"
  ts="$(date -u +%Y%m%d_%H%M%S)"
  filename="lunex_${ts}.dump"
  filepath="${BACKUP_DIR}/${filename}"
  TMP_ARCHIVE="${BACKUP_DIR}/.${filename}.partial"
  TMP_TOC="${BACKUP_DIR}/.${filename}.toc"
  log "starting backup of ${DB_NAME} at ${ts}"
  PGPASSWORD="${DB_PASSWORD:-}" pg_dump \
    -h "${DB_HOST}" \
    -p "${DB_PORT}" \
    -U "${DB_USER}" \
    -Fc \
    --no-owner \
    --no-acl \
    -f "${TMP_ARCHIVE}" \
    "${DB_NAME}"

  STAGE="verify"
  size="$(wc -c <"${TMP_ARCHIVE}" | tr -d ' ')"
  if [ "${size}" -lt "${MIN_BYTES}" ]; then
    fail "archive is too small (${size} bytes, minimum ${MIN_BYTES})"
  fi
  pg_restore --list "${TMP_ARCHIVE}" >"${TMP_TOC}" || fail "pg_restore cannot list the archive"
  if ! grep -q 'TABLE DATA' "${TMP_TOC}"; then
    fail "archive lists no table data"
  fi
  mv "${TMP_ARCHIVE}" "${filepath}"
  TMP_ARCHIVE=""
  log "archive ${filepath} verified (${size} bytes)"

  if [ "${OFFSITE}" = "1" ]; then
    STAGE="upload"
    upload_archive "${filepath}" "${S3_PREFIX}/${filename}" "${size}"
    log "uploaded and size-verified s3://${S3_BUCKET}/${S3_PREFIX}/${filename}"
  fi

  STAGE="record"
  state_put last_success "$(now_epoch)"
  state_put last_size "${size}"
  state_put last_offsite "${OFFSITE}"
  write_metrics 1

  STAGE="retention"
  find "${BACKUP_DIR}" -maxdepth 1 -name 'lunex_*.dump' -mtime "+${RETENTION_DAYS}" -delete ||
    warn "local retention pruning failed"
  log "pruned local archives older than ${RETENTION_DAYS} days"
  if [ "${OFFSITE}" = "1" ]; then
    prune_remote || warn "remote retention pruning failed"
  fi

  # Secondary signal read by postgres-exporter (postgres-exporter-queries.yml).
  STAGE="status-table"
  if command -v psql >/dev/null 2>&1; then
    PGPASSWORD="${DB_PASSWORD:-}" psql -h "${DB_HOST}" -p "${DB_PORT}" -U "${DB_USER}" -d "${DB_NAME}" -q -c \
      "CREATE TABLE IF NOT EXISTS public.ops_backup_status (id int PRIMARY KEY, last_success timestamptz NOT NULL);
       INSERT INTO public.ops_backup_status (id, last_success) VALUES (1, now())
       ON CONFLICT (id) DO UPDATE SET last_success = now();" ||
      warn "could not update public.ops_backup_status (the archive itself is verified)"
  fi
  STAGE="done"
  log "done"
}

# ── scheduler ────────────────────────────────────────────────────────────────
next_sleep_seconds() {
  is_uint "${HOUR_UTC}" && [ "${HOUR_UTC}" -le 23 ] || fail "BACKUP_HOUR_UTC must be an integer from 0 to 23 (got '${HOUR_UTC}')"
  now="$(now_epoch)"
  secs_today=$((now % 86400))
  delta=$(((HOUR_UTC * 3600 - secs_today + 86400) % 86400))
  [ "${delta}" -gt 0 ] || delta=86400
  echo "${delta}"
}

nap() { # <seconds>
  s="$1"
  is_uint "${s}" || s="${MIN_NAP}"
  [ "${s}" -ge "${MIN_NAP}" ] || s="${MIN_NAP}"
  log "sleeping ${s}s"
  sleep "${s}" || sleep "${MIN_NAP}" || true
}

run_once() {
  if sh "${SELF}" run; then
    return 0
  fi
  return 1
}

daemon() {
  is_uint "${RETRY_SECONDS}" || fail "BACKUP_RETRY_SECONDS must be an integer (got '${RETRY_SECONDS}')"
  is_uint "${MAX_AGE_HOURS}" || fail "BACKUP_MAX_AGE_HOURS must be an integer (got '${MAX_AGE_HOURS}')"
  max_cycles="${BACKUP_MAX_CYCLES:-0}"
  is_uint "${max_cycles}" || fail "BACKUP_MAX_CYCLES must be an integer"
  next_sleep_seconds >/dev/null

  mkdir -p "${METRICS_DIR}"
  last="$(state_get last_success 0)"
  now="$(now_epoch)"
  if [ $((now - last)) -ge $((MAX_AGE_HOURS * 3600)) ]; then
    log "no verified backup in the last ${MAX_AGE_HOURS}h; running one now"
    if run_once; then
      delay="$(next_sleep_seconds)"
    else
      delay="${RETRY_SECONDS}"
    fi
  else
    log "last verified backup is recent; waiting for the next slot"
    delay="$(next_sleep_seconds)"
  fi

  cycles=0
  while :; do
    nap "${delay}"
    if run_once; then
      delay="$(next_sleep_seconds)"
    else
      delay="${RETRY_SECONDS}"
    fi
    cycles=$((cycles + 1))
    if [ "${max_cycles}" -gt 0 ] && [ "${cycles}" -ge "${max_cycles}" ]; then
      break
    fi
  done
}

case "${1:-run}" in
  run) run_backup ;;
  daemon) daemon ;;
  next-sleep) next_sleep_seconds ;;
  *)
    echo "usage: sh backup.sh [run|daemon|next-sleep]" >&2
    exit 2
    ;;
esac
