#!/usr/bin/env bash
set -euo pipefail

sqlite_required=14
rollback_required=7
required=$((27 + 1 + sqlite_required + rollback_required)) # Existing selection, catalog cleanup, SQLite preparation.
cleanup_name='OpenCode model catalog reports cleanup failures without losing the catalog diagnostic'
sqlite_selection='^SQLite preparation |^Runtime keeps newly appearing original sidecars masked'

if ! node --input-type=module -e '
  import assert from "node:assert/strict";
  import { detectBubblewrap } from "./dist/src/linux-executor.js";
  import { supportsOpenCodeOverlay } from "./dist/tests/opencode-bwrap-fixture.js";
  assert.equal(process.env.BLACK_GRAVITY_REQUIRE_BWRAP, "1");
  assert.ok(supportsOpenCodeOverlay(detectBubblewrap()));
'; then
  printf 'Mandatory contained-write selection: %d required, 0 executed, 0 skipped (capability preflight failed)\n' "$required"
  exit 1
fi

summary=$(mktemp)
trap 'rm -f -- "$summary"' EXIT
selection='^(f2|n|o|p|q|s|v|x|L1|L2|L4|M2|M8|M9|M15|T3|T4|B4)\)|^OpenCode write (matrix|with a model)|^Linux OpenCode write|^a valid fixed write policy|^opencode implementer receives|^OpenCode resume and local-test repair|^OpenCode (reports only group/other|overlay paths refuse|overlay never treats)'
selection+="|^${cleanup_name}$|${sqlite_selection}"
result=0
node --test --test-isolation=process --test-concurrency=1 --test-reporter=tap --test-name-pattern="$selection" \
  dist/tests/opencode-execution-adapter.test.js \
  dist/tests/opencode-lifecycle.test.js \
  dist/tests/opencode-write-containment.test.js \
  dist/tests/opencode-write-overlay.test.js \
  dist/tests/opencode-sqlite-preparation.test.js \
  dist/tests/private-opencode.test.js \
  dist/tests/session-delivery.test.js \
  dist/tests/executor-dispatch.test.js \
  dist/tests/opencode-tool-errors.test.js | tee "$summary" || result=$?
awk -v required="$required" -v sqlite_required="$sqlite_required" -v rollback_required="$rollback_required" \
  -v cleanup_name="$cleanup_name" -v sqlite_selection="$sqlite_selection" '
  /^(not )?ok [0-9]+ - / {
    name = $0
    sub(/^(not )?ok [0-9]+ - /, "", name)
    # Node emits a passing file wrapper when the name filter matches no tests.
    if (name ~ /\.test\.js$/ || name ~ / # SKIP([[:space:]]|$)/) next
    executed++
    if (name == cleanup_name) cleanup++
    if (name ~ /^SQLite preparation rollback /) rollback++
    else if (name ~ sqlite_selection) sqlite++
  }
  /^# tests / { total = $3 }
  /^# pass / { passed = $3 }
  /^# skipped / { skipped = $3; summary = 1 }
  END {
    printf "Mandatory contained-write selection: %d required, %d executed (top-level), %d skipped (including subtests)\n", required, executed, skipped
    printf "SQLite preparation: %d/%d executed; preparation rollback: %d/%d executed; catalog cleanup: %d/1 executed\n",
      sqlite, sqlite_required, rollback, rollback_required, cleanup
    exit !(summary && executed == required && sqlite == sqlite_required && rollback == rollback_required &&
      cleanup == 1 && passed == total && skipped == 0)
  }
' "$summary"
if (( result != 0 )); then exit "$result"; fi
node scripts/require-linux-bwrap-tmp.mjs
