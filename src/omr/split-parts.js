// Cut a combined PDF into its players' parts before the notes are read.
//
// The band often gets an arrangement as ONE PDF: a conductor's score followed by
// every player's part back to back ("Trumpet 1 in B♭" on pages 7–8, "Trumpet 2
// in B♭" on 9–10, …). Reading that whole file as one part runs every part into
// one, so the build finds the parts first and reads each on its own:
//
//   - a score page names several staves down its left margin ("Trumpet 1",
//     "Horn in F", or "Tpt.", "Hn." on later systems) — skipped;
//   - a part's first page names the part once, at the top left;
//   - the pages after it, up to the next part or score page, are that part.
//
// `partSections` is the pure half (page text in, sections out); `extractPages`
// writes a section's pages to their own PDF with pdf-lib.

import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { PDFDocument } from 'pdf-lib';

import { abortSignal } from '../lilypond/abort.js';

import { detectInstrument, detectKey, detectPartNumbers, instrumentLabel } from '../sync/instruments.js';

const execFileP = promisify(execFile);

// Staff and part names sit in the left margin (the band's charts put them at
// 3–12% of the page width); a part's own name is near the top of its first page.
const LEFT_MARGIN = 0.12;
const HEAD_BAND = 0.25;
const TOP_BAND = 0.1;

// Labels the filename vocabulary doesn't know. An E♭ horn is the band's alto horn.
const LABEL_ALIASES = [[/\bhorn in e(?:b|♭|-?flat)\b/i, 'alto-horn']];

/** A staff-name abbreviation on a score's later systems: "Tpt.", "Hn.", "Tbn. 2". */
const ABBREVIATION = /^[A-Z][a-z]{0,4}\.\s?\d*$/;

/**
 * The instrument a part label names, or null.
 * @param {string} label
 * @returns {{ slug: string, key: string|null, partNumber: number|null } | null}
 */
export function labelInstrument(label) {
  const text = String(label ?? '');
  const alias = LABEL_ALIASES.find(([re]) => re.test(text));
  const inst = alias ? { slug: alias[1], defaultKey: null } : detectInstrument(text);
  if (!inst) return null;
  return {
    slug: inst.slug,
    key: detectKey(text) ?? inst.defaultKey ?? null,
    partNumber: detectPartNumbers(text)[0] ?? null,
  };
}

/**
 * Text runs in the left margin, each joined with an accidental printed as its
 * own run just after it on the same line ("Trumpet 1 in B" + "b" → "… in Bb").
 * @param {{ text: string, x: number, y: number }[]} items
 * @param {number} width
 */
