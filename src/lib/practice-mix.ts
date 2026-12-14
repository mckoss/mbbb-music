// Practice mixes (src/lilypond/mix.js): which track of a song's band MIDI a
// player's part is, and how the mix options read. Pure, shared by the server
// (/api/practice-mix) and the practice player.

export type MixMode = 'boost' | 'minus';

/** One track of a song's band MIDI, after the tempo track (1 = first staff). */
export interface MixTrack {
  track: number;
  name: string;
  instrumentSlug: string | null;
  partNumber: number | null;
}

/** Parts engraved from another instrument's line hear that line (alto horn reads the trombone part). */
const PLAYS_FROM: Record<string, string> = { 'alto-horn': 'trombone' };

/**
 * The track a part plays: same instrument and part number; a part without a
 * number takes its instrument's first track; a numbered part whose number
 * isn't in the MIDI only matches when the instrument has a single track.
 */
export function matchTrack(tracks: MixTrack[], part: { instrumentSlug: string | null; partNumber: number | null }): MixTrack | null {
  if (!part.instrumentSlug) return null;
  for (const slug of [part.instrumentSlug, PLAYS_FROM[part.instrumentSlug]]) {
    if (!slug) continue;
    const same = tracks.filter((t) => t.instrumentSlug === slug);
    if (!same.length) continue;
    if (part.partNumber == null) return same[0];
    return same.find((t) => t.partNumber === part.partNumber) ?? (same.length === 1 ? same[0] : null);
  }
  return null;
}

/**
 * "Trumpet 2 boosted — LilyPond synth" / "Band minus Trumpet 2 — LilyPond
 * synth": a mix is always made from the song's LilyPond band MIDI, and the
 * label says so, like every other recording's (`audioLabel`).
 */
export function mixLabel(name: string, mode: MixMode): string {
  const n = name.replace(/\s+/g, ' ').trim();
  return `${mode === 'boost' ? `${n} boosted` : `Band minus ${n}`} — LilyPond synth`;
}
