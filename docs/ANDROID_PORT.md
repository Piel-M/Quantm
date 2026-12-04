# Portage Android — Notes d'architecture (à traiter plus tard)

Ce document résume les pistes envisagées pour porter Quantm et son moteur **Seamless DJ** sur Android, une fois la version desktop stabilisée.

## 1. Pourquoi un patch Morphe sur l'APK officiel SoundCloud ne suffit pas

- **Morphe** (écosystème dérivé de ReVanced Patcher) modifie du bytecode DEX/Smali sur une APK existante. C'est très adapté pour bloquer des publicités, débloquer des flags ou ajouter une action légère.
- L'application Android SoundCloud repose sur un pipeline **mono-lecteur (`ExoPlayer`)** et du code obfusqué par R8/ProGuard qui change à chaque mise à jour.
- Injecter dans du Smali un double deck synchronisé, une analyse 3-bandes offline, un PLL de phase, un swap EQ 3-bandes temps réel et des waveforms canvas serait extrêmement fragile et casserait presque à chaque release SoundCloud.

## 2. Architecture recommandée pour Android

Le moteur DJ de Quantm (`beatmatch.js`, `beats.js`, `track-analyzer.js`, `automix.js`, `normalizer.js`, `cues.js`, `mixmemory.js`, `dj-deck.js`) est déjà en JavaScript pur sans dépendance Electron directe.

### Option A — Application autonome Capacitor / Android WebView + service natif (prioritaire, ~90 % de réutilisation)
- **Réutilisation directe** : moteur DJ, Web Audio API (2 decks + filtres EQ + crossfade), analyse offline et UI Canvas/HTML.
- **Couche Kotlin minimale à écrire** :
  - Authentification SoundCloud (WebView OAuth + stockage chiffré du token) et proxy HTTP sans CORS (équivalent de `main.js` sur desktop).
  - `ForegroundService` + `MediaSession` Android (lecture écran verrouillé, contrôles Bluetooth / notification, gestion du focus audio).
  - **Point de vigilance principal (arrière-plan)** : Android bride `setInterval` / `requestAnimationFrame` dans une WebView quand l'écran est éteint. Il faudra :
    - maintenir un `PARTIAL_WAKE_LOCK` léger uniquement pendant la fenêtre de transition, et/ou
    - cadencer la boucle `BeatLock` via un `AudioWorklet` ou un ticker natif Kotlin (qui n'est pas bridé tant que le `ForegroundService` audio tourne).
  - UI mobile adaptée (vue compacte portrait : waveform + contrôles essentiels + éditeur de drops tactile ; vue étendue paysage).

### Option B — Moteur 100 % natif Kotlin + Media3/ExoPlayer + DSP Oboe/AudioProcessor
- Latence audio matérielle minimale et fiabilité maximale en arrière-plan.
- Demande beaucoup plus de travail : réécriture du double lecteur synchronisé, des filtres biquad EQ et du portage mathématique de `beats.js`, `beatmatch.js` et `track-analyzer.js`.
- À envisager uniquement si Option A montre une latence ou une consommation batterie insuffisante en conditions réelles.

## 3. Rôle pertinent d'un patch Morphe (en compagnon)

Un patch Morphe reste une bonne idée en **compagnon** de l'app officielle SoundCloud :
- garder ses tweaks habituels sur l'app SoundCloud,
- ajouter un bouton/raccourci « Ouvrir / envoyer la playlist dans Quantm Android » via un `Intent` Android.
