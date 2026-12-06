# Quantm Seamless DJ — Récapitulatif, Spécifications, Roadmap & Protocole d'écoute

> Document de référence pour l'Auto-DJ intégré à Quantm (`seamless14`, branche `main`).
> Ce document recense l'état réel de chaque brique, la synthèse de la veille sur les projets Auto-DJ open-source et les règles de mix Tekno/Hardtek, la feuille de route court / moyen / long terme, et le banc de test d'écoute à réaliser à l'oreille.

---

## 1. Inventaire actuel des fonctionnalités & état réel

| Fonctionnalité | Fichiers principaux | État (`seamless14`) | Ce qui est testé auto vs à valider à l'oreille |
| --- | --- | --- | --- |
| **Activation / désactivation Auto mix** | `player.js`, `playerbar.js`, `settings.js`, `views/dj.js` | **Corrigé (`seamless14`)** | Bouton `DJ` (barre basse) ouvre désormais un menu complet (Activer/Désactiver Auto mix, Dock, Booth, Réglages) ; couper Auto mix nettoie immédiatement `mixAt`, `mixPlan`, `prepared`, locks/glides et remet la vitesse normale. **Testé auto.** |
| **Analyse audio offline 3 bandes + BPM + drops** | `track-analyzer.js`, `player.js` | **Corrigé (`seamless14`)** | Décodage PCM complet (`100 Hz`), détection multi-fenêtre BPM, drops (`bassReturns`, `softDrops`, `phraseDrops`). Bug corrigé : un scan rapide `55 s` n'empêche plus l'upgrade en scan complet (`full: true`) et ne blanchit plus la waveform après 55 s. **À valider à l'oreille sur sons Tekno/Acidcore réels.** |
| **BeatLock PLL & synchro acoustique des kicks** | `automix.js`, `beats.js` | **Actif (durci en `seamless13`–`14`)** | Boucle PLL Type-2 + corrélation croisée `< 180 Hz` sur horloge réelle (porte `R² >= 0.85`, confiance `>= 0.40`, nudges audibles plafonnés `±1.5%`). **À valider à l'oreille** : zéro double-kick / flanging sur 16–32 mesures. |
| **Master BPM Lock ("BPM fixe")** | `beatmatch.js`, `automix.js`, `player.js`, `views/dj.js`, `settings.js` | **Nouveau (`seamless14`)** | Verrouille tout le set à un BPM fixe (`60–220 BPM`, boutons `-` / `+` dans le Booth + presets dans Settings). Aucun retour au tempo natif ni effet yoyo entre les morceaux. Glide C2 doux (`2–6 s`) si on verrouille/change le BPM en cours de lecture. **Testé auto ; à valider à l'oreille.** |
| **Pont de tempo progressif (mode `BPM: Libre`)** | `beatmatch.js`, `automix.js` | **Amélioré (`seamless14`)** | Courbe C2 smootherstep + Hermite C1 sur les deux decks (`dualRamp`) et retour ralenti (`slow: 0.14%/s` jusqu'à 45 s, `balanced: 0.24%/s` jusqu'à 34 s). **À valider à l'oreille** sur écarts 4–12 BPM. |
| **Bass Swap, Rappels de basses & maintien des hi-hats sortants** | `normalizer.js`, `beatmatch.js`, `player.js` | **Amélioré (`seamless14`)** | Bass swap propre sur le drop (`-26 dB`), rappels rythmiques optionnels (tease avant swap + rappel après swap). **Nouveau (`seamless14`)** : les aigus sortants (`high`, hi-hats/rides) restent ouverts beaucoup plus longtemps (`outStart = 0.84` en `Long`, atténuation finale douce `-6 dB` au lieu de `-14 dB`), tandis que les basses coupent net au swap et les médiums s'effacent progressivement. **À valider à l'oreille.** |
| **Transition sur le drop (Dernier drop / Agressif / Outro)** | `beatmatch.js`, `player.js` | **Actif** | Cible le dernier drop (ou un drop plus tôt en mode `Agressif`, avec repli sur `softDrops` / `phraseDrops`) au lieu d'arriver en fin d'outro. Éditeur manuel `Drops` avec précision `±1 ms`, `±5 ms`, `±25 ms`, `±1 beat`, `±1 bar`. **À valider à l'oreille.** |
| **Smart Match (mode Auto-DJ facile)** | `beatmatch.js`, `player.js`, `views/dj.js` | **Corrigé (`seamless14`)** | Bug majeur corrigé : les faux BPM issus de la waveform SoundCloud 5 Hz (aliasing Nyquist à 150 BPM !) ne sont plus utilisés dans `Up next`, les decks ni Smart Match. Scan PCM réel en arrière-plan (2 workers parallèles) ; affiche `Scan…` ou `—` tant que le vrai BPM n'est pas mesuré. **Testé auto ; à tester sur vraie playlist SoundCloud.** |
| **Pre-Cue 15 s & mesures négatives** | `beatmatch.js`, `dj-deck.js`, `player.js` | **Actif** | Dès `15 s` avant la transition, charge la piste entrante en synchro BPM/phase avec compte à rebours visuel (`-4, -3, -2, -1`, `0:00`) avant le départ audio. **Testé auto.** |
| **Console DJ Booth & Up Next** | `dj-deck.js`, `views/dj.js`, `dj-deck.css` | **Épuré & corrigé (`seamless14`)** | En-tête réduit de 12 boutons à 5 contrôles essentiels + popover `Options ▾`. Bug corrigé : `Up next` ne décale plus d'un rang pendant un crossfade (`player.fading`), et le deck entrant n'affiche plus une ancienne waveform `prepared` obsolète. **Audité visuellement dans Chrome (`1920×959` & `1366×768`).** |

