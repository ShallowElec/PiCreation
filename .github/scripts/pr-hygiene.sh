#!/usr/bin/env bash
# Rejects what a reviewer should never have to point out (AGENTS.md):
#   in added lines of code and tests: focused tests (`it.only(`), skipped tests declared with a title
#     (`it.skip('…'`; Playwright's conditional `test.skip(condition, reason)` stays allowed),
#   TODO/FIXME markers and `debugger` statements. Markdown and docs/ are not checked: they discuss these words.
#
#   BASE     base commit of the pull request
#   HEAD     head commit of the pull request
set -euo pipefail

SKIP_PATHS='^docs/|\.md$|(^|/)(pnpm-lock\.yaml|uv\.lock)$|^\.github/scripts/pr-hygiene\.sh$'
TEST_FN='\b(it|test|describe|suite|bench)'
CODE_MARKERS="$TEST_FN\.only\(|$TEST_FN\.skip\([[:space:]]*['\"\`]|\b(TODO|FIXME)\b|^[[:space:]]*debugger;?[[:space:]]*$"

failed=0

path=''
while IFS= read -r line; do
  case "$line" in
    '+++ b/'*) path="${line#+++ b/}" ;;
    '+++ "b/'*) path="${line#+++ \"b/}"; path="${path%\"}" ;;
    '+++'*) path='' ;;
    '+'*)
      [[ -z "$path" || "$path" =~ $SKIP_PATHS ]] && continue
      added="${line#+}"
      if grep -qE "$CODE_MARKERS" <<< "$added"; then
        echo "::error file=$path::Added line has a focused or skipped test, a TODO/FIXME or a debugger statement: ${added:0:160}"
        failed=1
      fi
      ;;
  esac
done < <(git -c core.quotePath=false diff -U0 --no-color "$BASE...$HEAD")

if ((failed)); then
  echo "Diff hygiene failed. See AGENTS.md."
  exit 1
fi
echo "Diff hygiene: ok"
