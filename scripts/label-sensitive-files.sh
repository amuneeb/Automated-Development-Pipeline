#!/usr/bin/env bash
# Adds or removes the "sensitive-files" label to match the files a pull request changes.
# The shared list always applies; a project can add to it but not shorten it.
# Needs GH_TOKEN, GH_REPO, and HEAD_SHA, the latest commit of the pull request.
# Set DRY_RUN=1 to report without changing the label.
set -euo pipefail

label=sensitive-files
lists=("$(dirname "${BASH_SOURCE[0]}")/sensitive-paths.txt")
[[ ! -f .github/sensitive-paths.txt ]] || lists+=(.github/sensitive-paths.txt)
patterns=$(grep -hvE '^[[:space:]]*(#|$)' "${lists[@]}" | tr -d '\r')

prs=$(gh pr list --state open --limit 200 --json number,headRefOid --jq ".[] | select(.headRefOid == \"$HEAD_SHA\") | .number")
if [[ -z "$prs" ]]; then
  echo "No open pull request has $HEAD_SHA as its latest commit."
  exit 0
fi

for pr in $prs; do
  # Renamed files count under both their old and new names.
  files=$(gh api --paginate "repos/$GH_REPO/pulls/$pr/files" --jq '.[] | .filename, (.previous_filename // empty)')
  matches=$(grep -E -f <(printf '%s\n' "$patterns") <<<"$files" || true)

  if [[ -n "$matches" ]]; then
    printf 'Pull request %s changes sensitive files:\n%s\n' "$pr" "$matches"
    [[ -n "${DRY_RUN:-}" ]] || gh pr edit "$pr" --add-label "$label"
  else
    echo "Pull request $pr changes no sensitive files."
    [[ -n "${DRY_RUN:-}" ]] || gh pr edit "$pr" --remove-label "$label"
  fi
done
