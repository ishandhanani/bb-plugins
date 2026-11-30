#!/usr/bin/env bash
# Lists every version each stage prompt has had: the hash a job record carries in
# prompt.version, and the commit that introduced that text. The skills map is listed
# the same way (its hash is not in job records). A * marks the text in this checkout.
#   prompts/versions.sh            all prompts
#   prompts/versions.sh review     one prompt
#   prompts/versions.sh e2dc6512   the commit behind a hash from telemetry
# To roll one prompt back: git checkout <commit> -- prompts/<name>.md, commit, then
# bb plugin reload review-desk (the prompts are read once, when the plugin starts).
set -euo pipefail
cd "$(dirname "$0")"
want="${1:-}"
for file in *.md factory-skills.json; do
  [ -e "$file" ] || file="../$file"
  name="$(basename "$file" .md)"
  live="$(sha256sum "$file" | cut -c1-16)"
  prev=""
  while read -r commit date subject; do
    hash="$(git show "$commit:./$file" | sha256sum | cut -c1-16)"
    [ "$hash" = "$prev" ] && continue
    prev="$hash"
    mark=" "
    [ "$hash" = "$live" ] && mark="*"
    line="$(printf '%s %-20s %s  %s  %s  %s' "$mark" "$name" "$hash" "$commit" "$date" "$subject")"
    case "$want" in
      "") echo "$line" ;;
      *) case "$name $hash" in *"$want"*) echo "$line" ;; esac ;;
    esac
  done < <(git log --reverse --format='%h %ad %s' --date=short -- "$file")
  if ! git diff --quiet HEAD -- "$file"; then
    [ -z "$want" ] && printf '! %-20s %s  uncommitted edit: this version is in no commit\n' "$name" "$live"
  fi
done
