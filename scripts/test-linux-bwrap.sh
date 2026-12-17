#!/usr/bin/env bash
set -euo pipefail

sqlite_required=14
rollback_required=7
lineage_required=11
sandbox_required=3
damage_required=1
required=$((27 + 1 + sqlite_required + rollback_required + lineage_required + sandbox_required + damage_required))
cleanup_name='OpenCode model catalog reports cleanup failures without losing the catalog diagnostic'
sqlite_selection='^SQLite preparation |^Runtime cannot read newly appearing original sidecars'
rollback_selection='^SQLite preparation (rollback |refuses legacy resume)'
lineage_selection='^(regression: (preparation (builds|never backs up)|read-only Bubblewrap|write Bubblewrap|a legacy full database|read-only private data is removed)|preservation: (committed authentication|read-only resume|write (resume|preparation)))'
sandbox_selection='^regression: (read-only (OpenCode can write only inside its private profile|runs and model discovery refuse to spawn without Bubblewrap)|Bubblewrap executes cached ripgrep in both OpenCode modes)$'
damage_selection='^regression: damaged copies stay for the diagnosis window and expire with evidence$'

if ! node --input-type=module -e '
  import assert from "node:assert/strict";
  import { detectBubblewrap } from "./dist/src/linux-executor.js";
  assert.equal(process.env.BLACK_GRAVITY_REQUIRE_BWRAP, "1");
  const detection = detectBubblewrap();
  assert.ok(detection.available && detection.path, detection.reason);
'; then
  printf 'Mandatory Bubblewrap selection: %d required, 0 executed, 0 skipped (capability preflight failed)\n' "$required"
  exit 1
fi

summary=$(mktemp)
trap 'rm -f -- "$summary"' EXIT
selection='^(f2|n|o|p|q|s|v|x|L1|L2|L4|M2|M8|M9|M15|T3|T4|B4)\)|^OpenCode write (matrix|with a model)|^Linux OpenCode write|^a valid fixed write policy|^opencode implementer receives|^OpenCode resume and local-test repair|^OpenCode (reports only group/other|overlay paths refuse|overlay never treats)'
selection+="|^${cleanup_name}$|${sqlite_selection}|${lineage_selection}|${sandbox_selection}|${damage_selection}"
result=0
node --test --test-concurrency=1 --test-reporter=tap --test-name-pattern="$selection" \
  dist/tests/opencode-execution-adapter.test.js \
  dist/tests/opencode-lifecycle.test.js \
  dist/tests/opencode-write-containment.test.js \
  dist/tests/opencode-write-overlay.test.js \
  dist/tests/opencode-sqlite-preparation.test.js \
  dist/tests/opencode-lineage-data.test.js \
  dist/tests/opencode-read-only-sandbox.test.js \
  dist/tests/retained-task-data.test.js \
  dist/tests/private-opencode.test.js \
  dist/tests/session-delivery.test.js \
  dist/tests/executor-dispatch.test.js \
  dist/tests/opencode-tool-errors.test.js | tee "$summary" || result=$?
awk -v required="$required" -v sqlite_required="$sqlite_required" -v rollback_required="$rollback_required" \
  -v lineage_required="$lineage_required" -v sandbox_required="$sandbox_required" -v damage_required="$damage_required" \
  -v cleanup_name="$cleanup_name" -v sqlite_selection="$sqlite_selection" -v rollback_selection="$rollback_selection" \
  -v lineage_selection="$lineage_selection" -v sandbox_selection="$sandbox_selection" -v damage_selection="$damage_selection" '
  /^(not )?ok [0-9]+ - / {
    name = $0
    sub(/^(not )?ok [0-9]+ - /, "", name)
    # Node emits a passing file wrapper when the name filter matches no tests.
    if (name ~ /\.test\.js$/ || name ~ / # SKIP([[:space:]]|$)/) next
    executed++
    if (name == cleanup_name) cleanup++
    if (name ~ rollback_selection) rollback++
    else if (name ~ sqlite_selection) sqlite++
    if (name ~ lineage_selection) lineage++
    if (name ~ sandbox_selection) sandbox++
    if (name ~ damage_selection) damage++
  }
  /^# tests / { total = $3 }
  /^# pass / { passed = $3 }
  /^# skipped / { skipped = $3; summary = 1 }
  END {
    printf "Mandatory Bubblewrap selection: %d required, %d executed (top-level), %d skipped (including subtests)\n", required, executed, skipped
    printf "SQLite: %d/%d; rollback/legacy: %d/%d; catalog cleanup: %d/1; lineage: %d/%d; sandbox: %d/%d; damage/expiry: %d/%d\n",
      sqlite, sqlite_required, rollback, rollback_required, cleanup, lineage, lineage_required, sandbox, sandbox_required, damage, damage_required
    exit !(summary && executed == required && sqlite == sqlite_required && rollback == rollback_required &&
      cleanup == 1 && lineage == lineage_required && sandbox == sandbox_required && damage == damage_required &&
      passed == total && skipped == 0)
  }
' "$summary"
exit "$result"
