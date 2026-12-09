// Which instruments a part of a song's LilyPond build can be read as. Pure (no
// store, no `$lib` alias) so the test runner can load it; read-as.ts passes in
// the song's build.

import { READ_AS } from '../../lilypond/derive.js';
import { DEFAULT_KEY_BY_SLUG, detectInstrument, detectPartNumbers, instrumentLabel, translatePartName } from '../../sync/instruments.js';
import { instrumentDisplay } from '../format.js';
import type { ReadAsInfo } from '../read-as.js';

interface BuildLike {
  musicxmlSha256?: string;
  report: { parts: { name: string; drums: boolean; derivedFrom?: string }[] };
}

const label = (slug: string) => instrumentDisplay(instrumentLabel(slug) ?? slug, DEFAULT_KEY_BY_SLUG[slug] ?? null);
const numberOf = (name: string) => detectPartNumbers(translatePartName(name))[0] ?? null;
const slugOf = (name: string) => detectInstrument(translatePartName(name))?.slug ?? null;

/**
 * Every other instrument the part of `from` (number `partNumber`) can be read
 * as, or why none. A part the build derived (an alto horn part made from a
 * trombone) is read from the part it was made from, named in `source`.
 */
export function readAsTargets(build: BuildLike | undefined, from: string, partNumber: number | null): ReadAsInfo {
  const none = (why: string): ReadAsInfo => ({ targets: [], why });
  if (!build) return none('This song has no LilyPond build to transpose from.');
  if (!build.musicxmlSha256) return none('This song’s LilyPond build is too old to transpose from; an admin needs to rebuild it.');
  const pitched = build.report.parts.filter((p) => !p.drums && slugOf(p.name) === from);
  const pick = <T extends { name: string }>(parts: T[]) =>
    parts.filter((p) => numberOf(p.name) === partNumber || (partNumber == null && parts.length === 1));
  let source: ReadAsInfo['source'] = null;
  if (!pick(pitched.filter((p) => !p.derivedFrom)).length) {
    const origin = pick(pitched.filter((p) => p.derivedFrom))[0]?.derivedFrom;
    const fromSlug = origin ? slugOf(origin) : null;
    if (!origin || !fromSlug) return none('This part is not one of the LilyPond build’s own parts, so it can’t be transposed.');
    source = { from: fromSlug, partNumber: numberOf(origin) };
  }
  const skip = new Set([from, source?.from]);
  return {
    targets: Object.keys(READ_AS)
      .filter((to) => !skip.has(to))
      .map((to) => ({ to, label: label(to) }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    why: null,
    source,
  };
}
