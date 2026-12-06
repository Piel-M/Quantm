# Quantm Seamless DJ — Feuille de route évolutive

> Document de pilotage vivant. **À suivre et à tenir à jour à chaque étape** : statut de chaque point, version livrée, mesures.
> Établi le 2026-12-06 sur `79b8a2f` (seamless25) à partir des 181 commits, du code et de 118 mixes mesurés dans `~/.config/Quantm/logs/dj-mix.log`.
> Les spécifications fonctionnelles et la veille restent dans [`DJ_SPECS_ROADMAP.md`](DJ_SPECS_ROADMAP.md) (état seamless14/15, section 4 remplacée par ce document).

Statuts : `Fait` · `En cours` · `À faire` · `À valider à l'oreille` · `Reporté`

## 0. Décisions prises (2026-12-06)

1. **Fork perso** : Quantm Seamless DJ est un projet à part (`github.com/Piel-M/Quantm`), pas une contribution au dépôt d'origine.
2. **Mise à jour automatique** pointée sur le fork, plus sur `quantm-app/Quantm`.
3. **Rattrapage upstream** : surveiller `quantm-app/Quantm` (remote `upstream`) et fusionner ses évolutions dans le fork (`scripts/check-upstream.sh`).
4. **Données du banc de rejeu** : restent en local (`~/.config/Quantm/logs/dj-replay/`), hors git. Raison : elles sont dérivées de titres SoundCloud protégés et pèsent ~100 Ko par transition ; seules des fixtures synthétiques sont versionnées.
5. **Ordre** : seamless26 livre H1 + l'outillage H2 sans toucher à l'architecture ; le découpage de `player.js` (H2.3/H2.4) vient **après** le retour d'écoute de seamless26, pour ne pas mélanger correctif et refactor dans un même test d'oreille.
6. **Test en direct (2026-12-06)** : mode A seulement (l'app réelle de Piel, port de débogage local, `scripts/quantm-live.mjs`). Mode B (sons de test synthétiques, sortie coupée) gardé en réserve : le reproposer si on bloque.
7. **Master BPM Smart (2026-12-06)** : les écarts de tempo modérés sont acceptables, les gros écarts non : borne de ±3 % autour du titre en cours.

## 1. Constats de départ (seamless25)

1. Tests 947/947 (8,6 s), ESLint 0. Upstream figé à 1.2.7 (`33e5ee8`), fork en avance de 26 commits (+14 300 lignes).
2. Fichiers concentrés : `player.js` 5 154 lignes, `dj-deck.js` 2 162, `track-analyzer.js` 1 187 ; tests nommés par version (`seamless21`…`25`) ; commits multi-sujets.
3. Qualité mesurée (fenêtres approximatives par heure de commit) :

| Build | Mixes | Sans snap | maxAudio médian |
| --- | --- | --- | --- |
| seamless19–20 | 73 | 19 % | 130 ms |
| seamless21–23 | 31 | 26 % | 109 ms |
| seamless24 | 9 | 56 % | 102 ms |
| seamless25 | 5 | 60 % | 54 ms |

4. Défauts : `KICK-ALIGN` impose un ratio sur 26/102 kicks ; `decOffB` = +0 ms ; 8 `START` sans `END` ; log sans numéro de build ; updater pointé sur upstream ; `DJ_SPECS_ROADMAP.md` périmé ; licence Essentia AGPL-3.0 (projet GPL-3.0).

## 2. Horizon 1 — Immédiat : seamless26

| # | Point | Statut |
| --- | --- | --- |
| H1.1 | Garde-fou ratio `alignTransitionKicks` : si étendue des kicks appariés `< 14 s` ou taux de hits `< 0,45`, ratio borné à ±0,15 % et seule la phase est optimisée (`test/kick-align.test.js` : sans garde-fou −1,44 % sur un paquet de 8 s, avec : ratio conservé). Trop strict : sur seamless26 il a bloqué 3 corrections justes, assoupli par H1.6 | Fait (seamless26), revu en seamless27 |
| H1.2 | `decOffB` : calibrage sur tout ce que le pré-roll a entendu (intro ou sonde avant), et à défaut médiane des dernières mesures (prior) au lieu de +0 ms ; source loguée `decOff=…(m/p/n)` (`test/decode-offset.test.js`) | Fait (seamless26) · À valider à l'oreille |
| H1.3 | Logs : `build=` dans `START` + ligne `SESSION`, ligne `ABORT mix \| cause=…`, `hitSpan`/`ratioLocked` dans `KICK-ALIGN` | Fait (seamless26) |
| H1.4 | Écoute : 10 transitions 165–185 BPM dont 3 intros sans kick. Sortie : ≥ 7/10 sans snap, maxAudio médian ≤ 30 ms. Mesure : `scripts/mixlog-stats.sh` + `node scripts/replay-mixes.mjs` | Non atteint (seamless26 : 2/6 sans snap, maxAudio médian 80 ms ; « du mieux » à l'oreille). Rejouer le protocole sur seamless27 |
| H1.6 | Demi-temps audible (Neurotribe → Darkness Symphony, 2026-12-06 15:34). **Cause (fiche de rejeu)** : la grille de B est à 178,98 BPM, ses kicks à 180,0 BPM (concentration de phase 0,87 contre 0,61 à la grille) ; verrouillé sur la grille, B dérive d'environ 260 ms en 48 s et passe par le demi-temps. Les kicks de A sont noyés dans une basse continue (concentration 0,30) : l'observateur audio n'a rien mesuré (`audio=0ms`) et le garde-fou H1.1 a bloqué la correction de l'aligneur (−0,79 %). Les 6 fiches montrent des grilles fausses de 0,3 à 0,8 % (kicks à 170,0 / 175,0 / 180,0 BPM). **Correctif** : `kickTempoDelta` mesure le tempo de chaque deck sur ses propres kicks ; un ratio à preuve faible est gardé s'il concorde (±0,25 %) avec le ratio que ces tempos impliquent (`ratioConfirmed`, `selfTempo` dans `KICK-ALIGN`). Rejeu : 3 transitions sur 5 changent (Kinnaj −0,69 %, Neurotribe +0,43 %, Darkness −0,79 %), les autres identiques. Le calage audio silencieux sur une seule lecture reste une piste non prouvée | Fait (seamless27) · À valider à l'oreille |
| H1.9 | Demi-temps et « ta-dam » sur la session seamless27 du 2026-12-06 (écoute : 18:55 propre, 18:58 léger ta-dam, 18:59 ta-dam, 19:01 boum-tchak, exactement l'ordre prédit). **Cause** : aligneur, affinage de grille et observateur en direct calaient les montées de la bande < 200 Hz, qui sur les titres à basse sidechainée montent sur la basse entre les kicks (Kaika : 111 ms puis 158 ms après le clic). Sur 31 titres analysés (186 fenêtres de 30 s avec batterie) : bande basse à > 40 ms du clic dans 47 % des fenêtres, > 120 ms dans 14 % ; montée simultanée médiums × aigus à > 40 ms dans 2 %. **Correctif** : signal d'attaque = moyenne géométrique des montées médiums (200–3500 Hz) et aigus (> 3500 Hz) (`attackEnvelope`, `attackOnset`, `measureAttackLead`), utilisé par l'aligneur, l'affinage de grille et l'observateur (2 analyseurs de plus par deck, après le `DelayNode`) ; la bande basse reste pour l'offset décodeur. Fiches de rejeu v2 avec médiums/aigus. Rejeu des 4 transitions (écart des attaques par tranche de 6 s) : Okinawa → Vers l'est ≈ 0 ms (et bon ratio +0,51 %), Dalits → Kaika ≈ 0 ms (au lieu de −110 ms en fin), Kaika → Sad Fisherman ≈ 0 ms (au lieu de +110 ms) ; Vers l'est → Dalits reste ambigu (2 tranches à 150 ms : intros à kick un temps sur deux) | **Échec seamless28** (Kaika → Sad Fisherman : demi-temps en fin, 19:31). Le signal médiums × aigus prend souvent le charley à contretemps pour le kick : sur 25 titres (458 fenêtres de 15 s), quand graves et médiums × aigus divergent de > 80 ms, la montée d'énergie totale (bande `rms`, le kick étant l'événement le plus fort) donne raison aux graves 94 fois sur 128, aux médiums × aigus 14 fois. Kick = montée d'énergie totale : prédit −140..−161 ms sur toute la transition seamless28 (entendu : demi-temps) et des tranches à ±130 ms sur les 2 transitions seamless27 jugées fausses. Troisième essai raté sur ce symptôme : arrêt des correctifs à l'aveugle. seamless29 remet les graves par défaut et rend le signal réglable à chaud (`dj-tuning.js` : `low` / `attack` / `rms`) pour trancher à l'écoute avec le banc A/B (H2.12) |
| H1.8 | Précision BPM de l'analyse : corriger la grille globale par le tempo des kicks (`kickTempoDelta` sur tout le titre) et le mémoriser, pour que la grille soit juste avant même la transition | À faire |
| H1.7 | Master BPM Smart : après Neurotribe (175 BPM), glissement vers 165,3 BPM (médiane de la file d'attente) puis B (179 BPM) joué à −7,7 %. Correctif : `computeSmartMasterBpm` borné à ±3 % du titre en cours (ici 169,8 BPM, B à −5,1 %) | Fait (seamless27) |
| H1.5 | Invariants (§7) intacts : tests + relecture (`automix.js`, `normalizer.js`, `beatmatch.js` non modifiés) | Fait (seamless26) |

## 3. Horizon 2 — Court terme : bases solides

| # | Point | Statut |
| --- | --- | --- |
| H2.1 | Banc de rejeu : capture auto d'une fiche par transition (`~/.config/Quantm/logs/dj-replay/*.json`, 300 max) + `scripts/replay-mixes.mjs` (rejoue l'aligneur et l'offset décodeur actuels, `C` = ratio confirmé par le tempo propre). Simulation BeatLock sur fiches réelles : à faire. Écart connu : un `skip short-overlap` en direct se rejoue en `missing-bands` (fenêtres capturées vides) | Fait (seamless26) · 6 fiches |
| H2.2 | Indicateurs par build : `scripts/mixlog-stats.sh` | Fait |
| H2.3 | Découper `player.js` (`seamless-transition.js`, `preroll.js`, `decode-offset.js`), sans changement de comportement | Reporté après retour seamless26 |
| H2.4 | Tests par comportement, `beatmatch-dj.test.js` découpé, `test/dj-invariants.test.js` | En cours : `test/dj-invariants.test.js` fait (6 invariants lus dans `automix.js`, vérifiés par mutation) ; découpage après H1.6 |
| H2.5 | Build reproductible : `scripts/build-deb-fast.sh` (~30 s), version semver `1.3.0-seamless.N` (Debian `1.3.0~seamlessN`), tag git `seamlessN` par build (jamais `v*`, qui déclenche `release.yml`) | Fait |
| H2.6 | Mise à jour auto pointée sur le fork (`updater.js`, `version-compare.js`, `app-update.yml` réécrit au build) | Fait |
| H2.7 | CI GitHub Actions (`.github/workflows/ci.yml` : ESLint + `npm test`) | Fait |
| H2.8 | Discipline : 1 sujet = 1 commit, préfixe `fix(dj):` / `feat(dj):` / `chore:` / `docs:` | En cours (permanent) |
| H2.9 | `docs/DJ_ENGINE.md` (graphe audio, PLL, observateur, offsets, invariants) | À faire |
| H2.10 | Suivi upstream : remote `upstream` (push désactivé) + `scripts/check-upstream.sh`, à lancer en début de chantier | Fait |
| H2.12 | Banc A/B automatique : `scripts/quantm-ab.mjs run "<A>" "<B>" --variants low,rms [--mute]` rejoue la même transition (sauter à la transition) avec 2 variantes dans un ordre caché, enregistre les positions des deux decks toutes les 20 ms dans la page, et juge chaque passage seul : écart des kicks tels qu'entendus (positions moins `DelayNode`) pour chaque signal, par tranche de 4 s. Piel écoute et dit #1 ou #2, `reveal` donne les variantes. Les verdicts disent quel signal du juge colle à l'oreille ; ensuite le juge seul (sortie coupée) sert de test de non-régression. Enregistrements locaux dans `~/.config/Quantm/logs/ab/` | Fait (seamless29), à essayer sur l'app |
| H2.11 | Test en direct, mode A : `env -u CHROME_DESKTOP QUANTM_DEBUG_PORT=9229 /opt/Quantm/quantm` (le terminal de l'app Claude exporte `CHROME_DESKTOP`, qui fait planter le zygote de Quantm au démarrage, quel que soit le build) ouvre le protocole DevTools sur ce port local (sans la variable, rien ne change) et expose `window.__quantm` ; `scripts/quantm-live.mjs status / watch / mix / eval` lit le verrouillage en cours, ligne par seconde, et lance une transition. Mode B (sons de test synthétiques, sortie coupée, écart audible mesuré après chaque `DelayNode`) en réserve | Mode A fait (seamless27), vérifié sur l'app : port sur 127.0.0.1 seulement, `status` lit le lecteur |

## 4. Horizon 3 — Moyen terme : fonctionnalités en cours

| # | Point | Statut |
| --- | --- | --- |
| H3.1 | Qualité cible : ≥ 80 % sans snap, maxAudio p90 ≤ 25 ms (banc + oreille) ; mémoire offset/ratio validés par paire ; recalibrage `decodeOffset` périodique | À faire |
| H3.2 | Phrases 16/32 mesures par courbe de nouveauté (auto-similarité sur `bands`) | À faire |
| H3.3 | Contrôles manuels Booth : nudge ±1/±5 ms, saut au prochain drop, boucle 4/8 mesures, override du point de transition par paire | À faire |
| H3.4 | Set progressif : rampe de BPM par transition | À faire |
| H3.5 | Export diagnostic « dernière transition » (presse-papiers) | À faire |
| H3.6 | Passe-haut doux sur la sortante | À faire |
| H3.7 | Cas limites : sans kick, ternaire, > 205 BPM, 2:3, 429/HLS en plein mix (repli crossfade) | À faire |
| H3.8 | Perf : mesurer Canvas 60 fps du Booth et mémoire du cache 2 500 titres avant d'optimiser | À faire |
| H3.9 | Observateur audio aveugle quand la basse de A sature la bande < 200 Hz (Neurotribe : `audio=0ms` pendant 48 s) : chercher l'attaque du kick dans une bande plus haute ou sur la dérivée | À faire |

## 5. Horizon 4 — Long terme : version finalisée

| # | Point | Statut |
| --- | --- | --- |
| H4.1 | 1.3.0 stable : défauts figés, options avancées masquées, UI et logs dans une seule langue | À faire |
| H4.2 | Packaging `electron-builder` complet (deb + AppImage), releases GitHub sur le fork | À faire |
| H4.3 | Licence : vérifier la combinaison GPL-3.0 + Essentia AGPL-3.0 avant toute diffusion publique | À faire |
| H4.4 | Profils de mix par genre (Tekno/Hardtek, Techno, DnB, House) | À faire |
| H4.5 | Stems locaux optionnels (Demucs ONNX), coût CPU à chiffrer avant | À faire |
| H4.6 | Moteur sans DOM réutilisable pour le portage Android (`ANDROID_PORT.md`) | À faire |

## 6. Procédure de livraison

1. `scripts/check-upstream.sh` (rattrapage upstream).
2. Code + tests (`npm test`) + ESLint, 1 sujet = 1 commit.
3. Version `1.3.0-seamless.N` dans `package.json` / `package-lock.json`, statuts et journal de ce document.
4. `scripts/build-deb-fast.sh` puis `sudo dpkg -i /tmp/quantm_1.3.0~seamlessN_amd64.deb` (quitter Quantm avant).
5. Tag `seamlessN`, push.
6. Après écoute : `scripts/mixlog-stats.sh` et `node scripts/replay-mixes.mjs --last 20`, mesures reportées au journal.

## 7. Invariants du moteur (ne jamais réintroduire)

1. Ne jamais réinitialiser `this.integral` lors d'un `hardSnapAudible`.
2. Ne jamais exécuter `resnapIfSilent()` après `audioCalibrated || audioResnapCount > 0`.
3. Ne jamais toucher (seek / `DelayNode`) au deck sortant en snap audible.
4. Ne jamais monter `RATE_EPS` au-dessus de `0.0002`.
5. Ne jamais monter `minConf` de `INITIAL_SNAP_CONFIRM_MS` au-dessus de `0.48`.
6. Ne jamais effacer `audioBiasHistory` lors d'un snap continu (seul `prevStep > 0.055` dans `tick()` purge l'OLS).

## 8. Journal des versions

| Build | Commit | Contenu | Mesures |
| --- | --- | --- | --- |
| seamless25 | `79b8a2f` | Offset HLS par deck, 1 kick/beat, snaps confirmés | 5 mixes, 60 % sans snap, maxAudio médian 54 ms |
| seamless26 (`1.3.0-seamless.26`) | tag `seamless26` | H1.1–H1.3, banc de rejeu, stats par build, updater sur le fork, CI, build reproductible | 6 mixes, 33 % sans snap (2/6), maxAudio médian 80 ms (p90 144 ms) ; KICK-ALIGN 2 appliqués / 2 ratio verrouillé / 2 skip ; demi-temps audible sur 1 transition (H1.6) ; « du mieux » à l'oreille |
| seamless27 (`1.3.0-seamless.27`) | tag `seamless27` | H1.6 tempo propre des decks (`kickTempoDelta`, `ratioConfirmed`), H1.7 Master Smart ±3 %, H2.11 test en direct mode A, tests d'invariants | 8 mixes, 38 % sans snap, maxAudio médian 87 ms (p90 144 ms) ; KICK-ALIGN 6 appliqués / 1 verrouillé / 1 skip ; à l'oreille : ta-dam / demi-temps sur 3 des 4 premières (H1.9) |
| seamless28 (`1.3.0-seamless.28`) | tag `seamless28` | H1.9 calage sur les attaques de kick (médiums × aigus) : aligneur, grille, observateur ; fiches de rejeu v2 | 6 mixes, 33 % sans snap, maxAudio médian 82 ms (p90 160 ms) ; échec à l'oreille : Kaika → Sad Fisherman pile un demi-temps (le signal prend le charley à contretemps) |
| seamless29 (`1.3.0-seamless.29`) | tag `seamless29` | Signal du kick réglable à chaud (`low` par défaut, `attack`, `rms`), banc A/B automatique H2.12, fiches v3 avec niveau global | À mesurer en A/B |
