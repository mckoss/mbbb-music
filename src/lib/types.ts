// Shared player-facing catalog types, mirroring the shape returned by
// GET /api/catalog (built server-side in src/sync/catalog.js).

import type { SongStatus } from './song-status';

// --- Auth -------------------------------------------------------------------
// Roles, highest-privilege first. 'admin' can view + manage users; 'organizer'
// can manage gig packets; 'member' can view the library. A null role means
// signed-in but not yet approved (the /pending state).
export type Role = 'admin' | 'member' | 'organizer';

export interface SessionUser {
  email: string;
  name: string | null;
  role: Role | null;
}

export interface CatalogPart {
  role?: string | null;
  clef?: string | null;
  shared?: boolean;
  hiddenGlobally?: boolean;
  sha256: string;
  driveFileId?: string; // canonical Drive file id, for targeting metadata corrections
  folderId?: string; // song-folder Drive id, for folder-level song reassignment
  folder?: string | null; // song-folder name (display)
  instrumentSlug: string;
  instrument: string | null;
  key: string | null;
  partNumber: number | null; // first part number (sorting/dedup)
  partNumbers?: number[]; // every number a combined chart covers ("1 & 2" → [1,2])
  format: string; // 'letter' | 'lyre'
  originalName: string | null;
  source: string | null; // canonical source label this copy came from
  generated?: boolean; // app-generated (MuseScore output) — masks manual copies
  modifiedTime?: string | null; // Drive last-modified ISO time
  /** An earlier part a generated part replaced (an original PDF or older app build), offered in pickers. */
  superseded?: boolean;
}

export interface CatalogAsset {
  sha256: string;
  driveFileId?: string; // canonical Drive file id, for targeting metadata corrections
  folderId?: string; // song-folder Drive id, for folder-level song reassignment
  folder?: string | null; // song-folder name (display)
  originalName: string | null;
  source: string | null; // canonical source label this copy came from
  assetType?: string;
  instrumentSlug?: string; // set on audio: the isolated-part instrument, if any
  generated?: boolean; // app-generated (MuseScore output) — masks manual copies
  museScore?: boolean; // set on audio: the app-generated full-band "MuseScore Audio" mix
  lilypond?: boolean; // set on audio: that full-band mix was rendered by the LilyPond pipeline
  omrDraft?: boolean; // set on audio: a draft band mix rendered from a PDF-only song's parts (OMR)
  modifiedTime?: string | null; // Drive last-modified ISO time
  // Admin-corrected start pages inside a whole-band chart ({ slug: 1-based page }),
  // overriding the part labels read from the PDF itself.
  partPages?: Record<string, number>;
}

// Another instrument's part transposed for reading (an app build): e.g. an alto
// sax part read on B-flat trumpet when the saxes are missing. Offered as a
// "read as" option on the source part, never in the part picker.
export interface Transposition extends CatalogAsset {
  from: string; // source instrument slug ('alto-sax')
  to: string; // instrument slug it is written for ('trumpet')
  partNumber: number | null; // the source part's number
  format: string; // 'letter' | 'lyre'
  octave?: number; // octaves a player moved it from the best-fitting one
  draft?: boolean; // read from the band's PDFs by OMR — check against the original
}

// A manually-created score/part hidden by an app-generated replacement. Kept off
// the player/score views but surfaced (clickable) on the Library Status masked
// row. `bucket` records which column it came from; the part fields are present
// only when it came from `parts`.
export interface MaskedItem extends CatalogAsset {
  bucket: 'parts' | 'scores';
  instrument?: string | null;
  key?: string | null;
  partNumber?: number | null;
  partNumbers?: number[];
  format?: string;
}

// An unreachable shortcut (target not readable by the sync). No content/sha; it
// carries a Drive "request access" URL and is surfaced only on the health view.
export interface UnreachableItem {
  assetType: string;
  instrumentSlug: string | null;
  instrument: string | null;
  key: string | null;
  partNumber: number | null;
  format: string;
  originalName: string | null;
  source: string | null;
  driveUrl: string | null;
  unreachable: true;
}

// Count-in tempo for the practice player, resolved from the song's MuseScore
// file (opening tempo/time signature) with optional human overrides. All values
// are in FELT beats — the count a bandleader would give (6/8 → 2 beats per bar).
export interface TuneTempo {
  bpm: number; // felt-beat BPM the count-in ticks at
  beatsPerBar: number; // felt beats per bar (6/8 → 2, 4/4 → 4)
  timeSig: string; // display signature as written, e.g. "6/8"
  pickupBeats?: number; // felt beats of anacrusis; playback starts this many beats early
  source: 'score' | 'override';
}

export interface Tune {
  slug: string; // stable identity (derived from the sync); gig setlists + status key on it
  displaySlug?: string; // slug-like, for download filenames / user-facing slug uses
  title: string;
  videoUrl?: string; // human-entered reference-video link (YouTube), not a synced asset
  tempo?: TuneTempo; // count-in tempo (absent when no .mscz and no override)
  status: SongStatus; // admin-assigned, or 'Unfiled' when unannotated
  lastModified: string | null;
  parts: CatalogPart[];
  scores: CatalogAsset[]; // instrument-less true PDFs (full/band scores)
  notes: CatalogAsset[]; // Google Docs exported to PDF — viewable, never a printable score
  audio: CatalogAsset[];
  musescore: CatalogAsset[];
  images: CatalogAsset[];
  files: CatalogAsset[];
  unreachable: UnreachableItem[];
  masked: MaskedItem[]; // manual scores/parts hidden by a generated replacement
  hiddenParts?: CatalogPart[]; // reversible admin exclusions from player choices
  unclassified?: CatalogAsset[]; // shared charts whose notation needs review
  transpositions?: Transposition[]; // other-instrument readings of parts ("read as")
  draftParts?: CatalogPart[]; // parts engraved from an OMR draft: admin compare only
}

export interface Instrument {
  slug: string;
  label: string;
  key: string | null;
}

/**
 * An Extra Files entry: a stored file not tied to a song, or — when `linkOnly` —
 * a Drive file the app couldn't store (a Google Form, an oversize file, an
 * unreadable shortcut), shown with why and a link to it in Drive.
 */
export interface ExtraFile extends Omit<CatalogAsset, 'sha256'> {
  sha256?: string;
  linkOnly?: boolean;
  reason?: string;
  song?: string;
  driveUrl?: string | null;
}

export interface Catalog {
  tunes: Tune[];
  instruments: Instrument[];
  extras: ExtraFile[];
  sources: string[]; // source labels in priority order (highest first)
  sourceUrls: Record<string, string>; // source label -> Google Drive folder URL
  uniqueCount: number;
  liveCount: number;
}
