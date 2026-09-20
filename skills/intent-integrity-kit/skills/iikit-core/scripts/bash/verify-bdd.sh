#!/usr/bin/env bash
# BASH 3.2 REQUIRED — no associative arrays, no mapfile, no |&
#
# Combined BDD verification: verify-steps + verify-step-quality in one call.
# Saves 1 tool call round-trip per task during BDD implementation.
#
# Usage: bash verify-bdd.sh --json <features-dir> <plan-file> <step-defs-dir> <language>
# Output: JSON combining step coverage and step quality results.

set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

JSON_MODE=false
FEATURES_DIR=""
PLAN_FILE=""
STEP_DEFS_DIR=""
LANGUAGE=""

# Parse args
for arg in "$@"; do
    case "$arg" in
        --json) JSON_MODE=true ;;
        *)
            if [[ -z "$FEATURES_DIR" ]]; then
                FEATURES_DIR="$arg"
            elif [[ -z "$PLAN_FILE" ]]; then
                PLAN_FILE="$arg"
            elif [[ -z "$STEP_DEFS_DIR" ]]; then
                STEP_DEFS_DIR="$arg"
            elif [[ -z "$LANGUAGE" ]]; then
                LANGUAGE="$arg"
            fi
            ;;
    esac
done

if [[ -z "$FEATURES_DIR" || -z "$PLAN_FILE" ]]; then
    echo "Usage: verify-bdd.sh --json <features-dir> <plan-file> <step-defs-dir> <language>" >&2
    exit 1
fi

# Step 1: verify-steps (coverage)
STEPS_JSON=$(bash "$SCRIPT_DIR/verify-steps.sh" --json "$FEATURES_DIR" "$PLAN_FILE" 2>/dev/null | grep '^{' | head -1)
if [[ -z "$STEPS_JSON" ]]; then
    STEPS_JSON='{"status":"ERROR","message":"verify-steps.sh failed"}'
fi

# Step 2: verify-step-quality (only if step defs dir provided and exists)
QUALITY_JSON='{"status":"SKIPPED","message":"no step definitions directory"}'
if [[ -n "$STEP_DEFS_DIR" && -d "$STEP_DEFS_DIR" && -n "$LANGUAGE" ]]; then
    QUALITY_JSON=$(bash "$SCRIPT_DIR/verify-step-quality.sh" --json "$STEP_DEFS_DIR" "$LANGUAGE" 2>/dev/null | grep '^{' | head -1)
    if [[ -z "$QUALITY_JSON" ]]; then
        QUALITY_JSON='{"status":"ERROR","message":"verify-step-quality.sh failed"}'
    fi
fi

# Step 2b: scenario-ID mode (node-test, bun-test) — the test files that carry the
# @TS-NNN references are the step definitions, so their directories are scanned too.
# Each directory is scanned once; counts are summed and details concatenated.
if echo "$STEPS_JSON" | grep -q '"mode":"scenario-id"' && [[ -n "$LANGUAGE" ]]; then
    REPO_ROOT=$(git -C "$FEATURES_DIR" rev-parse --show-toplevel 2>/dev/null) || REPO_ROOT=$(pwd)
    TEST_DIRS=$(echo "$STEPS_JSON" | sed -n 's/.*"test_files":\[\([^]]*\)\].*/\1/p' | grep -oE '"[^"]+"' | tr -d '"' | xargs -n1 dirname 2>/dev/null | LC_ALL=C sort -u)
    SUM_TOTAL=0; SUM_PASS=0; SUM_FAIL=0; SUM_DETAILS=""; SUM_STATUS="PASS"; SCANNED=""
    # Carry the step-definitions scan already done (when it produced a result)
    if echo "$QUALITY_JSON" | grep -q '"total_steps"'; then
        SUM_TOTAL=$(echo "$QUALITY_JSON" | grep -o '"total_steps":[0-9]*' | cut -d: -f2)
        SUM_PASS=$(echo "$QUALITY_JSON" | grep -o '"quality_pass":[0-9]*' | cut -d: -f2)
        SUM_FAIL=$(echo "$QUALITY_JSON" | grep -o '"quality_fail":[0-9]*' | cut -d: -f2)
        D=$(echo "$QUALITY_JSON" | sed -n 's/.*"details":\[\(.*\)\]}.*/\1/p'); [[ -n "$D" ]] && SUM_DETAILS="${SUM_DETAILS}${D},"
        echo "$QUALITY_JSON" | grep -q '"status":"BLOCKED"' && SUM_STATUS="BLOCKED"
        SCANNED="\"${STEP_DEFS_DIR}\","
    fi
    for d in $TEST_DIRS; do
        [[ "$REPO_ROOT/$d" == "$STEP_DEFS_DIR" || "$d" == "$STEP_DEFS_DIR" ]] && continue
        J=$(bash "$SCRIPT_DIR/verify-step-quality.sh" --json "$REPO_ROOT/$d" "$LANGUAGE" 2>/dev/null | grep '^{' | head -1)
        if [[ -z "$J" ]]; then SUM_STATUS="ERROR"; continue; fi
        T=$(echo "$J" | grep -o '"total_steps":[0-9]*' | cut -d: -f2); SUM_TOTAL=$((SUM_TOTAL + ${T:-0}))
        P=$(echo "$J" | grep -o '"quality_pass":[0-9]*' | cut -d: -f2); SUM_PASS=$((SUM_PASS + ${P:-0}))
        F=$(echo "$J" | grep -o '"quality_fail":[0-9]*' | cut -d: -f2); SUM_FAIL=$((SUM_FAIL + ${F:-0}))
        D=$(echo "$J" | sed -n 's/.*"details":\[\(.*\)\]}.*/\1/p'); [[ -n "$D" ]] && SUM_DETAILS="${SUM_DETAILS}${D},"
        echo "$J" | grep -q '"status":"BLOCKED"' && [[ "$SUM_STATUS" != "ERROR" ]] && SUM_STATUS="BLOCKED"
        SCANNED="${SCANNED}\"${d}\","
    done
    [[ "$SUM_TOTAL" -eq 0 && "$SUM_STATUS" == "PASS" ]] && SUM_STATUS="BLOCKED"
    QUALITY_JSON=$(printf '{"status":"%s","mode":"scenario-id","language":"%s","parser":"node","scanned":[%s],"total_steps":%d,"quality_pass":%d,"quality_fail":%d,"details":[%s]}' \
        "$SUM_STATUS" "$LANGUAGE" "${SCANNED%,}" "$SUM_TOTAL" "$SUM_PASS" "$SUM_FAIL" "${SUM_DETAILS%,}")
fi

# Combine
if $JSON_MODE; then
    printf '{"steps":%s,"quality":%s}\n' "$STEPS_JSON" "$QUALITY_JSON"
else
    echo "=== Step Coverage ==="
    echo "$STEPS_JSON"
    echo ""
    echo "=== Step Quality ==="
    echo "$QUALITY_JSON"
fi
