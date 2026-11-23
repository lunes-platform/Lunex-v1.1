#!/bin/sh
# Lunex DEX - restore drill for the PostgreSQL archives written by backup.sh.
#
# This script restores into a SCRATCH database on a SCRATCH server and prints
# row counts. It refuses the production host and database name unless
# RESTORE_ALLOW_PRODUCTION=yes-overwrite is set on purpose.
#
# It has been exercised only against fake binaries in docker/tests, never
# against a real Postgres or bucket: the first real run is the restore drill
# that must be recorded before launch.
#
# Usage (inside the db-backup container, which has the client tools, the
# bucket credentials and the archives volume):
#   sh /restore.sh <archive.dump>            restore a local archive
#   sh /restore.sh --latest-s3               download the newest archive from the bucket
#   sh /restore.sh help
#
# Environment:
#   RESTORE_DB_HOST        required: host of the scratch Postgres (not the production one)
#   RESTORE_DB_PORT        default 5432
#   RESTORE_DB_USER        default postgres
#   RESTORE_DB_PASSWORD    password of that role
#   RESTORE_DB_NAME        default lunex_restore_check (must not exist yet)
#   RESTORE_CHECK_TABLES   space-separated tables whose rows are counted
#                          (default: Pair Order Trade UserBalance)
#   S3_BUCKET, BACKUP_S3_PREFIX, BACKUP_S3_ENDPOINT_URL, AWS_*   for --latest-s3
#
# Runbook (short):
#   1. Start a throwaway Postgres of the same major version on the host, on a
#      network the db-backup container can reach, e.g.
#        docker run -d --name lunex-restore-scratch --network <stack>_internal_network \
#          -e POSTGRES_PASSWORD=<scratch-password> postgres:15.8-alpine
#   2. From the db-backup container:
#        RESTORE_DB_HOST=lunex-restore-scratch RESTORE_DB_PASSWORD=<scratch-password> \
#          sh /restore.sh --latest-s3
#   3. Check the printed counts against the production database (or against the
#      counts taken when the archive was made) and record: archive name, release
#      SHA, elapsed seconds (restore time, the RTO input) and the age of the
#      archive (the RPO input).
#   4. Remove the scratch container. Never point RESTORE_DB_HOST at production.

set -eu
set -o pipefail

PROD_HOSTS="postgres"
PROD_DB="lunex_spot"

usage() {
  sed -n '2,/^set -eu/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'
}

die() {
  echo "[restore] FATAL: $*" >&2
  exit 1
}

case "${1:-}" in
  help | -h | --help)
    usage
    exit 0
    ;;
  '') die "no archive given (see: sh restore.sh help)" ;;
esac

RESTORE_DB_HOST="${RESTORE_DB_HOST:-}"
RESTORE_DB_PORT="${RESTORE_DB_PORT:-5432}"
RESTORE_DB_USER="${RESTORE_DB_USER:-postgres}"
RESTORE_DB_NAME="${RESTORE_DB_NAME:-lunex_restore_check}"
CHECK_TABLES="${RESTORE_CHECK_TABLES:-Pair Order Trade UserBalance}"

[ -n "${RESTORE_DB_HOST}" ] || die "RESTORE_DB_HOST is required (a scratch Postgres, never production)"

if [ "${RESTORE_ALLOW_PRODUCTION:-}" != "yes-overwrite" ]; then
  for h in ${PROD_HOSTS}; do
    [ "${RESTORE_DB_HOST}" != "${h}" ] || die "refusing the production host '${h}' (set RESTORE_ALLOW_PRODUCTION=yes-overwrite only for a deliberate disaster restore)"
  done
  [ "${RESTORE_DB_NAME}" != "${PROD_DB}" ] || die "refusing the production database name '${PROD_DB}'"
fi

case "${RESTORE_DB_NAME}" in
  *[!A-Za-z0-9_]* | '') die "RESTORE_DB_NAME may contain only letters, digits and underscores" ;;
esac

START="$(date -u +%s)"
WORK=""
cleanup() {
  [ -z "${WORK}" ] || rm -rf "${WORK}"
}
trap cleanup EXIT

if [ "$1" = "--latest-s3" ]; then
  [ -n "${S3_BUCKET:-}" ] || die "S3_BUCKET is required for --latest-s3"
  command -v aws >/dev/null 2>&1 || die "the aws client is not available"
  prefix="${BACKUP_S3_PREFIX:-postgres-backups}"
  endpoint="${BACKUP_S3_ENDPOINT_URL:-}"
  WORK="$(mktemp -d)"
  if [ -n "${endpoint}" ]; then
    listing="$(aws --endpoint-url "${endpoint}" s3 ls "s3://${S3_BUCKET}/${prefix}/")"
  else
    listing="$(aws s3 ls "s3://${S3_BUCKET}/${prefix}/")"
  fi
  newest="$(printf '%s\n' "${listing}" | awk '{print $4}' | grep -E '^lunex_[0-9]{8}_[0-9]{6}\.dump$' | sort | tail -n 1 || true)"
  [ -n "${newest}" ] || die "no archive found under s3://${S3_BUCKET}/${prefix}/"
  echo "[restore] downloading ${newest}"
  if [ -n "${endpoint}" ]; then
    aws --endpoint-url "${endpoint}" s3 cp "s3://${S3_BUCKET}/${prefix}/${newest}" "${WORK}/${newest}" --only-show-errors
  else
    aws s3 cp "s3://${S3_BUCKET}/${prefix}/${newest}" "${WORK}/${newest}" --only-show-errors
  fi
  ARCHIVE="${WORK}/${newest}"
else
  ARCHIVE="$1"
fi

[ -f "${ARCHIVE}" ] || die "archive not found: ${ARCHIVE}"
[ -s "${ARCHIVE}" ] || die "archive is empty: ${ARCHIVE}"
pg_restore --list "${ARCHIVE}" >/dev/null || die "pg_restore cannot list ${ARCHIVE}: not a valid custom-format archive"

export PGPASSWORD="${RESTORE_DB_PASSWORD:-}"

echo "[restore] creating scratch database ${RESTORE_DB_NAME} on ${RESTORE_DB_HOST}"
psql -h "${RESTORE_DB_HOST}" -p "${RESTORE_DB_PORT}" -U "${RESTORE_DB_USER}" -d postgres -v ON_ERROR_STOP=1 -q \
  -c "CREATE DATABASE \"${RESTORE_DB_NAME}\"" || die "could not create ${RESTORE_DB_NAME} (does it already exist?)"

echo "[restore] restoring ${ARCHIVE}"
pg_restore -h "${RESTORE_DB_HOST}" -p "${RESTORE_DB_PORT}" -U "${RESTORE_DB_USER}" -d "${RESTORE_DB_NAME}" \
  --no-owner --no-acl --exit-on-error "${ARCHIVE}" || die "pg_restore reported errors"

for t in ${CHECK_TABLES}; do
  count="$(psql -h "${RESTORE_DB_HOST}" -p "${RESTORE_DB_PORT}" -U "${RESTORE_DB_USER}" -d "${RESTORE_DB_NAME}" -tA \
    -c "SELECT count(*) FROM public.\"${t}\"")" || die "expected table public.\"${t}\" is missing or unreadable in the restored database"
  echo "[restore] public.\"${t}\": ${count} rows"
done

END="$(date -u +%s)"
echo "RESTORE DRILL OK: ${ARCHIVE} restored into ${RESTORE_DB_NAME} in $((END - START))s"
echo "[restore] record the archive name, release SHA, elapsed time and archive age in the drill log"
