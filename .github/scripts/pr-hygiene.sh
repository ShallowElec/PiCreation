#!/usr/bin/env bash
# Rejects what a reviewer should never have to point out (AGENTS.md):
#   in added lines of code and tests: focused tests (`it.only(`), skipped tests declared with a title
#     (`it.skip('…'`; Playwright's conditional `test.skip(condition, reason)` stays allowed),
#   TODO/FIXME markers and `debugger` statements. Markdown and docs/ are not checked: they discuss these words.
#   In added comments outside tests: phrases that pass off unfinished work ("for now", "in a real
#   implementation", "placeholder", "simplified version", "for simplicity").
#   New Markdown files outside the allowlist: summaries and reports do not belong in the repository.
#   In the whole tree: JS/TS module paths that differ only by letter case once the extension is dropped.
#
#   BASE     base commit of the pull request
#   HEAD     head commit of the pull request
set -euo pipefail

SKIP_PATHS='^docs/|\.md$|(^|/)(pnpm-lock\.yaml|uv\.lock)$|^\.github/scripts/pr-hygiene\.sh$'
TEST_FN='\b(it|test|describe|suite|bench)'
TESTS='(^|/)(test|tests|e2e|__snapshots__|fixtures)/|\.(test|spec)\.[cm]?[jt]sx?$|(^|/)test_[^/]*\.py$|_test\.(go|py)$'
FAKE_DONE='(//|#|/\*|^[[:space:]]*\*).*\b(in a real (implementation|app|application|world|scenario|system)|in production,? (you|we) would|for now|placeholder|simplified (version|implementation|logic)|for simplicity)\b'
# Agent skills (SKILL.md and its references/) are part of the product, read by agents at run time, not docs.
MARKDOWN_ALLOWED='^(README|CONTRIBUTING|AGENTS|ARCHITECTURE|CLAUDE)(\.zh-CN)?\.md$|(^|/)README(\.zh-CN)?\.md$|^\.github/|(^|/)skills/[a-z0-9-]+/(SKILL|references/[a-z0-9-]+)\.md$'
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
      if [[ ! "$path" =~ $TESTS ]] && grep -qiE "$FAKE_DONE" <<< "$added"; then
        echo "::error file=$path::Added comment passes off unfinished work (\"for now\", \"in a real implementation\", \"placeholder\"…). Finish it, or leave it out and open an issue: ${added:0:160}"
        failed=1
      fi
      ;;
  esac
done < <(git -c core.quotePath=false diff -U0 --no-color "$BASE...$HEAD")

while IFS= read -r -d '' added_file; do
  if [[ "$added_file" == *.md && ! "$added_file" =~ $MARKDOWN_ALLOWED ]]; then
    echo "::error file=$added_file::New Markdown file outside the allowlist. Findings, plans and summaries go in the PR description or an issue."
    failed=1
  fi
done < <(git -c core.quotePath=false diff -z --name-only --diff-filter=A "$BASE...$HEAD")

# Windows and macOS file systems ignore letter case, so there an import of `./Receipt` can load `receipt.ts` beside
# `Receipt.tsx`, and the build breaks only on those systems. Checks the whole tree, since either file may be the old one.
while IFS= read -r clash; do
  echo "::error file=${clash%% *}::Module paths differ only by letter case, which Windows and macOS treat as one file: $clash"
  failed=1
done < <(git -c core.quotePath=false ls-tree -r --name-only "$HEAD" | grep -E '\.([cm]?[jt]s|[jt]sx)$' | awk '{
  stem = $0; sub(/\.[^.\/]*$/, "", stem); key = tolower(stem)
  if (!((key, stem) in seen)) { seen[key, stem] = 1; stems[key]++ }
  files[key] = files[key] " " $0
} END { for (key in stems) if (stems[key] > 1) print substr(files[key], 2) }')

if ((failed)); then
  echo "Diff hygiene failed. See AGENTS.md."
  exit 1
fi
echo "Diff hygiene: ok"
