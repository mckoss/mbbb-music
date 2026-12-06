// Rough progress of a LilyPond build, read from the log lines the server
// streams (src/omr/pipeline.js, src/omr/correct.js, src/lilypond/pipeline.js).
// Used only to draw the admin's progress bar, so it is an estimate: reading
// the part PDFs (and the AI pass) dominates a draft build, engraving the rest.

export interface BuildProgress {
  /** 0..1, never going back as lines arrive. */
  fraction: number;
  /** "Part 4 of 9 — Trumpet · AI checking page 2 of 3", "Engraving PDFs", … */
  stage: string;
  /** Parts read so far / to read (PDF builds), else null. */
  part: { index: number; total: number } | null;
}

const READ_SHARE = 0.85; // of a PDF build, reading (OMR + AI) the parts
const AFTER_READ: [RegExp, number, string][] = [
  [/^Exporting MusicXML/, 0.05, 'Exporting from MuseScore'],
  [/^Converting MusicXML/, 0.87, 'All parts read · converting to LilyPond'],
  [/^Planned /, 0.88, 'Planning parts'],
  [/^Engraving /, 0.9, 'Engraving PDFs'],
  [/^Rendering MIDI/, 0.96, 'Rendering MIDI'],
  [/^Rendering MP3/, 0.98, 'Rendering the band MP3'],
];
// A MuseScore build has no reading phase: spread its steps over the whole bar.
const MSCZ_AT: Record<string, number> = {
  'Exporting from MuseScore': 0.05,
  'All parts read · converting to LilyPond': 0.15,
  'Planning parts': 0.2,
  'Engraving PDFs': 0.25,
  'Rendering MIDI': 0.85,
  'Rendering the band MP3': 0.9,
};

export function buildProgress(lines: { msg: string }[], opts: { pdf: boolean }): BuildProgress {
  let fraction = 0;
  let stage = 'Starting';
  let part: BuildProgress['part'] = null;
  let partName = '';
  for (const { msg } of lines) {
    // "Part 5 of 9 — Trumpet: reading the notes from its PDF" (src/omr/pipeline.js)
    const reading = /^Part (\d+) of (\d+) — (.+?): (.+)$/.exec(msg);
    // "Trumpet: AI checking page 1 of 2 of its PDF" (src/omr/correct.js)
    const page = /: AI checking page (\d+) of (\d+) of its PDF$/.exec(msg);
    let at = fraction;
    if (reading) {
      part = { index: Number(reading[1]), total: Number(reading[2]) };
      at = (READ_SHARE * (part.index - 1)) / part.total;
      partName = reading[3];
      stage = `Part ${part.index} of ${part.total} — ${partName} · ${/^skipped/.test(reading[4]) ? 'skipped' : /^PDF unchanged/.test(reading[4]) ? 'unchanged, notes reused' : 'reading its notes'}`;
    } else if (page && part) {
      // With AI, OMR is ~30% of a part's time and the page calls the rest.
      const within = 0.3 + (0.7 * (Number(page[1]) - 1)) / Number(page[2]);
      at = (READ_SHARE * (part.index - 1 + within)) / part.total;
      stage = `Part ${part.index} of ${part.total} — ${partName} · AI checking page ${page[1]} of ${page[2]}`;
    } else {
      const step = AFTER_READ.find(([re]) => re.test(msg));
      if (step) {
        stage = step[2];
        at = opts.pdf ? step[1] : (MSCZ_AT[step[2]] ?? step[1]);
      }
    }
    fraction = Math.max(fraction, Math.min(at, 0.99));
  }
  return { fraction, stage, part };
}

/** "4:05" / "1:02:09" for an elapsed time in ms. */
export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
