#!/usr/bin/env bash
# Fast Linux .deb of the current checkout (docs/ROADMAP.md H2.5), ~35 s, without a full electron-builder run.
# Reuses the INSTALLED Quantm package (/opt/Quantm: castlabs Electron + Widevine) and swaps in this checkout's
# app code (root .js files listed in package.json build.files, src/, package.json) inside resources/app.asar.
#
#   scripts/build-deb-fast.sh [output.deb]
#   default output: /tmp/quantm_<debversion>_amd64.deb   (install: sudo dpkg -i <file>)
#
# Version: package.json "1.3.0-seamless.26" -> Debian "1.3.0~seamless26" (sorts after 1.2.7-*, before 1.3.0).
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo"

[ -d /opt/Quantm ] || { echo "Quantm must be installed (/opt/Quantm) to reuse its Electron runtime"; exit 1; }
dpkg-query -s quantm >/dev/null 2>&1 || { echo "dpkg does not know the quantm package"; exit 1; }

version="$(node -p "require('./package.json').version")"
debver="$(printf '%s' "$version" | sed -E 's/-seamless\.([0-9]+)$/~seamless\1/; s/-/~/g')"
out="${1:-/tmp/quantm_${debver}_amd64.deb}"
work="$(mktemp -d "${TMPDIR:-/tmp}/quantm-deb.XXXXXX")"
trap 'rm -rf "$work"' EXIT
root="$work/root"
t0=$(date +%s)

echo "1/5 Copie du paquet installé ($(dpkg-query -W -f='${Version}' quantm))"
mkdir -p "$root/opt" "$root/usr/share/applications" "$root/usr/share/doc/quantm" "$root/usr/share/icons/hicolor/512x512/apps" "$root/DEBIAN"
cp -a /opt/Quantm "$root/opt/"
cp -a /usr/share/applications/quantm.desktop "$root/usr/share/applications/"
[ -f /usr/share/doc/quantm/changelog.gz ] && cp -a /usr/share/doc/quantm/changelog.gz "$root/usr/share/doc/quantm/"
cp -a /usr/share/icons/hicolor/512x512/apps/quantm.png "$root/usr/share/icons/hicolor/512x512/apps/"
for s in postinst postrm; do
  [ -f "/var/lib/dpkg/info/quantm.$s" ] && install -m 0755 "/var/lib/dpkg/info/quantm.$s" "$root/DEBIAN/$s"
done
dpkg-query -s quantm | grep -v '^Status:' \
  | sed -E "s/^Version: .*/Version: ${debver}/; s#^Homepage: .*#Homepage: https://github.com/Piel-M/Quantm#" > "$root/DEBIAN/control"

echo "2/5 Extraction de app.asar"
res="$root/opt/Quantm/resources"
npx --yes @electron/asar extract "$res/app.asar" "$work/app"

echo "3/5 Code de ce checkout ($(git rev-parse --short HEAD)$(git diff --quiet && git diff --cached --quiet || echo ', modifications non commitées'))"
mapfile -t rootFiles < <(node -e "for (const f of require('./package.json').build.files) if (/^[^/*]+\.js$/.test(f)) console.log(f)")
for f in "${rootFiles[@]}" package.json; do cp "$f" "$work/app/$f"; done
rm -rf "$work/app/src"
cp -a src "$work/app/src"

echo "4/5 Reconstruction de app.asar"
rm -rf "$res/app.asar" "$res/app.asar.unpacked"
npx --yes @electron/asar pack "$work/app" "$res/app.asar" --unpack-dir "node_modules/koffi"
# updates come from the fork (docs/ROADMAP.md §0)
[ -f "$res/app-update.yml" ] && sed -i 's/^owner: .*/owner: Piel-M/' "$res/app-update.yml"
for sym in captureReplay decodeOffsetPrior ratioLocked kickTempoDelta quantm-debug measureAttackLead attackEnvelope setDjTuning levelEnvelope "Piel-M/Quantm" "\"version\": \"$version\""; do
  grep -a -q -- "$sym" "$res/app.asar" || { echo "Symbole absent de app.asar : $sym"; exit 1; }
done
chmod 4755 "$root/opt/Quantm/chrome-sandbox"

echo "5/5 dpkg-deb"
dpkg-deb --root-owner-group -Zgzip -b "$root" "$out" >/dev/null
echo "OK $out ($(du -h "$out" | cut -f1), $(( $(date +%s) - t0 )) s) — installer : sudo dpkg -i $out"