---

## 2. Synthèse de la veille — Projets GitHub Auto-DJ & règles de mix Tekno

### 2.1 Ce qui existe en open-source (projets analysés)

1. **`mixxxdj/mixxx` (AutoDJ)** : référence open-source C++. Les issues longues sur l'AutoDJ (#14067, #6351) confirment exactement les mêmes points durs que ceux rencontrés dans Quantm : beatmatch proactif en amont, alignement sur phrases (16/32 mesures) et courbes EQ dédiées au bass swap plutôt qu'un crossfade linéaire.
2. **`sebedard-creator/MixCanvas`** : éditeur de mix sur timeline avec détection automatique BPM/downbeat, time-stretch à pitch préservé et **courbe de tempo globale** (très proche de notre `Master BPM Lock` et d'un futur profil de progression de set).
3. **`caffettino87/auto-dj-ai`** (Web Audio + Python) & **`VertexSelection/automix-engine`** & **`SurefireStudios/emcdjapp`** : utilisent `Essentia` / `librosa` pour le beatgrid/tonalité et `Demucs` (séparation en 4 stems : drums, bass, vocals, other) pour éviter les clashs vocaux/mélodiques et garder les percus/hi-hats propres pendant de longues transitions.
4. **`csteinmetz1/automix-toolkit` & `MZehren/Automix`** : travaux de recherche sur le placement automatique des points de cue/phrase et les courbes d'EQ apprises.
5. **Librairies JS/WASM intégrables directement dans Electron (sans serveur Python)** :
   - **`MTG/essentia.js`** (`RhythmExtractor2013` multifeature + `KeyExtractor` en WASM) : précision BPM/downbeat proche de 99 % et tonalité Camelot offline immédiate, au prix d'un binaire WASM (~2–4 Mo) et d'un Web Worker.
   - **`chrisguttandin/web-audio-beat-detector`** : léger, pur Web Audio `AudioBuffer`, bon sur du 4/4 électronique mais moins robuste que `essentia.js` sur des intros/breakdowns acides.
   - **`audiojs/beat` (`@audio/beat`)** : flux spectral + filtre en peigne sur `Float32Array`, exécutable facilement en Web Worker.

### 2.2 Règles de base du mix Tekno / Hardtek / Acidcore appliquées (et à renforcer)

1. **Stabilité du tempo (170–195 BPM)** : en Tekno, une variation brutale de 4–6 BPM en plein mix détruit immédiatement le groove. Règle club/free party : **soit un BPM fixe sur toute une séquence** (notre nouveau `Master BPM Lock`), **soit un glissement imperceptible** (`< 0.25%/s`, ou `+1 BPM` progressif par morceau).
2. **Structure en phrases de 16 / 32 mesures** : les breaks, relances et drops tombent sur le temps 1 d'une phrase (multiples de 8/16/32 mesures). Un changement doit frapper **sur le 1 du drop**, jamais 2 mesures en retard dans un outro qui s'éteint.
3. **Bass Swap strict (jamais deux kicks/subs pleins ensemble)** :
   - Avant le drop : le morceau entrant arrive avec les **basses coupées (`-26 dB`)** pendant 8 à 16 mesures, en introduisant ses hi-hats/percus/synthés (avec éventuellement 1 ou 2 courts rappels de basse sur les 2 derniers temps d'une phrase pour annoncer l'arrivée).
   - Sur le drop : **échange net des basses** (`A LOW → -26 dB`, `B LOW → 0 dB`) sur 1 temps / 1 mesure.
4. **Gestion fine des médiums et maintien des aigus (hi-hats)** :
   - En Acidcore/Tekno, deux lignes 303 ou deux voix dans les médiums entrent vite en conflit → on baisse progressivement les **médiums sortants** après le swap.
   - À l'inverse, **les hi-hats / rides / percus hautes du morceau sortant se marient très bien sur le nouveau kick** → on les laisse vivre longtemps avant de les sortir doucement en fin de phrase (`eqLevels` mis à jour en `seamless14`).
5. **Tonalité & harmonie** : moins critique sur les phases purement percussives (kick + hats), mais important dès qu'il y a des nappes, mélodies mental/tribe ou lignes 303 → Smart Match pondère d'abord le BPM (65 pts) puis la compatibilité Camelot (25 pts).

---

## 3. Spécifications techniques cibles

### 3.1 Gestion du BPM
- **Mode `BPM fixe` (Master BPM Lock)** :
  - Paramètre persisté `beatmatchMasterBpm` (`null` = Libre, sinon `60..220` BPM par pas de 0.5/1 BPM).
  - Tout morceau dont le BPM audio réel est mesuré joue à `playbackRate = masterRateFor(nativeBpm, masterBpm, userRate)` (avec pliage d'octave `0.5×/1×/2×` si nécessaire).
  - Pendant un mix : `outStart = outEnd = outFit.ratio`, `inStart = inEnd = inFit.ratio`, invariant de phase strict `inRate / gridIn.period === outRate / gridOut.period`.
  - Après un mix : `BeatLock.release({ targetRate })` garde la piste entrante à son ratio Master BPM → **0 glissement inutile, 0 yoyo**.
- **Mode `BPM: Libre`** :
  - Pont progressif sur les deux decks (`dualRamp`) puis retour C2/Hermite ralenti (`0.14%/s` en `Ultra-smooth`, `0.24%/s` en `Natural`).

### 3.2 Fiabilité des données affichées & Smart Match
- **Règle absolue** : les estimations issues de la waveform SoundCloud (~5 Hz, fréquence de Nyquist 2.5 Hz = 150 BPM max → résultats totalement faux en Tekno !) sont **interdites** dans le DJ Booth, `Up next`, `djSnapshot` et `Smart Match`.
- **Hiérarchie des sources BPM** :
  1. `trackAnalyses` (analyse PCM offline multi-fenêtre),
  2. `liveGridCache` (mesure temps réel Web Audio `< 180 Hz`),
  3. `mixmemory` (historique confirmé avec confiance `>= 0.35`),
  4. Mention explicite `XXX BPM` dans le titre/tags (uniquement pour affichage / pré-tri Smart Match, jamais pour forcer un `playbackRate` sans mesure audio).
- **Cohérence Decks ↔ Up Next** :
  - `djSnapshot()` ignore un `prepared` dont la piste ne correspond plus à `queue[index + 1]`.
  - Pendant `player.fading`, `Up next` démarre à `index - 1` pour garder le morceau sortant en ligne 1 (`activeSide`) et le morceau entrant en ligne 2 (`incomingSide`).

### 3.3 Ergonomie DJ Booth & Barre de lecture
- **Barre basse (`DJ` à côté de `EQ`)** : clic ouvre un menu identique au comportement de `EQ` (Activer/Désactiver Auto mix, Ouvrir/Fermer Dock, Ouvrir/Quitter Booth, Réglages) ; l'état lumineux reflète clairement `Auto mix On/Off`.
- **En-tête DJ Booth** : limité à 5 contrôles primaires (`Auto mix`, `Seamless DJ / Blend / Drop cut`, `BPM: Libre / XXX 🔒 (-/+)`, `Smart Match`, `Options ▾`). Les réglages avancés (cible de drop, maintien sortante, rappels basses, alternance A/B, skip no-BPM) sont regroupés dans le popover `Options ▾`.

---

## 4. Roadmap priorisée

> **Historique figé à seamless15.** La feuille de route suivie est désormais [`ROADMAP.md`](ROADMAP.md) (4 horizons, statuts, journal des builds). Les points non faits ci-dessous y sont repris (H3.2 à H3.6, H4.4 à H4.6).

### Immédiat (Livré dans `seamless14`)
- [x] **P0** Correction bug Auto mix / Seamless DJ impossible à désactiver proprement (barre `DJ`, Settings réactif, nettoyage complet état `player.js`, `styleLabel` honnête).
- [x] **P0** Correction Smart Match / `Up next` / waveforms (suppression totale des faux BPM 5 Hz, garde `prepared` vs `queue[index+1]`, garde durée `bands` 55 s, chaîne upgrade `full: true`, correction décalage `Up next` pendant `fading`).
- [x] **P1** **Master BPM Lock ("BPM fixe")** complet (moteur + BeatLock + UI Booth `- / +` + Settings) + ralentissement des glides en mode `BPM: Libre`.
- [x] **P1** **Maintien prolongé des hi-hats sortants** dans `eqLevels()` (aigus sortants ouverts tard avec sortie douce `-6 dB`).
- [x] **P1** **Refonte UX de l'en-tête DJ Booth** (5 contrôles + popover `Options ▾`).

### Livré dans `seamless15`
- [x] **Moteur `MTG/essentia.js` WASM hors thread UI** (`dj-essentia.js` en `worker_threads` côté Electron sans affaiblir la CSP + `essentia-worker.js` côté navigateur : `PercivalBpmEstimator` + `RhythmExtractor2013` + `KeyExtractor` `edma` + consensus hybride `< 180 Hz` rejetant les sous-harmoniques 2:3 en Tekno 170–200 BPM + tonalité Camelot offline immédiate).
- [x] **Cache persistant IndexedDB** (`quantm-dj-analysis`, jusqu'à 500 pistes, hydratation `< 5 ms`).
- [x] **Zéro changement de BPM pendant les transitions** (`beatmatchDualRamp: false` par défaut) + **glissement imperceptible en temps calme** (`findCalmWindow` sur `bands.low`, attente d'un breakdown ou courbe `0.07–0.11%/s`).
- [x] **Master BPM 3 modes** : `BPM: Libre` (défaut recommandé), `BPM: Auto` (calculé automatiquement par Smart Match et adapté en temps calme uniquement), `BPM: XXX 🔒` (fixe sans aucun flottement d'affichage).
- [x] **Fin de la coupure sèche des pistes sortantes** : blends jusqu'à 32 mesures (128 temps) en Tekno + `computeOutStart` garantissant un fondu progressif de 8 à 21 secondes (hi-hats sortants ouverts tard, médiums effacés en douceur).
- [x] **Bouton `Organiser` (Smart Match)** dans `Up next` : analyse la file en parallèle (3 workers) et réorganise toute la playlist par qualité de transition (en Shuffle = ordre libre pur + 2-opt ; hors Shuffle = compromis souple avec l'ordre d'origine).

### Court terme (`seamless16`)
1. **Diagnostic de mix léger exportable (JSON / copier)** : un bouton dans `Options ▾` pour copier les logs + valeurs BPM/phase/drop de la dernière transition afin de diagnostiquer un mauvais mix en 10 secondes avec précision.
2. **Filtre HPF doux en sortie de piste sortante** : option pour balayer doucement un passe-haut (`20 Hz → 450 Hz`) sur les dernières mesures de la piste sortante tout en gardant les hi-hats cristallins.

### Moyen terme (`seamless16+` — 2 à 4 semaines)
1. **Mode "Set progressif" (rampe de set)** : par ex. partir à 168 BPM et monter automatiquement de `+0.5` ou `+1 BPM` par transition jusqu'à 185 BPM (comme un vrai set de soirée).
2. **Détection des phrases 16/32 mesures par matrice d'auto-similarité (novelty curve)** : aligne les transitions non seulement sur la mesure 1, mais sur le début d'une vraie phrase de 16 mesures (évite les décalages de structure de 4 ou 8 mesures).
3. **Bouton manuel "Sauter au prochain drop" / "Boucle 4/8 mesures"** sur chaque deck dans le Booth pour laisser l'utilisateur reprendre la main ponctuellement.

### Long terme (Vision)
1. **Séparation Stems locale optionnelle (ONNX / Demucs léger)** pour isoler strictement *Drums / Bass / Vocals / Synths* sur les pistes mises en cache (transitions ultra-propres sans jamais superposer deux voix ou deux 303).
2. **Profils de mix par genre** (Tekno/Hardtek, Techno, DnB, House) avec courbes EQ, durée de hold et cible de drop dédiées.
3. **Partage / réutilisation de la logique pure (`beatmatch.js`, `normalizer.js`)** si un portage mobile est envisagé plus tard.

---

## 5. Protocole d'écoute à l'oreille (à faire par Piel) & banc de test

Comme je ne peux pas écouter la sortie audio réelle de ta carte son, voici le protocole exact en **5 tests courts** (~10 min au total) pour valider `seamless14` à l'oreille et me remonter des retours actionnables.

### 5.1 Morceaux de test recommandés (profils connus facilement trouvables sur SoundCloud)

L'idéal est de créer une petite playlist SoundCloud dédiée **`Quantm DJ Test`** contenant **6 à 8 morceaux** couvrant ces 5 cas types :

| Cas de test | Profil musical à mettre dans la playlist | Exemples connus (Tekno / Hardtek / Acidcore / Tribe) | Ce qu'on valide |
| --- | --- | --- | --- |
| **T1 — Même tempo pur 4/4** | 2 tracks à ~170–175 BPM, kicks bien droits, drops clairs | ex. *Vandal*, *Billx*, *Floxytek*, *Mat Weasel*, *Guigoo*, *Radium* (~170–175 BPM) | Précision du BeatLock (`0` double-kick, `0` flanging), bass swap net sur le drop, maintien naturel des hi-hats de A sur B. |
| **T2 — BPM fixe sur écart modéré** | 1 track ~165 BPM → 1 track ~175 BPM avec **`BPM: 170 🔒`** | ex. Acidcore / Tribe 165 BPM → Hardtek 175 BPM | Les deux tracks jouent exactement à 170.0 BPM avant, pendant et après la transition, sans aucun changement de vitesse audible. |
| **T3 — Mode `BPM: Libre` sur écart 6–10 BPM** | 1 track ~162 BPM → 1 track ~172 BPM avec **`BPM: Libre`** | ex. Acid Techno 160–162 → Hardtek 172 | Vérifier si le glissement (`Natural` ou `Ultra-smooth`) est suffisamment progressif et ne choque plus à l'oreille. |
| **T4 — Acidcore 303 / gros breakdown** | Track avec long breakdown sans kick suivi d'un gros drop | ex. *Jacidorex*, *Ling Ling*, *Format C:*, *Sparks* | Vérifier que le changement se fait bien **sur le drop** (pas dans l'outro) et que les médiums 303 ne se battent pas. |
| **T5 — Smart Match + ordre mélangé** | Playlist mélangée : 130 BPM, 172 BPM, 145 BPM, 174 BPM, 128 BPM | Mix de genres/BPM variés | Activer `Smart Match` sur un track 172 BPM : vérifier que `Up next` affiche `Scan…` puis de **vrais BPM** et remonte bien le 174 BPM en position suivante (jamais de fausse waveform dans le deck B). |

### 5.2 Grille de retour rapide (à me renvoyer après écoute)

Pour chaque test (`T1` à `T5`), indique simplement :
1. **Auto mix Off (`DJ` barre basse + Settings)** : `OK / KO` — est-ce que ça coupe bien tout immédiatement ?
2. **Stabilité BPM (`BPM fixe` vs `Libre`)** : `OK / KO` — est-ce que la transition de vitesse te paraît naturelle ? Quelle vitesse préfères-tu (`Ultra-smooth` / `Natural` / `BPM fixe`) ?
3. **Calage des kicks (phase)** : `OK / Léger décalage / Double kick` — si décalé, note le `+XX ms` affiché au centre du Booth.
4. **Coupure sortante & hi-hats** : `OK / Coupe encore trop tôt / Trop long` — est-ce que les aigus/hi-hats de A restent bien assez longtemps après le swap ?
5. **Timing sur le drop** : `OK / Trop tôt / Trop tard (outro)` — en mode `Dernier drop` vs `Agressif`.
6. **Smart Match & affichage `Up next` / Waveforms** : `OK / KO` — est-ce que les BPM affichés et la waveform du deck entrant correspondent bien aux bons morceaux ?
