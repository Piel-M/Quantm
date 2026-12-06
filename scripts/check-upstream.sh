#!/usr/bin/env bash
# Upstream follow-up (docs/ROADMAP.md H2.10): Quantm Seamless DJ is a personal fork of quantm-app/Quantm.
# Lists upstream commits not merged yet and whether they merge cleanly. Changes nothing in the checkout.
#   scripts/check-upstream.sh
set -euo pipefail
cd "$(dirname "$0")/.."
if ! git remote get-url upstream >/dev/null 2>&1; then
  git remote add upstream https://github.com/quantm-app/Quantm.git
  git remote set-url --push upstream no-push
fi
git fetch -q upstream
base=upstream/main
pending=$(git rev-list --count HEAD.."$base")
if [ "$pending" -eq 0 ]; then
  echo "Upstream à jour : $(git log -1 --format='%h %s (%ad)' --date=short "$base") déjà intégré."
  exit 0
fi
echo "$pending commit(s) upstream à rattraper :"
git log --format='  %h %ad %s' --date=short HEAD.."$base"
echo
echo "Fichiers touchés par upstream et aussi modifiés dans le fork :"
mb=$(git merge-base HEAD "$base")
comm -12 <(git diff --name-only "$mb" "$base" | sort) <(git diff --name-only "$mb" HEAD | sort) | sed 's/^/  /'
if git merge-tree --write-tree HEAD "$base" >/dev/null 2>&1; then
  echo "Fusion sans conflit possible : git merge --no-ff $base"
else
  echo "Fusion avec conflits : à faire à la main (git merge $base)."
fi
