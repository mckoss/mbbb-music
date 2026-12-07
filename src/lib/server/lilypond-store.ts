// Server-only record of LilyPond builds (see src/lilypond/pipeline.js). Outputs
// are stored content-addressed in data/cas like synced files; this file records
// which outputs belong to which song plus each build's fidelity report, in the
// writable data/lilypond/state.json. A Drive re-sync never touches it.

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, rename, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { loadConfig } from '../../sync/config.js';
import { lilypondEntries } from '../../lilypond/catalog-entries.js';

export interface LilypondOutput {
  sha256: string;
  name: string;
  kind: 'score' | 'part' | 'audio' | 'source';
  format?: string;
  part?: string;
  size?: number;
  /** Another instrument's part transposed to be read on `to` (a "read as" option). */
  transposition?: { from: string; to: string; partNumber: number | null; /** Octaves a player moved it from the best fit. */ octave?: number };
}

export interface PartCheck {
  reference: string;
  drums: boolean;
  notes: number;
  match: number;
}

export interface OmrPartReport {
  part: string;
  bars: number;
  notes: string[];
  skipped?: string;
  failed?: boolean;
  /** Which reader's notes the part uses: copyist (the PDF's engraving) or Audiveris (OMR). */
  reader?: 'copyist' | 'audiveris';
  /** Bars copyist was unsure of (left for review / the AI pass). */
  flagged?: number;
  /** Bars the AI changed after reviewing the part (both readings as printed). */
  aiChanges?: { page: number; bar: number | null; omr: string | null; ai: string | null }[];
}

export interface LilypondReport {
  title: string;
  origin?: 'omr';
  omr?: OmrPartReport[];
  /** AI correction pass usage, when it ran. */
  ai?: { model: string; calls: number; inputTokens: number; outputTokens: number; cost: number };
  parts: {
    name: string;
    slug: string;
    drums: boolean;
    /** A part made from another (alto horn from trombone), with its range-fit notes. */
    derivedFrom?: string;
    moved?: { from: number; to: number; octaves: number }[];
    outOfRange?: number;
  }[];
  checks: PartCheck[] | null;
  passed: boolean;
  warnings: string[];
  versions: Record<string, string>;
  /** Steps skipped because their inputs had not changed (build cache), in words. */
  reused?: string[];
}

export interface LilypondBuild {
  title: string;
  /** How the master was made: converted from MuseScore, or read from part PDFs. */
  origin?: 'mscz' | 'omr';
  builtAt: string;
  builtBy: string | null;
  /** The MuseScore master's hash, or for OMR builds a hash over the part PDFs used. */
  masterSha256: string;
  outputs: LilypondOutput[];
  report: LilypondReport;
  /** The MusicXML the LilyPond sources were made from (in data/cas). */
  musicxmlSha256?: string;
  /**
   * The band MIDI (in data/cas) and the part each of its tracks plays, after
   * the tempo track: what practice mixes are made from. Null tracks: the MIDI's
   * tracks could not be matched to staves.
   */
  audio?: { midiSha256: string; tracks: string[] | null };
  /**
   * The build's notes exist only in its stored LilyPond master (an AI draft
   * made before the build cache), so a rebuild re-renders only its audio
   * unless forced.
   */
  notesFromLy?: boolean;
  /** An admin chose Audiveris over copyist for this song's PDFs; later builds keep it until changed. */
  reader?: 'audiveris';
  /**
   * A draft (origin 'omr') an admin reviewed and published: its parts replace
   * the band's PDFs for players, like any LilyPond build. A rebuild clears it.
   */
  published?: { at: string; by: string | null };
}

interface StateFile {
  songs: Record<string, LilypondBuild>;
}

function statePath(): string {
  return resolve(loadConfig().dataDir, 'lilypond', 'state.json');
}

export function readState(): StateFile {
  try {
    const parsed = JSON.parse(readFileSync(statePath(), 'utf8'));
    return { songs: parsed.songs ?? {} };
  } catch {
    return { songs: {} };
  }
}

function writeState(data: StateFile): void {
  const path = statePath();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  renameSync(tmp, path);
}

/** mtime of the state file (catalog cache invalidation), or -1 when absent. */
export function stateMtimeMs(): number {
  try {
    return statSync(statePath()).mtimeMs;
  } catch {
    return -1;
  }
}

/** Manifest-shaped entries for every stored LilyPond output. */
export function catalogEntries(): Record<string, object> {
  return lilypondEntries(readState());
}

function sha256File(path: string): Promise<string> {
  return new Promise((ok, fail) => {
    const h = createHash('sha256');
    createReadStream(path)
      .on('data', (d) => h.update(d))
      .on('error', fail)
      .on('end', () => ok(h.digest('hex')));
  });
}

/** Copy a file into the content store; returns its hash and size. */
export async function storeBlob(path: string): Promise<{ sha256: string; size: number }> {
  const sha256 = await sha256File(path);
  const casDir = resolve(loadConfig().dataDir, 'cas');
  const dest = resolve(casDir, sha256);
  const { size } = await stat(path);
  if (!existsSync(dest)) {
    await mkdir(casDir, { recursive: true });
    const tmp = `${dest}.tmp-${process.pid}`;
    await copyFile(path, tmp);
    await rename(tmp, dest);
  }
  return { sha256, size };
}

/** Record (replace) a song's build. */
export function recordBuild(slug: string, build: LilypondBuild): void {
  const data = readState();
  data.songs[slug] = build;
  writeState(data);
}

/**
 * Add "read as" transpositions a player asked for to a song's build, replacing
 * any it already had for the same part and instrument. False when the song was
 * rebuilt meanwhile (the readings were made from other notes).
 */
export function addReadings(slug: string, musicxmlSha256: string, outputs: LilypondOutput[]): boolean {
  const data = readState();
  const build = data.songs[slug];
  if (!build || build.musicxmlSha256 !== musicxmlSha256) return false;
  const same = (a: LilypondOutput['transposition'], b: LilypondOutput['transposition']) =>
    Boolean(a && b && a.from === b.from && a.to === b.to && (a.partNumber ?? null) === (b.partNumber ?? null));
  build.outputs = [...build.outputs.filter((o) => !outputs.some((n) => same(o.transposition, n.transposition))), ...outputs];
  writeState(data);
  return true;
}

/** Publish (or unpublish) a song's draft build to players. False when there is no draft. */
export function setPublished(slug: string, published: boolean, by: string | null): boolean {
  const data = readState();
  const build = data.songs[slug];
  if (!build || build.origin !== 'omr') return false;
  if (published) build.published = { at: new Date().toISOString(), by };
  else delete build.published;
  writeState(data);
  return true;
}

/** Remove a song's LilyPond outputs from the library (blobs stay in the CAS). */
export function removeBuild(slug: string): boolean {
  const data = readState();
  if (!data.songs[slug]) return false;
  delete data.songs[slug];
  writeState(data);
  return true;
}
