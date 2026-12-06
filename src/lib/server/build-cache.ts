// The server's build-step cache (src/lilypond/build-cache.js): its index in the
// gitignored data/lilypond/cache.json, its files in data/cas. One instance per
// process, shared by the build queue and the practice-mix renderer.
import { resolve } from 'node:path';

import { buildCache, type BuildCache } from '../../lilypond/build-cache.js';
import { loadConfig } from '../../sync/config.js';

let cache: BuildCache | null = null;

export function getBuildCache(): BuildCache {
  if (!cache) {
    const dataDir = loadConfig().dataDir;
    cache = buildCache({ indexPath: resolve(dataDir, 'lilypond', 'cache.json'), casDir: resolve(dataDir, 'cas') });
  }
  return cache;
}
