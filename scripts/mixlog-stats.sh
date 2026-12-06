#!/usr/bin/env bash
# Seamless DJ quality per build (docs/ROADMAP.md H2.2), from dj-mix.log (+ .old).
#   scripts/mixlog-stats.sh [log files...]
# Per build: mixes ended, aborted, % without snap, maxAudio median / p90, KICK-ALIGN applied / ratioLocked / skipped.
# Lines written before seamless26 carry no build: they are grouped as "unknown".
set -euo pipefail
dir="${HOME}/.config/Quantm/logs"
if [ "$#" -eq 0 ]; then
  set -- "$dir/dj-mix.log.old" "$dir/dj-mix.log"
fi
files=()
for f in "$@"; do [ -f "$f" ] && files+=("$f"); done
if [ "${#files[@]}" -eq 0 ]; then echo "No dj-mix.log found"; exit 0; fi

cat "${files[@]}" | awk '
  function median(arr, n,   i, j, t) {
    for (i = 2; i <= n; i++) { t = arr[i]; for (j = i - 1; j >= 1 && arr[j] > t; j--) arr[j + 1] = arr[j]; arr[j + 1] = t }
    return n ? arr[int((n + 1) / 2)] : "-"
  }
  function pctl(arr, n, p) { return n ? arr[int((n - 1) * p + 1)] : "-" }
  /SESSION build=/ { match($0, /build=[^ ]+/); build = substr($0, RSTART + 6, RLENGTH - 6); next }
  / START / {
    if (match($0, /build=[^ ]+/)) build = substr($0, RSTART + 6, RLENGTH - 6)
    b = (build == "" ? "unknown" : build); if (!(b in seen)) { seen[b] = 1; order[++nb] = b }
    next
  }
  / KICK-ALIGN / {
    b = (build == "" ? "unknown" : build); if (!(b in seen)) { seen[b] = 1; order[++nb] = b }
    if ($0 ~ /KICK-ALIGN skip/) kaSkip[b]++
    else if ($0 ~ /ratioLocked/) kaLocked[b]++
    else kaApplied[b]++
    next
  }
  / ABORT mix / {
    b = (build == "" ? "unknown" : build); aborts[b]++; next
  }
  / END mix / {
    b = (build == "" ? "unknown" : build); if (!(b in seen)) { seen[b] = 1; order[++nb] = b }
    match($0, /snaps=[0-9]+/); s = substr($0, RSTART + 6, RLENGTH - 6) + 0
    match($0, /maxAudio=-?[0-9]+/); m = substr($0, RSTART + 9, RLENGTH - 9) + 0
    n[b]++; if (s == 0) zero[b]++
    vals[b, n[b]] = m
    next
  }
  END {
    printf "%-24s %6s %6s %9s %8s %8s %18s\n", "build", "mixes", "abort", "no-snap", "medMax", "p90Max", "align ok/lock/skip"
    for (k = 1; k <= nb; k++) {
      b = order[k]; c = n[b] + 0
      delete arr; for (i = 1; i <= c; i++) arr[i] = vals[b, i]
      med = median(arr, c); p90 = pctl(arr, c, 0.9)
      printf "%-24s %6d %6d %8s%% %6sms %6sms %8d/%d/%d\n", b, c, aborts[b] + 0, (c ? int(100 * zero[b] / c + 0.5) : "-"), med, p90, kaApplied[b] + 0, kaLocked[b] + 0, kaSkip[b] + 0
    }
  }'
