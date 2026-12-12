// Choose which of a PDF-only song's part PDFs feed the OMR master score: one
// per instrument + part number (Letter preferred over Lyre — larger engraving
// reads better), skipping shared role charts ("Melody in B♭"), which duplicate
// real parts, and anything app-generated. Ordered like a band score.

import { instrumentLabel } from '../sync/instruments.js';

export const SCORE_ORDER = [
  'flute', 'melodica', 'clarinet', 'soprano-sax', 'alto-sax', 'tenor-sax', 'bari-sax',
  'trumpet', 'mellophone', 'french-horn', 'alto-horn', 'trombone', 'euphonium', 'tuba', 'drums',
];

/**
 * @param {{ parts?: Array<any> }} tune  A catalog tune.
 * @returns {Array<{ sha256: string, name: string, instrumentSlug: string, key: string|null, partNumber: number|null, fileName: string|null }>}
 */
export function selectPdfParts(tune) {
  const best = new Map();
  // The band's own part PDFs: current ones, and any a published build masks
  // (a rebuild must read the band's PDFs, never the app's own output).
  const bandParts = [...(tune.parts ?? []), ...(tune.masked ?? []).filter((m) => m.bucket === 'parts')];
  for (const p of bandParts) {
    if (!p?.sha256 || p.shared || p.generated || !p.instrumentSlug) continue;
    const nums = p.partNumbers ?? (p.partNumber != null ? [p.partNumber] : []);
    const key = `${p.instrumentSlug}|${nums.join('-')}`;
    const cur = best.get(key);
    if (!cur || (cur.format !== 'letter' && p.format === 'letter')) best.set(key, { ...p, nums });
  }
  const rank = (slug) => {
    const i = SCORE_ORDER.indexOf(slug);
    return i < 0 ? SCORE_ORDER.length : i;
  };
  return [...best.values()]
    .sort((a, b) => rank(a.instrumentSlug) - rank(b.instrumentSlug) || (a.nums[0] ?? 0) - (b.nums[0] ?? 0))
    .map((p) => ({
      sha256: p.sha256,
      name: `${instrumentLabel(p.instrumentSlug) || p.instrumentSlug}${p.nums.length ? ` ${p.nums.join(' & ')}` : ''}`,
      instrumentSlug: p.instrumentSlug,
      key: p.key ?? null,
      partNumber: p.nums[0] ?? null,
      fileName: p.originalName ?? null,
    }));
}

const APP_SOURCES = new Set(['lilypond', 'lilypond-omr']);

/**
 * The song's other band PDFs that may hold several players' parts: its full
 * scores and unclassified charts (current, or masked by a published build).
 * The build cuts any that do into their parts (splitCombined).
 *
 * @param {{ scores?: Array<any>, unclassified?: Array<any>, masked?: Array<any> }} tune
 * @returns {Array<{ sha256: string, fileName: string|null }>}
 */
export function combinedPdfs(tune) {
  const all = [
    ...(tune.scores ?? []),
    ...(tune.unclassified ?? []),
    ...(tune.masked ?? []).filter((m) => m.bucket === 'scores' || m.bucket === 'unclassified'),
  ];
  const seen = new Set();
  const out = [];
  for (const a of all) {
    // Never the app's own output (a LilyPond build's or draft's full score).
    if (!a?.sha256 || a.generated || APP_SOURCES.has(a.source) || a.assetType === 'notes' || seen.has(a.sha256)) continue;
    seen.add(a.sha256);
    out.push({ sha256: a.sha256, fileName: a.originalName ?? null });
  }
  return out;
}
