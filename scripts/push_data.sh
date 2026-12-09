#!/usr/bin/env bash
# Commit the runner's data files and push to main, rebasing over app pushes.
set -u
git config user.name  'github-actions[bot]'
git config user.email 'github-actions[bot]@users.noreply.github.com'
git add data/alert_state.json data/tickers.json data/candles data/logos
if git diff --staged --quiet; then
  echo "nothing to commit"
  exit 0
fi
# [skip ci] keeps this off the stamp workflow's back.
git commit -m "${1:-Update prices} [skip ci]"
for attempt in 1 2 3; do
  if git push origin HEAD:main; then
    echo "pushed on attempt $attempt"
    exit 0
  fi
  git pull --rebase origin main || exit 1
done
echo "could not push after 3 attempts"
exit 1
