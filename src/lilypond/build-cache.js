// Content-keyed cache of build steps, so a rebuild redoes only the steps whose
// inputs changed. A key names a step and hashes everything that step's output
// depends on (its input files' bytes, the source text it compiles, the tool
// version, the settings); the value is the file it produced, kept in the
// content store (data/cas) like every other blob. The index lives in the
// gitignored data/lilypond/cache.json. Nothing is ever removed from the CAS, but
// `get` still checks the blob is there before reusing it.

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

/** Bump when a cached step's code changes its output without changing its inputs. */
export const RECIPES = {
  /** MuseScore → MusicXML + reference MIDI. */
  export: 1,
  /** Audiveris + bar repair of one part PDF.
   *  2: printed bar numbers come from the left column only (not time-signature digits). */
  omr: 2,
  /** copyist (vendored snapshot) + structure check of one part PDF, or its Audiveris fallback.
   *  2: keeps copyist's real lyrics (cleanLyrics). 3: an empty bar's spacer is replaced by its rest.
   *  4: printed bar numbers come from the left column only (not time-signature digits). */
  read: 4,
  /** AI correction of one OMR part. */
  ai: 2,
  /** LilyPond compile + header/date stamp of one PDF. */
  engrave: 1,
  /** LilyPond MIDI compile. */
  midi: 1,
  /** Expression shaping of the band MIDI (shape.js; its settings are in the key too). */
  shape: 1,
  /** Practice mixes (boosted / minus a part). */
  mix: 1,
};

/** SHA-256 hex of a string or buffer. */
export function hashOf(...parts) {
  const h = createHash('sha256');
  for (const p of parts) {
    h.update(typeof p === 'string' ? p : Buffer.from(p));
    h.update('\0');
  }
  return h.digest('hex');
}

/** SHA-256 hex of a file, streamed. */
export function hashFile(path) {
  return new Promise((ok, fail) => {
    const h = createHash('sha256');
    createReadStream(path)
      .on('data', (d) => h.update(d))
      .on('error', fail)
      .on('end', () => ok(h.digest('hex')));
  });
}

/** A step's cache key: "<step>:<hash of its inputs>". */
export function stepKey(step, ...inputs) {
  return `${step}:${hashOf(String(RECIPES[step] ?? 0), ...inputs.map((x) => (typeof x === 'string' || x instanceof Uint8Array ? x : JSON.stringify(x))))}`;
}

/**
 * @typedef {Object} BuildCache
 * @property {(key: string) => Promise<{ path: string, sha256: string } | null>} get
 * @property {(key: string, path: string) => Promise<{ sha256: string }>} put
 * @property {(sha256: string, prefix: string) => boolean} holds  True when a key with that
 *   step prefix ("mix:") points at this blob.
 */

/**
 * A cache whose files live in a content store directory.
 *
 * @param {{ indexPath: string, casDir: string }} where
 * @returns {BuildCache}
 */
export function buildCache({ indexPath, casDir }) {
  /** @type {Map<string, { sha256: string, at: string }> | null} */
  let index = null;
  const load = () => {
    if (index) return index;
    index = new Map();
    try {
      const parsed = JSON.parse(readFileSync(indexPath, 'utf8'));
      for (const [k, v] of Object.entries(parsed.entries ?? {})) if (v?.sha256) index.set(k, v);
    } catch {
      /* no index yet */
    }
    return index;
  };
  const save = () => {
    mkdirSync(dirname(indexPath), { recursive: true });
    const tmp = `${indexPath}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ entries: Object.fromEntries(load()) }) + '\n', 'utf8');
    renameSync(tmp, indexPath);
  };
  return {
    async get(key) {
      const hit = load().get(key);
      if (!hit) return null;
      const path = resolve(casDir, hit.sha256);
      return existsSync(path) ? { path, sha256: hit.sha256 } : null;
    },
    async put(key, path) {
      const sha256 = await hashFile(path);
      const dest = resolve(casDir, sha256);
      if (!existsSync(dest)) {
        await mkdir(casDir, { recursive: true });
        const tmp = `${dest}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
        await copyFile(path, tmp);
        await rename(tmp, dest);
      }
      load().set(key, { sha256, at: new Date().toISOString() });
      save();
      return { sha256 };
    },
    holds(sha256, prefix) {
      for (const [k, v] of load()) if (v.sha256 === sha256 && k.startsWith(prefix)) return true;
      return false;
    },
  };
}

/** A cache that never hits (no reuse; nothing kept). */
export const noCache = {
  async get() {
    return null;
  },
  async put(_key, path) {
    return { sha256: await hashFile(path) };
  },
  holds() {
    return false;
  },
};
