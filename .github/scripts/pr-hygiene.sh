#!/usr/bin/env bash
# Rejects what a reviewer should never have to point out (CONTRIBUTING.md, "AI-assisted contributions"):
#   - in added lines of code and tests: focused tests (`it.only(`), skipped tests declared with a title
#     (`it.skip('…'`; Playwright's conditional `test.skip(condition, reason)` stays allowed),
#     TODO/FIXME markers and `debugger` statements. Markdown and docs/ are not checked: they discuss these words;
#   - tool attribution at the start of a line (Co-Authored-By or Assisted-by naming a tool,
#     "Generated with <tool>") in the PR's commit messages or its description.
#
#   BASE     base commit of the pull request
#   HEAD     head commit of the pull request
#   PR_BODY  the pull request description (optional)
set -euo pipefail

SKIP_PATHS='^docs/|\.md$|(^|/)(pnpm-lock\.yaml|uv\.lock)$|^\.github/scripts/pr-hygiene\.sh$'
TEST_FN='\b(it|test|describe|suite|bench)'
CODE_MARKERS="$TEST_FN\.only\(|$TEST_FN\.skip\([[:space:]]*['\"\`]|\b(TODO|FIXME)\b|^[[:space:]]*debugger;?[[:space:]]*$"
TOOLS='claude|anthropic|copilot|codex|openai|chatgpt|gpt-[0-9]|cursor|gemini|devin|aider|windsurf|trae'
ATTRIBUTION="^[[:space:]]*((co-authored-by|assisted-by|generated-by):.*($TOOLS)|[^[:alnum:][:space:]]*[[:space:]]*generated (with|by) \[?($TOOLS))"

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

while IFS= read -r -d '' message; do
  if grep -qiE "$ATTRIBUTION" <<< "$message"; then
    subject="$(head -n1 <<< "$message")"
    echo "::error::Commit \"$subject\" carries tool attribution. The human contributor is the author; reword the commit without that line."
    failed=1
  fi
done < <(git log -z --format=%B "$BASE..$HEAD")

if [[ -n "${PR_BODY:-}" ]] && grep -qiE "$ATTRIBUTION" <<< "$PR_BODY"; then
  echo "::error::The PR description carries tool attribution. Remove the line; the human contributor is the author."
  failed=1
fi

if ((failed)); then
  echo "Diff hygiene failed. See CONTRIBUTING.md, \"AI-assisted contributions\"."
  exit 1
fi
echo "Diff hygiene: ok"
