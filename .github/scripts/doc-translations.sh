#!/usr/bin/env bash
# Keeps the bilingual docs in step (CONTRIBUTING.md, "Docs"): README, CONTRIBUTING and ARCHITECTURE
# at the root, English in X.md and Chinese in X.zh-CN.md. Fails when one language exists without the
# other, or when a pull request changes one language and not the other.
#
#   BASE  base commit of the pull request
#   HEAD  head commit of the pull request
set -euo pipefail

DOCS=(README CONTRIBUTING ARCHITECTURE)

declare -A changed=()
while IFS= read -r -d '' path; do changed[$path]=1; done \
  < <(git -c core.quotePath=false diff -z --name-only "$BASE...$HEAD")

exists() { git cat-file -e "$HEAD:$1" 2>/dev/null; }

failed=0
for doc in "${DOCS[@]}"; do
  en="$doc.md"
  zh="$doc.zh-CN.md"
  if exists "$en" && ! exists "$zh"; then
    echo "::error file=$en::$en has no Chinese version. Add $zh."
    failed=1
  elif exists "$zh" && ! exists "$en"; then
    echo "::error file=$zh::$zh has no English version. Add $en."
    failed=1
  elif [[ -n "${changed[$en]:-}" && -z "${changed[$zh]:-}" ]]; then
    echo "::error file=$en::$en changed but $zh did not. Change both languages in the same PR."
    failed=1
  elif [[ -n "${changed[$zh]:-}" && -z "${changed[$en]:-}" ]]; then
    echo "::error file=$zh::$zh changed but $en did not. Change both languages in the same PR."
    failed=1
  fi
done

if ((failed)); then exit 1; fi
echo "Doc translations: ok"
