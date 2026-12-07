// Instrument and key detection used to parse messy Drive part filenames into
// canonical metadata. Labels and tunings follow the player-facing list in
// docs/design.md. Detection is best-effort: an unrecognized filename still
// syncs, it just carries a null instrument for an admin to resolve later.

/**
 * Canonical player-facing instruments. `slug` is used in filenames; `match`
 * lists lowercase substrings (longest/most specific first) that map a source
 * filename to this instrument. Order in the array matters: more specific
 * instruments must precede the generic families they contain (e.g. "baritone
 * saxophone" before "baritone").
 *
 * `match` also carries foreign-language names, because MuseScore exports the band
 * actually uses name parts in French/Spanish/Italian/German (e.g. "Trompette_en_Sib",
 * "Flûte", "Saxophone_Baryton", "Batterie"). Accented forms are listed verbatim
 * since matching is a plain lowercase substring test (no accent folding). One trap:
 * bare French "Baryton" means the baritone horn (euphonium), so only the QUALIFIED
 * "saxophone baryton" maps to bari sax — never bare "baryton".
 *
 * @typedef {{ label: string, slug: string, defaultKey: string|null, match: string[] }} Instrument
 * @type {Instrument[]}
 */
const INSTRUMENTS = [
  // Before alto-sax: its bare "alto" matcher would otherwise swallow "alto horn".
  { label: 'Alto horn', slug: 'alto-horn', defaultKey: 'eflat', match: ['alto horn', 'altohorn', 'althorn', 'tenor horn', 'eb horn', 'e flat horn'] },
  { label: 'Alto saxophone', slug: 'alto-sax', defaultKey: 'eflat', match: ['alto saxophone', 'alto sax', 'altosax', 'saxophone alto', 'saxofon alto', 'saxo alto', 'alto'] },
  { label: 'Soprano saxophone', slug: 'soprano-sax', defaultKey: 'bflat', match: ['soprano saxophone', 'soprano sax', 'saxophone soprano', 'saxofon soprano', 'soprano'] },
  { label: 'Tenor saxophone', slug: 'tenor-sax', defaultKey: 'bflat', match: ['tenor saxophone', 'tenor sax', 'tenorsax', 'saxophone tenor', 'sax tenor', 'saxofon tenor', 'saxo tenor'] },
  { label: 'Baritone saxophone', slug: 'bari-sax', defaultKey: 'eflat', match: ['baritone saxophone', 'baritone sax', 'bari saxophone', 'bari sax', 'saxophone baryton', 'sax baryton', 'saxofon baritono', 'saxo baritono'] },
  { label: 'Clarinet', slug: 'clarinet', defaultKey: 'bflat', match: ['clarinet', 'clarinette', 'clarinete', 'klarinette', 'clarinetto'] },
  { label: 'Flute', slug: 'flute', defaultKey: null, match: ['flute', 'flauta', 'flote', 'flauto', 'traversiere'] },
  { label: 'Trumpet', slug: 'trumpet', defaultKey: 'bflat', match: ['trumpet', 'cornet', 'trompette', 'trompeta', 'trompete', 'tromba'] },
  { label: 'Mellophone', slug: 'mellophone', defaultKey: 'f', match: ['mellophone'] },
  { label: 'French horn', slug: 'french-horn', defaultKey: 'f', match: ['french horn', 'horn in f', 'mellophonium'] },
  { label: 'Trombone', slug: 'trombone', defaultKey: 'bflat', match: ['trombone', 'posaune', 'trombon', 'trombone tenore'] },
  { label: 'Euphonium', slug: 'euphonium', defaultKey: 'bflat', match: ['euphonium', 'baritone horn', 'baritone', 'bombardino', 'euphonion'] },
  { label: 'Tuba', slug: 'tuba', defaultKey: 'bflat', match: ['sousaphone', 'tuba'] },
  { label: 'Melodica', slug: 'melodica', defaultKey: null, match: ['melodica'] },
  { label: 'Drums / percussion', slug: 'drums', defaultKey: null, match: ['drum set', 'drumset', 'drum kit', 'snare drum', 'bass drum', 'tenor drum', 'marching tenor', 'cymbal', 'congas', 'percussion', 'percusion', 'percussione', 'batterie', 'bateria', 'tamburo', 'drums', 'drum'] },
];

/**
 * Default written key per instrument slug (null for untransposed instruments
 * like flute/drums). A trumpet part with no explicit key token is still in B♭,
 * so consumers can fold this in to get the effective transposition.
 */
export const DEFAULT_KEY_BY_SLUG = Object.fromEntries(INSTRUMENTS.map((i) => [i.slug, i.defaultKey]));

