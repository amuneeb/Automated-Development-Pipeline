#!/usr/bin/env bash
# Decides which commit to release, and which one is live now in case of a rollback.
# Needs GITHUB_SHA, SITE_URL, GITHUB_OUTPUT, and GITHUB_STEP_SUMMARY.
# REQUESTED is optional: a commit to release instead of GITHUB_SHA.
set -euo pipefail

# Only full commit IDs that are already part of main can be released.
released_from_main() {
  [[ "$1" =~ ^[0-9a-f]{40}$ ]] && git merge-base --is-ancestor "$1" origin/main 2>/dev/null
}

commit=${REQUESTED:-$GITHUB_SHA}
if [[ -n "${REQUESTED:-}" ]] && ! released_from_main "$commit"; then
  echo "::error::Enter the full 40-character ID of a commit on main."
  exit 1
fi

# Sites released before version.txt existed have no recorded version.
previous=$(curl -fsS --max-time 10 --retry 3 "$SITE_URL/version.txt?check=${GITHUB_RUN_ID:-0}" || true)
if ! released_from_main "$previous"; then
  previous=""
fi

{
  echo "commit=$commit"
  echo "previous=$previous"
} >> "$GITHUB_OUTPUT"

{
  echo "- **Releasing:** \`$commit\`"
  echo "- **Live before this run:** \`${previous:-not recorded}\`"
  if [[ -n "$previous" && "$previous" != "$commit" ]]; then
    echo
    echo "To undo this release by hand, run this workflow with the commit \`$previous\`."
  fi
} >> "$GITHUB_STEP_SUMMARY"
