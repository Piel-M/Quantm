// Seamless DJ engine options that can be switched at runtime for A/B listening tests (docs/ROADMAP.md H2.12):
// scripts/quantm-ab.mjs sets them through the live test handle (window.__quantm.tuning). Defaults are the shipped behavior.

/**
 * Which per-beat event the kick aligner, the grid phase refinement and the live observer lock onto:
 * - 'low': rises of the < 200 Hz band (seamless <= 27, shipped default)
 * - 'attack': simultaneous rises of the mids (200-3500 Hz) and highs (> 3500 Hz) (seamless28: often a hi-hat)
 * - 'rms': rises of the full-band level, the loudest event of each beat
 */
export const KICK_SIGNALS = ['low', 'attack', 'rms'];

export const djTuning = { kickSignal: 'low' };

/** Change engine options; returns the new values. Unknown values throw, so a test never runs on a typo. */
export function setDjTuning(patch = {}) {
  if (patch.kickSignal != null) {
    if (!KICK_SIGNALS.includes(patch.kickSignal)) throw new Error(`kickSignal must be one of ${KICK_SIGNALS.join(', ')}`);
    djTuning.kickSignal = patch.kickSignal;
  }
  return { ...djTuning };
}
