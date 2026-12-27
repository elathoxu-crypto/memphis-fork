#!/usr/bin/env bash
# Quarterly ordinary-archive drill — verifies isolated data recovery, not
# complete credential recovery or deployment. Designed to run as a `memphis
# schedule add` task at "0 4 1 */3 *" (4 AM, first day of every third month).
#
# Self-contained: takes a fresh backup, restores into a fresh recovery container,
# runs an independent archive content drill, and audits the result.
# Operator's actual runtime is untouched throughout.
#
# On failure the temp directory and drill log are PRESERVED so the operator
# can inspect them. Successful runs clean up entirely.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

PASS() { echo "[PASS] $1"; }
FAIL() {
  echo "[FAIL] $1"
  echo "[FAIL] Preserved tmpdir for inspection: $TMPDIR"
  PRESERVE_TMPDIR=1
  exit 1
}
STEP() { echo "[STEP] $1"; }
SKIP() { echo "[SKIP] $1"; }

TAG="${MEMPHIS_DRILL_TAG:-quarterly-drill-$(date -u +%Y%m%d)}"
TMPDIR="$(mktemp -d /tmp/memphis-drill-XXXXXX)"
DRILL_LOG="$TMPDIR/drill.log"
PRESERVE_TMPDIR=0

cleanup() {
  if [[ "${PRESERVE_TMPDIR:-0}" -eq 1 ]]; then
    return
  fi
  rm -rf "$TMPDIR"
}
trap cleanup EXIT

STEP "1/5 — Take fresh backup tagged '$TAG'"
BACKUP_OUT="$(node bin/memphis.js backup create --tag "$TAG" --json 2>&1)" || FAIL "backup create failed: $BACKUP_OUT"
# `createBackup()` (src/infra/cli/commands/backup.ts:639) returns
# { backupPath, file, tag, size, fileCount, checksum } — JSON key is
# `backupPath`, NOT `path`.
BACKUP_FILE="$(echo "$BACKUP_OUT" | grep -oE '"backupPath":\s*"[^"]+"' | sed 's/.*"\([^"]*\)".*/\1/' | head -1)"
[[ -z "$BACKUP_FILE" || ! -f "$BACKUP_FILE" ]] && FAIL "backup file missing — output was: $BACKUP_OUT"
PASS "backup created at $BACKUP_FILE"

STEP "2/5 — Verify backup file integrity"
node bin/memphis.js backup verify "$BACKUP_FILE" --json >/dev/null 2>&1 || FAIL "backup verify rejected $BACKUP_FILE"
PASS "backup file passes integrity check"

STEP "3/5 — Restore into fresh isolated container ($TMPDIR/restored)"
RECOVERY_CONTAINER="$TMPDIR/restored"
RESTORE_DIR="$RECOVERY_CONTAINER/data"
# Do not override MEMPHIS_DATA_DIR or DATABASE_URL: these are installation
# inputs, not authority to replace live files. The explicit destination must
# not exist, and the CLI returns the complete new data root.
node bin/memphis.js backup restore "$BACKUP_FILE" --into "$RECOVERY_CONTAINER" --yes --json \
  >"$DRILL_LOG" 2>&1 || FAIL "isolated recovery failed — see $DRILL_LOG"
[[ -d "$RESTORE_DIR" && ! -L "$RESTORE_DIR" ]] || FAIL "isolated data root missing — see $DRILL_LOG"
grep -Fq "\"restoredPath\": \"$RESTORE_DIR\"" "$DRILL_LOG" || FAIL "restore did not report the expected isolated data root"
grep -Fq '"isolated": true' "$DRILL_LOG" || FAIL "restore did not report isolation"
PASS "isolated generation validated and published in $RESTORE_DIR"

STEP "4/5 — Independently repeat archive content drill"
node bin/memphis.js backup drill "$BACKUP_FILE" --json \
  >>"$DRILL_LOG" 2>&1 || FAIL "isolated archive drill failed — see $DRILL_LOG"
PASS "archive drill revalidated chains, SQLite and inventory"

STEP "5/5 — Verify no credential bootstrap or runtime start"
[[ ! -e "$RESTORE_DIR/.env" && ! -L "$RESTORE_DIR/.env" ]] || FAIL "unexpected installation dotenv"
[[ ! -e "$RESTORE_DIR/vault" && ! -L "$RESTORE_DIR/vault" ]] || FAIL "unexpected vault directory"
PASS "isolated data export only; no live cutover or credentials restored"

echo ""
PASS "quarterly-restore-drill complete — backup tag='$TAG' recovered in isolation (not live cutover)"
echo "   backup file: $BACKUP_FILE"
echo "   restore dir: $RESTORE_DIR (cleaned on exit)"
