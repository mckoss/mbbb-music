// Swing feel for PDF-only drafts. The band's PDFs say "Swing", "Med. Swing",
// "Shuffle" or "Straight 8ths" as a style marking, but OMR never turns that
// text into MusicXML's <swing> playback, so a draft's MP3 played straight.
// Read the marking from the PDF's text layer (or, for a scan with no text
// layer, from the words Audiveris read), and give the merged draft the
// standard notated meaning: swung eighths in a 2:1 triplet feel.

/** The <swing> a swing marking means: triplet-feel eighths. */
export const SWING_2_1 = { first: 2, second: 1, unit: 8 };

const TEMPO_WORDS = String.raw`(?:medium|med|slow|fast|up|uptempo|bright|easy|hard|heavy|light|moderate|mod|lazy|relaxed|jazz|tempo|bounce|groovy|cool|steady)`;
// "Swing", "Med. Swing", "Swing feel", "Shuffle", "Swing 8ths", "Swing (♩ = 120)".
const SWING_RE = new RegExp(
  String.raw`^(?:${TEMPO_WORDS}\.?[\s,-]+)*(?:swing|swung|shuffle)(?:[\s-]+(?:feel|style|time|tempo|groove|8ths|8th|eighths|eights|rhythm|it))?[\s.!,]*(?:[(\[][^)\]]*[)\]])?[\s.]*$`,
  'i',
);
// "Straight", "Straight 8ths", "Even 8ths", "No swing", "Rock".
const STRAIGHT_RE = /^(?:(?:medium|med|slow|fast|moderate|mod)\.?[\s,-]+)?(?:straight|even|no swing|non[\s-]?swing|rock|latin|bossa(?:\s*nova)?|samba|funk)(?:[\s-]+(?:feel|style|time|8ths|8th|eighths|eights|rock|groove))?[\s.!,]*(?:[(\[][^)\]]*[)\]])?[\s.]*$/i;

/**
 * What a single piece of text marks: 'swing', 'straight', or null when it is
 * not a style marking at all. The whole text must be the marking, so a song
 * title ("Swing Low, Sweet Chariot") or lyric line never counts.
 *
 * @param {string} text
 * @returns {'swing'|'straight'|null}
 */
export function styleMarking(text) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 40) return null;
  if (STRAIGHT_RE.test(t)) return 'straight';
  if (SWING_RE.test(t)) return 'swing';
  return null;
}

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * The first style marking in a PDF's text layer, in reading order (page, then
 * top to bottom, then left to right). Text that is part of the song title is
 * skipped, so a title with "Swing" in it doesn't swing the song.
 *
 * @param {import('./score.js').PageText[]} pages
 * @param {string} [title]
 * @returns {{ style: 'swing'|'straight', text: string }|null}
 */
export function markingFromPages(pages, title = '') {
  const t = norm(title);
  for (const page of pages) {
    const items = [...page.items].sort((a, b) => a.y - b.y || a.x - b.x);
    for (const it of items) {
      const style = styleMarking(it.text);
      if (!style) continue;
      if (t && t.includes(norm(it.text))) continue;
      return { style, text: it.text.trim() };
    }
  }
  return null;
}

/**
 * The first style marking among the <words> directions OMR read (Audiveris
 * reads printed text with Tesseract), for scans that have no text layer.
 *
 * @param {string} xml
 * @param {string} [title]
 * @returns {{ style: 'swing'|'straight', text: string }|null}
 */
export function markingFromXml(xml, title = '') {
  const t = norm(title);
  for (const m of String(xml).matchAll(/<words\b[^>]*>([^<]*)<\/words>/g)) {
    const text = m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
    const style = styleMarking(text);
    if (!style) continue;
    if (t && t.includes(norm(text))) continue;
    return { style, text: text.trim() };
  }
  return null;
}

/**
 * Give a merged draft the swing its parts were marked with: a silent
 * <sound><swing> at the start of the first part (no printed text, so the
 * engraving is unchanged). A score that already carries <swing> is left alone.
 *
 * @param {string} xml  Merged score-partwise.
 * @param {{ first: number, second: number, unit: number }} [swing]
 * @returns {string}
 */
export function addSwing(xml, swing = SWING_2_1) {
  if (/<swing>/.test(xml)) return xml;
  const type = swing.unit === 16 ? '16th' : 'eighth';
  const sound = `<sound><swing><first>${swing.first}</first><second>${swing.second}</second><swing-type>${type}</swing-type></swing></sound>`;
  return xml.replace(/(<part(?=[\s>])[^>]*>\s*<measure\b[^>]*>)([\s\S]*?)(<\/measure>)/, (_, open, body, close) =>
    /<\/attributes>/.test(body) ? `${open}${body.replace(/<\/attributes>/, `</attributes>${sound}`)}${close}` : `${open}${sound}${body}${close}`,
  );
}
