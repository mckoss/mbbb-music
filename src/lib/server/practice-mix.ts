// Practice mixes, made on demand from a song's LilyPond band MIDI and kept in
// the build cache (data/cas, keyed by the MIDI, track, mode and settings), so
// each is rendered once and served like any blob after that. One render runs at
// a time; asking for one that is being made waits for that render. Each render
// is recorded in the Processing history.

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { stepKey } from '../../lilypond/build-cache.js';
import { mixSettings, renderPracticeMix } from '../../lilypond/mix.js';
import { pickSoundfont, soundfontId, toolPaths } from '../../lilypond/pipeline.js';
import { detectInstrument, detectPartNumbers, translatePartName } from '../../sync/instruments.js';
import { slugify } from '../../sync/slugify.js';
import { mixLabel, type MixMode, type MixTrack } from '$lib/practice-mix';
import { getBuildCache } from './build-cache.js';
import { trackRun } from './build-history.js';
import { casPath } from './library.js';
import { readState } from './lilypond-store.js';

/** The tracks a song's practice mixes can be made from (none without a LilyPond build's MIDI). */
export function mixTracksFor(slug: string): MixTrack[] {
  const tracks = readState().songs[slug]?.audio?.tracks;
  if (!tracks) return [];
  return tracks.map((name, i) => {
    const text = translatePartName(name);
    return { track: i + 1, name, instrumentSlug: detectInstrument(text)?.slug ?? null, partNumber: detectPartNumbers(text)[0] ?? null };
  });
}

/** True when this blob is a practice mix (served by /blob like a catalog file). */
export function isPracticeMix(sha256: string): boolean {
  return getBuildCache().holds(sha256, 'mix:');
}

const inflight = new Map<string, Promise<{ sha256: string }>>();
let queue: Promise<unknown> = Promise.resolve();

/**
 * The practice mix of one track: from the cache, or rendered now.
 *
 * @throws when the song has no band MIDI or no such track.
 */
export async function practiceMix(slug: string, track: number, mode: MixMode, by: string | null): Promise<{ sha256: string; label: string; reused: boolean }> {
  const build = readState().songs[slug];
  const midiSha = build?.audio?.midiSha256;
  const t = mixTracksFor(slug).find((x) => x.track === track);
  if (!build || !midiSha || !t) throw new Error('No practice mix for this part: the song needs a LilyPond build with its band MIDI.');
  const label = mixLabel(t.name, mode);
  const cache = getBuildCache();
  const soundfont = await pickSoundfont(toolPaths().soundfont);
  const key = stepKey('mix', midiSha, String(track), mode, mixSettings(), await soundfontId(soundfont));
  const hit = await cache.get(key);
  if (hit) return { sha256: hit.sha256, label, reused: true };
  let job = inflight.get(key);
  if (!job) {
    const run = async () => {
      const end = trackRun('mix', `Practice mix: ${build.title} — ${label}`, by, slug);
      const workDir = await mkdtemp(join(tmpdir(), 'mbbb-mix-'));
      try {
        const mp3 = await renderPracticeMix({ midi: await readFile(casPath(midiSha)), track, mode, workDir });
        const { sha256 } = await cache.put(key, mp3);
        end({ files: [{ sha256, name: `${slug}-${slugify(t.name)}-${mode === 'boost' ? 'boosted' : 'minus'}.mp3`, kind: 'audio' }] });
        return { sha256 };
      } catch (err) {
        end({ error: err instanceof Error ? err.message : String(err) });
        throw err;
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    };
    job = queue.then(run, run);
    queue = job.catch(() => {});
    inflight.set(key, job);
    void job.finally(() => inflight.delete(key)).catch(() => {});
  }
  const { sha256 } = await job;
  return { sha256, label, reused: false };
}