function marginLabels(items, width) {
  const margin = width * LEFT_MARGIN;
  const out = [];
  for (const it of items) {
    if (!(it.x < margin) || /^[\d\s.,:;'"|()-]*$/.test(it.text)) continue;
    const accidental = items.find(
      (o) => o !== it && /^[b#♭♯]$/.test(o.text) && Math.abs(o.y - it.y) < 6 && o.x > it.x && o.x - it.x < it.text.length * 9,
    );
    out.push({ ...it, text: accidental && /\b[A-G]$/.test(it.text) ? it.text + accidental.text : it.text });
  }
  return out.sort((a, b) => a.y - b.y || a.x - b.x);
}

/**
 * @typedef {{ text: string, x: number, y: number }} TextItem
 * @typedef {{ width: number, height: number, items: TextItem[] }} PageText
 * @typedef {{ label: string, from: number, to: number, slug: string|null, key: string|null, partNumber: number|null }} Section
 */

/**
 * What one page is: part of a conductor's score, the first page of a part
 * (with its label), or a page that carries on whatever came before.
 * @param {PageText} page
 * @returns {{ kind: 'score' } | { kind: 'head', label: string } | { kind: 'more' }}
 */
export function pageKind(page) {
  const labels = marginLabels(page.items ?? [], page.width);
  const staves = new Set(labels.filter((l) => labelInstrument(l.text) || ABBREVIATION.test(l.text)).map((l) => Math.round(l.y)));
  if (staves.size >= 2) return { kind: 'score' };
  const top = labels.filter((l) => l.y < page.height * HEAD_BAND);
  const named = top.find((l) => labelInstrument(l.text));
  if (named) return { kind: 'head', label: named.text };
  // An instrument the vocabulary doesn't know ("Accordion (opt.)") still starts
  // a part when its name heads the page; it must not run on into the part before.
  // Music-font glyphs ("j" for a flag, "b" for a flat) share the margin, so the
  // name must hold a real word.
  const first = top[0];
  if (first && first.y < page.height * TOP_BAND && /[A-Za-z]{3,}/.test(first.text)) return { kind: 'head', label: first.text };
  return { kind: 'more' };
}

/**
 * The players' parts in a combined PDF, in page order. Empty unless the PDF
 * holds at least two parts (a single part, a score alone, or a scan with no
 * text layer is not split). Score pages belong to no part.
 *
 * @param {PageText[]} pages
 * @returns {{ sections: Section[], scorePages: number[] }}
 */
export function partSections(pages) {
  /** @type {Section[]} */
  const sections = [];
  const scorePages = [];
  /** @type {Section|null} */
  let open = null;
  pages.forEach((page, i) => {
    const n = i + 1;
    const k = pageKind(page);
    if (k.kind === 'score') {
      scorePages.push(n);
      open = null;
    } else if (k.kind === 'head') {
      const inst = labelInstrument(k.label);
      open = { label: k.label, from: n, to: n, slug: inst?.slug ?? null, key: inst?.key ?? null, partNumber: inst?.partNumber ?? null };
      sections.push(open);
    } else if (open) {
      open.to = n;
    }
  });
  return sections.length >= 2 ? { sections, scorePages } : { sections: [], scorePages: [] };
}

/** "pages 7–8" / "page 7". */
export function pagesText(s) {
  return s.from === s.to ? `page ${s.from}` : `pages ${s.from}–${s.to}`;
}

/** A part's display name: "Trumpet 1", "Alto horn". */
export function sectionName(s) {
  return `${instrumentLabel(s.slug) || s.slug}${s.partNumber != null ? ` ${s.partNumber}` : ''}`;
}

/**
 * Write pages `from`–`to` (1-based, inclusive) of a PDF to a new PDF. The output
 * carries no dates, so the same pages give the same bytes (the build cache keys
 * a reading on them).
 * @param {string} src
 * @param {number} from
 * @param {number} to
 * @param {string} out
 */
export async function extractPages(src, from, to, out) {
  let doc;
  try {
    doc = await PDFDocument.load(await readFile(src), { updateMetadata: false });
  } catch {
    // An encrypted PDF (the usual "no editing" flag) can't be copied by pdf-lib;
    // Ghostscript can, and leaving out its date and ID keeps the bytes the same.
    await execFileP(
      process.env.GS_BIN || 'gs',
      ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=pdfwrite', '-dOmitInfoDate', '-dOmitID', '-dOmitXMP', `-dFirstPage=${from}`, `-dLastPage=${to}`, '-o', out, src],
      { signal: abortSignal(), maxBuffer: 16 * 1024 * 1024 },
    );
    return;
  }
  const part = await PDFDocument.create({ updateMetadata: false });
  const indices = Array.from({ length: to - from + 1 }, (_, i) => from - 1 + i);
  for (const page of await part.copyPages(doc, indices)) part.addPage(page);
  await writeFile(out, await part.save({ useObjectStreams: false }));
}

/**
 * @typedef {{ pdfPath: string, name: string, instrumentSlug: string|null, key?: string|null, partNumber?: number|null, origin?: string }} PlannedPart
 */

/**
 * The parts a PDF-only build reads. Every band PDF that holds several parts — a
 * combined score-and-parts file, or a part PDF with two players' parts — is cut
 * into those parts (conductor's score pages skipped). A part cut from a combined
 * PDF replaces a whole-file part PDF for the same instrument and number (or one
 * with no number), so "Trumpets.pdf" gives way to Trumpet 1 and Trumpet 2.
 *
 * @param {PlannedPart[]} parts     One PDF per part (selectPdfParts), in score order.
 * @param {{ pdfPath: string, name: string }[]} combined  Other band PDFs that may hold parts.
 * @param {{ workDir: string, order: string[], readPages: (path: string) => Promise<PageText[]>, log?: (msg: string) => void }} opts
 * @returns {Promise<{ parts: PlannedPart[], notes: string[] }>}
 */
export async function splitCombined(parts, combined, opts) {
  const { mkdir } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const log = opts.log ?? (() => {});
  const notes = [];
  /** @type {PlannedPart[]} */
  const cut = [];
  const cutFrom = new Set();
  const seen = new Map(); // slug|number -> where it came from
  const candidates = [...parts.map((p) => ({ pdfPath: p.pdfPath, name: p.fileName ?? p.name })), ...combined];
  const done = new Set();
  for (const c of candidates) {
    if (done.has(c.pdfPath)) continue;
    done.add(c.pdfPath);
    let found;
    try {
      found = partSections(await opts.readPages(c.pdfPath));
    } catch {
      continue; // unreadable: no text layer to split by
    }
    if (!found.sections.length) continue;
    cutFrom.add(c.pdfPath);
    await mkdir(opts.workDir, { recursive: true });
    log(`${c.name} holds ${found.sections.length} parts; reading each on its own`);
    if (found.scorePages.length) notes.push(`Skipped the conductor's score in ${c.name} (${pagesText({ from: found.scorePages[0], to: found.scorePages.at(-1) })}).`);
    for (const s of found.sections) {
      if (!s.slug) {
        notes.push(`Not read: "${s.label}" (${pagesText(s)} of ${c.name}) — not one of the band's instruments.`);
        continue;
      }
      const key = `${s.slug}|${s.partNumber ?? ''}`;
      if (seen.has(key)) {
        notes.push(`Not read: "${s.label}" (${pagesText(s)} of ${c.name}) — ${sectionName(s)} is already read from ${seen.get(key)}.`);
        continue;
      }
      const origin = `${pagesText(s)} of ${c.name}`;
      seen.set(key, origin);
      const pdfPath = join(opts.workDir, `${cut.length + 1}-${s.slug}${s.partNumber != null ? `-${s.partNumber}` : ''}.pdf`);
      await extractPages(c.pdfPath, s.from, s.to, pdfPath);
      cut.push({ pdfPath, name: sectionName(s), instrumentSlug: s.slug, key: s.key, partNumber: s.partNumber, origin: `Read from ${origin} ("${s.label}").` });
    }
  }
  if (!cut.length) return { parts, notes };
  const covers = (p) =>
    cut.some((c) => c.instrumentSlug === p.instrumentSlug && (p.partNumber == null || c.partNumber == null || c.partNumber === p.partNumber));
  const kept = [];
  for (const p of parts) {
    if (cutFrom.has(p.pdfPath)) continue;
    if (covers(p)) {
      notes.push(`Not read: ${p.fileName ?? p.name} — ${p.name} is read from the combined PDF instead.`);
      continue;
    }
    kept.push(p);
  }
  const rank = (slug) => {
    const i = opts.order.indexOf(slug ?? '');
    return i < 0 ? opts.order.length : i;
  };
  const all = [...kept, ...cut].sort(
    (a, b) => rank(a.instrumentSlug) - rank(b.instrumentSlug) || (a.partNumber ?? 0) - (b.partNumber ?? 0),
  );
  return { parts: all, notes };
}
