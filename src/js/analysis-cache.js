// Persistent IndexedDB cache for offline track audio analysis (BPM, beatgrid, Camelot key, drops, 3-band waveform).
// Avoids re-downloading and re-decoding tracks across sessions so Smart Match & Up next populate in < 5 ms.

const DB_NAME = 'quantm-dj-analysis';
const DB_VERSION = 1;
const STORE_NAME = 'tracks';
const SCHEMA_VERSION = 2; // bumped when analysis payload shape improves (e.g. essentia key + 100 Hz bands)
const MAX_ENTRIES = 500;

let dbPromise = null;

function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise(resolve => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          store.createIndex('updatedAt', 'updatedAt');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function hydrateRecord(rec) {
  if (!rec || rec.v !== SCHEMA_VERSION || !(rec.duration > 0)) return null;
  const bands = rec.bands && rec.bands.low ? {
    rate: rec.bands.rate,
    duration: rec.bands.duration,
    low: rec.bands.low instanceof Uint8Array ? rec.bands.low : new Uint8Array(rec.bands.low),
    mid: rec.bands.mid instanceof Uint8Array ? rec.bands.mid : new Uint8Array(rec.bands.mid),
    high: rec.bands.high instanceof Uint8Array ? rec.bands.high : new Uint8Array(rec.bands.high),
    peak: rec.bands.peak instanceof Uint8Array ? rec.bands.peak : new Uint8Array(rec.bands.peak),
    rms: rec.bands.rms instanceof Uint8Array ? rec.bands.rms : new Uint8Array(rec.bands.rms)
  } : null;
  return {
    grid: rec.grid || null,
    bpm: rec.bpm || rec.grid?.bpm || null,
    confidence: rec.confidence || 0,
    key: rec.key || null,
    essentia: !!rec.essentia,
    drumsIn: rec.drumsIn ?? null,
    outroStart: rec.outroStart ?? null,
    firstDrop: rec.firstDrop ?? null,
    bassReturns: Array.isArray(rec.bassReturns) ? rec.bassReturns : [],
    softDrops: Array.isArray(rec.softDrops) ? rec.softDrops : [],
    phraseDrops: Array.isArray(rec.phraseDrops) ? rec.phraseDrops : [],
    beatToEnd: !!rec.beatToEnd,
    bands,
    duration: rec.duration,
    full: !!rec.full
  };
}

/** Read one cached track analysis by track id, or null if absent/stale. */
export async function getCachedAnalysis(trackId) {
  if (trackId == null) return null;
  const db = await openDb();
  if (!db) return null;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(String(trackId));
      req.onsuccess = () => resolve(hydrateRecord(req.result));
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** Batch-read cached analyses for a list of track ids in one IndexedDB transaction. */
export async function getCachedAnalyses(trackIds) {
  const out = new Map();
  if (!Array.isArray(trackIds) || !trackIds.length) return out;
  const db = await openDb();
  if (!db) return out;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      for (const rawId of trackIds) {
        if (rawId == null) continue;
        const req = store.get(String(rawId));
        req.onsuccess = () => {
          const prof = hydrateRecord(req.result);
          if (prof) out.set(rawId, prof);
        };
      }
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => resolve(out);
      tx.onabort = () => resolve(out);
    } catch {
      resolve(out);
    }
  });
}

let writeCount = 0;

/** Persist a track analysis profile to IndexedDB (never overwrites a full profile with a quick-scan). */
export async function putCachedAnalysis(trackId, profile) {
  if (trackId == null || !profile || !(profile.duration > 0)) return false;
  const db = await openDb();
  if (!db) return false;
  const key = String(trackId);
  const record = {
    id: key,
    v: SCHEMA_VERSION,
    updatedAt: Date.now(),
    grid: profile.grid || null,
    bpm: profile.bpm || profile.grid?.bpm || null,
    confidence: profile.confidence || 0,
    key: profile.key || null,
    essentia: !!profile.essentia,
    drumsIn: profile.drumsIn ?? null,
    outroStart: profile.outroStart ?? null,
    firstDrop: profile.firstDrop ?? null,
    bassReturns: profile.bassReturns || [],
    softDrops: profile.softDrops || [],
    phraseDrops: profile.phraseDrops || [],
    beatToEnd: !!profile.beatToEnd,
    bands: profile.bands || null,
    duration: profile.duration,
    full: !!profile.full
  };
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const getReq = store.get(key);
      getReq.onsuccess = () => {
        const cur = getReq.result;
        if (cur && cur.v === SCHEMA_VERSION && cur.full && !record.full) return;
        store.put(record);
      };
      tx.oncomplete = () => {
        if (++writeCount % 25 === 0) pruneOld(db).catch(() => {});
        resolve(true);
      };
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

async function pruneOld(db) {
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const countReq = store.count();
      countReq.onsuccess = () => {
        let excess = countReq.result - MAX_ENTRIES;
        if (excess <= 0) return;
        const idx = store.index('updatedAt');
        const curReq = idx.openCursor();
        curReq.onsuccess = () => {
          const cursor = curReq.result;
          if (cursor && excess > 0) {
            cursor.delete();
            excess--;
            cursor.continue();
          }
        };
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}