/** Public {slug,label,key} list of selectable instruments (for UI dropdowns). */
export const INSTRUMENT_CHOICES = INSTRUMENTS.map(({ slug, label, defaultKey }) => ({ slug, label, key: defaultKey }));

/** Canonical display label for an instrument slug, or null if unknown. */
export const LABEL_BY_SLUG = Object.fromEntries(INSTRUMENTS.map((i) => [i.slug, i.label]));
export function instrumentLabel(slug) {
  return LABEL_BY_SLUG[slug] ?? null;
}

/**
 * Fold a string for matching: strip diacritics (so MuseScore's "Trompette",
 * "Flûte", "Saxophone Ténor" — often stored with decomposed accents — match plain
 * ASCII needles), lowercase, and collapse underscores AND hyphens to single
 * spaces. The separator collapse is why multi-word matchers like "tenor saxophone"
 * hit "Tenor_Saxophone" and "hot-to-go-tenor-saxophone" alike; without it
 * "Baritone_Sax" would also slip past bari-sax into Euphonium's generic "baritone".
 *
 * @param {string} s
 * @returns {string}
 */
function foldForMatch(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // drop the combining accent marks
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');
}

/**
 * Detect an instrument from a source filename (extension already stripped is
 * fine; the search is substring based, case- and accent-insensitive).
 *
 * @param {string} text
 * @returns {Instrument | null}
 */
export function detectInstrument(text) {
  const haystack = foldForMatch(text);
  const aliases = [
    [/\bmello\b/, 'mellophone'],
    [/\bbone(?:s)?\b/, 'trombone'],
    [/\bbearitone\b/, 'euphonium'],
    [/\bnet\s*\d+\b/, 'clarinet'],
    [/\btenors\b(?!\s*drum)/, 'tenor-sax'],
    [/\b(?:caisse claire|grosses? caisses?|tambours? tenor|cymbales?|tambourine)\b/, 'drums'],
    [/\b(?:cor en fa|corno in f|waldhorn)\b/, 'french-horn'],
    // "Horns 1 & 2 in F", "Horn 1 in F": a horn written in F is the French horn.
    [/\bhorns?\b(?:\s+\d+(?:\s*(?:&|and)\s*\d+)?)?\s+in f\b/, 'french-horn'],
    [/\bbaryton\b/, 'euphonium'],
  ];
  // Specific canonical names precede shorthand (e.g. Saxophone Baryton).
  for (const inst of INSTRUMENTS) {
    if (inst.match.some((needle) => haystack.includes(foldForMatch(needle)))) {
      return inst;
    }
  }
  const alias = aliases.find(([pattern]) => pattern.test(haystack));
  if (alias) return INSTRUMENTS.find((i) => i.slug === alias[1]) ?? null;
  return null;
}

/**
 * Known French MuseScore part names → English. Some arrangements the band uses
 * come from French sources and name their percussion in French ("Caisse claire",
 * "Grosses caisses", "Tambours ténor"); these aren't covered by the instrument
 * matchers above (or collapse ambiguously into the generic drum family), so a
 * build would slug them with the raw French. Translating first yields clean,
 * distinct English part names/filenames. Folded (accent/case/separator-insensitive)
 * needles, most specific first; the English value replaces the whole part name.
 */
const PART_NAME_TRANSLATIONS = [
  ['caisse claire', 'Snare Drum'],
  ['grosses caisses', 'Bass Drum'],
  ['grosse caisse', 'Bass Drum'],
  ['tambours tenor', 'Tenor Drums'],
  ['tambour tenor', 'Tenor Drums'],
  ['cymbales', 'Cymbals'],
  ['cymbale', 'Cymbals'],
];

/**
 * Translate a known foreign-language part name to its English equivalent, or
 * return the name unchanged when nothing matches. A trailing instance number is
 * preserved ("Cymbales 2" → "Cymbals 2"). Matching is accent/case-insensitive.
 *
 * @param {string} name
 * @returns {string}
 */
export function translatePartName(name) {
  const folded = foldForMatch(name);
  for (const [needle, english] of PART_NAME_TRANSLATIONS) {
    if (folded.includes(needle)) {
      const trailing = String(name ?? '').match(/\s*(\d{1,2})\s*$/);
      return trailing ? `${english} ${trailing[1]}` : english;
    }
  }
  return name;
}

const KEY_PATTERNS = [
  { slug: 'bflat', re: /\b(b[-\s]?flat|b♭|in\s*b\b)/i },
  { slug: 'eflat', re: /\b(e[-\s]?flat|e♭)/i },
  { slug: 'aflat', re: /\b(a[-\s]?flat|a♭)/i },
  { slug: 'fsharp', re: /\b(f[-\s]?sharp|f♯)/i },
  { slug: 'f', re: /\b(in\s*f|horn in f)\b/i },
  { slug: 'c', re: /\b(concert|in\s*c)\b/i },
];

