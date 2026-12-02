#!/usr/bin/env bash
# Check a serial log: every pattern (extended regular expression) must match a line. Prints the matching line as evidence, or fails and shows the end of the log.
# usage: ci/expect.sh <log> <pattern>...   (a pattern starting with "!" must NOT match any line)
set -uo pipefail
log=${1:?log}; shift
clean=$(mktemp)
tr -d '\r' < "$log" | sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g' > "$clean"
status=0
for p in "$@"; do
  if [ "${p:0:1}" = '!' ]; then
    if grep -a -E -q -- "${p:1}" "$clean"; then echo "FOUND (must be absent): ${p:1}"; grep -a -E -m3 -- "${p:1}" "$clean"; status=1; else echo "absent, as required: ${p:1}"; fi
  else
    line=$(grep -a -E -m1 -- "$p" "$clean" || true)
    if [ -n "$line" ]; then echo "EVIDENCE [$p]: $line"; [ -z "${GITHUB_STEP_SUMMARY:-}" ] || echo "- \`$p\`: \`$line\`" >> "$GITHUB_STEP_SUMMARY"; else echo "MISSING: $p"; status=1; fi
  fi
done
if [ $status -ne 0 ]; then echo "---- last 80 lines of the serial log ----"; tail -n 80 "$clean"; fi
exit $status
