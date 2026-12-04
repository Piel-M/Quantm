// Module Web Worker executing 3-band envelope + drop + <180 Hz kick-grid extraction off the main thread.
import { extractTrackProfile } from './track-analyzer.js';

self.onmessage = (ev) => {
  const { id, pcmBuffer, sampleRate, opts } = ev.data || {};
  try {
    const mono = new Float32Array(pcmBuffer);
    const profile = extractTrackProfile(mono, sampleRate, opts || {});
    if (!profile) {
      self.postMessage({ id, profile: null });
      return;
    }
    const transfer = profile.bands ? [
      profile.bands.low.buffer,
      profile.bands.mid.buffer,
      profile.bands.high.buffer,
      profile.bands.peak.buffer,
      profile.bands.rms.buffer
    ] : [];
    self.postMessage({ id, profile }, transfer);
  } catch {
    self.postMessage({ id, profile: null });
  }
};
