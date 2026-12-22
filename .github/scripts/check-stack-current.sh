#!/usr/bin/env bash
# Fail when a PR carries an earlier copy of commits its base branch has since
# rewritten.
#
# A PR stacked on another branch shares that branch's commits. Once the base
# branch is rebased, the PR still holds the old copies until it is rebased too,
# and every diff against the base (the merge-base diff, `gh pr diff`) shows
# them as the PR's own changes. Reviewing that diff judges another PR's work,
# so the run stops here and asks for the rebase instead.
#
# A commit and its rewritten copy are matched on author timestamp, author email
# and subject, which a rebase keeps. Patch ids are not used: a rebase that
# resolves a conflict changes the patch, and `git cherry` then misses it.
#
# Usage: check-stack-current.sh <base-sha> <head-sha>
# Exits 1, with a GitHub error annotation, when the PR is stale.

set -euo pipefail

base=$1
head=$2

merge_base=$(git merge-base "$base" "$head")

commit_keys() {
  git log --format='%at %ae %s' "$merge_base..$1" | sort
}

stale=$(comm -12 <(commit_keys "$head") <(commit_keys "$base"))

if [ -z "$stale" ]; then
  exit 0
fi

count=$(printf '%s\n' "$stale" | wc -l)
echo "::error::This PR holds ${count} commit(s) that its base branch has since rewritten, so its diff shows another branch's changes. Rebase it onto the base branch and push again: git rebase --onto origin/<base> <old-base-tip> <branch>"
echo 'Commits the base branch has rewritten:'
printf '%s\n' "$stale" | cut -d' ' -f3- | sed 's/^/  /'
exit 1
