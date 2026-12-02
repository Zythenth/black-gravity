#!/usr/bin/env bash
set -euo pipefail

if ! node --input-type=module -e '
  import assert from "node:assert/strict";
  import { detectBubblewrap } from "./dist/src/linux-executor.js";
  import { supportsOpenCodeOverlay } from "./dist/tests/opencode-bwrap-fixture.js";
  assert.equal(process.env.BLACK_GRAVITY_REQUIRE_BWRAP, "1");
  assert.ok(supportsOpenCodeOverlay(detectBubblewrap()));
'; then
  printf 'Mandatory contained-write selection: 0 executed (capability preflight failed)\n'
  exit 1
fi

summary=$(mktemp)
trap 'rm -f -- "$summary"' EXIT
selection='^(f2|n|o|p|q|s|v|x|L1|L2|L4|M2|M8|M9|M15|T3|T4|B4)\)|^OpenCode write (matrix|with a model)|^Linux OpenCode write|^a valid fixed write policy|^opencode implementer receives|^OpenCode resume and local-test repair|^OpenCode (reports only group/other|overlay paths refuse|overlay never treats)'
result=0
node --test --test-concurrency=1 --test-reporter=tap --test-name-pattern="$selection" \
  dist/tests/opencode-execution-adapter.test.js \
  dist/tests/opencode-lifecycle.test.js \
  dist/tests/opencode-write-containment.test.js \
  dist/tests/opencode-write-overlay.test.js \
  dist/tests/private-opencode.test.js \
  dist/tests/session-delivery.test.js \
  dist/tests/executor-dispatch.test.js \
  dist/tests/opencode-tool-errors.test.js | tee "$summary" || result=$?
awk '
  /^# tests / { total = $3 }
  /^# pass / { passed = $3 }
  /^# skipped / { skipped = $3; summary = 1 }
  END {
    printf "Mandatory contained-write selection: %d passed / %d selected, %d skipped\n", passed, total, skipped
    exit !(summary && total > 0 && passed == total && skipped == 0)
  }
' "$summary"
exit "$result"