/**
 * Detect a written key/transposition token from a source filename. Returns a
 * key slug like "bflat" or null when none is present. Underscores (common in
 * exported filenames like "trumpet_in_bb") are treated as separators, and the
 * bare "Bb"/"Eb"/"F#" shorthand is recognized as a standalone token.
 *
 * @param {string} text
 * @returns {string | null}
 */
export function detectKey(text) {
  const haystack = String(text ?? '').replace(/_/g, ' ');
  if (/\b(?:en\s+)?sib\b/i.test(haystack)) return 'bflat';
  if (/\b(?:en\s+)?mib\b/i.test(haystack)) return 'eflat';
  for (const { slug, re } of KEY_PATTERNS) {
    if (re.test(haystack)) return slug;
  }
  // Shorthand transposition as a standalone token: "Bb" -> bflat, "Eb" ->
  // eflat, "F#" -> fsharp, etc. Require a separator before the note letter so
  // ordinary words ("crab", "Feb") don't match.
  const m = haystack.match(/(?:^|[\s-])([a-g])\s*(b|flat|#|♭|sharp|♯)(?=[\s.)\-]|$)/i);
  if (m) {
    const note = m[1].toLowerCase();
    const accidental = /#|♯|sharp/i.test(m[2]) ? 'sharp' : 'flat';
    return note + accidental;
  }
  return null;
}

/**
 * Detect a part number from a name. Recognizes an explicit "part N" token —
 * including the app-generated glued form "…-part1-letter" — anywhere in the name,
 * and otherwise a bare trailing number ("Trumpet 2", "Trumpet - 2"). Returns the
 * integer part number (>= 1) or null. A "0" is not a valid part number (it appears
 * in this library as a voicing/version index, e.g. "alto_sax_0"), so it's rejected.
 *
 * @param {string} text
 * @returns {number | null}
 */
export function detectPartNumber(text) {
  const s = String(text ?? '').replace(/\.[^.]+$/, '');
  // An explicit "part 2" / "part2" / "part-2" token. The generated naming glues
  // it before the format ("…-part1-letter"), where the trailing-number rule can't
  // see it. Word-bounded so it never fires inside another word.
  const explicit = s.match(/\bpart[\s_-]*(\d{1,2})\b/i);
  if (explicit) {
    const n = Number(explicit[1]);
    if (Number.isInteger(n) && n >= 1) return n;
  }
  // Otherwise a bare number at the very end ("Trumpet 2", "Trumpet_2").
  const m = s.match(/(?:^|[\s_-])(\d{1,2})\s*$/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

// One number, or a run of them joined by a separator (`&`, `and`, `,`, `+`, `-`,
// `–`, `to`, with optional spaces/underscores) — a combined part like "1 & 2".
const PART_RUN = '\\d{1,2}(?:[\\s_]*(?:&|and|\\+|,|/|_|-|–|to)[\\s_]*\\d{1,2})*';
const PART_EXPLICIT = new RegExp(`(?:^|[\\s_-])part[\\s_-]*(${PART_RUN})`, 'i');
const PART_TRAILING = new RegExp(`(?:^|[\\s_-])(${PART_RUN})\\s*$`, 'i');

/**
 * Detect every part number a chart covers, as an ordered, de-duplicated list.
 * A single part yields one number ("Trumpet 2" → [2]); a combined part yields
 * several ("Trumpet 1 & 2" → [1, 2], the generated "…-part1-2-…" → [1, 2]).
 *
 * Reads an explicit "part …" token first (the generated glued form), else a
 * trailing run of numbers. A "0" is rejected (a voicing/version index, not a
 * part). Returns [] when no part number is present.
 *
 * @param {string} text
 * @returns {number[]}
 */
export function detectPartNumbers(text) {
  const s = String(text ?? '')
    .replace(/\.[^.]+$/, '')
    .replace(/[\s_-]*\([^)]*\)\s*$/, '')
    // A key after the numbers ("Clarinets 1 & 2 in Bb") is not part of them.
    .replace(/[\s_-]+in[\s_-]+[a-g](?:b|♭|#|♯|[\s_-]?flat|[\s_-]?sharp)?\s*$/i, '');
  const group = (s.match(PART_EXPLICIT) || s.match(PART_TRAILING))?.[1];
  if (!group) return [];
  const nums = (group.match(/\d{1,2}/g) || []).map(Number).filter((n) => Number.isInteger(n) && n >= 1);
  return [...new Set(nums)];
}
