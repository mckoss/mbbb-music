// "Read as": a part transposed for another instrument, made when a player asks
// for it (src/lib/server/read-as.ts) and kept with the song's LilyPond build.

/** What can be made for a part: every other pitched instrument, or why none. */
export interface ReadAsInfo {
  /** Instruments the part can be read as (slug + player-facing label). */
  targets: { to: string; label: string }[];
  /** Why there are none, in words, when the song or part can't be transposed. */
  why: string | null;
}
