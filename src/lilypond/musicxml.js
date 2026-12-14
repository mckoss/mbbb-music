// Facts the LilyPond conversion needs from the MusicXML that MuseScore exports,
// read with targeted regexes (MusicXML here is machine-written and regular; a
// full XML parser would be a dependency for a handful of fields).
//
// Per part (in score order):
//   - name                     <part-name> (falls back to the part id)
//   - unpitched                true when the part has <unpitched> notes (drums)
//   - drumMap                  staff position ("b4") → General MIDI note, from
//                              each note's <instrument id> and the part's
//                              <midi-instrument><midi-unpitched> table
//   - staffLines               <staff-lines> when the part sets it (1 = one-line)

/** @param {string} s */
function decodeXml(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

/**
 * @typedef {Object} PartInfo
 * @property {string} id
 * @property {string} name
 * @property {boolean} unpitched
 * @property {Record<string, number>} drumMap   e.g. { 'c5': 38, 'f4': 36 }
 * @property {number|null} staffLines
 * @property {Array<{ staff: number, extract: boolean }>} [extraStaves]  Its staves after the first.
 */

/**
 * A part's staves after the first. MuseScore scores for a pair of players
 * ("Trumpets 1 & 2") often carry the pair on staff 1 and each player's own
 * line again on hidden staves 2 and 3, for making parts. Such a staff is an
 * `extract`: nearly all its notes sound on staff 1 too, so it belongs in a
 * part of its own but not in the score or the audio. Any other extra staff
 * (a keyboard's left hand, a divisi line) is music of its own.
 *
 * @param {string} body  One <part>'s content.
 * @returns {Array<{ staff: number, extract: boolean }>}
 */
function extraStaves(body) {
  const count = Number(body.match(/<staves>\s*(\d+)\s*<\/staves>/)?.[1] ?? 1);
  if (count < 2) return [];
  const notes = new Map();
  let bar = 0;
  for (const m of body.matchAll(/<measure\b[\s\S]*?<\/measure>/g)) {
    bar++;
    let at = 0;
    let chordAt = 0;
    for (const e of m[0].matchAll(/<(note|backup|forward)\b[^>]*>((?:(?!<\/\1>)[\s\S])*)<\/\1>/g)) {
      const d = Number(e[2].match(/<duration>\s*(\d+)/)?.[1] ?? 0);
      if (e[1] === 'backup') at -= d;
      else if (e[1] === 'forward') at += d;
      else {
        const chord = /<chord\s*\/>/.test(e[2]);
        const onset = chord ? chordAt : at;
        const p = e[2].match(/<pitch>\s*<step>([A-G])<\/step>\s*(?:<alter>(-?[\d.]+)<\/alter>\s*)?<octave>(\d+)/);
        if (p) {
          const staff = Number(e[2].match(/<staff>\s*(\d+)/)?.[1] ?? 1);
          const set = notes.get(staff) ?? new Set();
          set.add(`${bar}:${onset}:${p[1]}${p[2] ?? ''}${p[3]}`);
          notes.set(staff, set);
        }
        if (!chord && !/<grace\b/.test(e[2])) {
          chordAt = at;
          at += d;
        }
      }
    }
  }
  const main = notes.get(1) ?? new Set();
  const out = [];
  for (let staff = 2; staff <= count; staff++) {
    const own = [...(notes.get(staff) ?? [])];
    const shared = own.filter((k) => main.has(k)).length;
    out.push({ staff, extract: own.length > 0 && shared / own.length >= 0.8 });
  }
  return out;
}

/**
 * @param {string} xml  A MusicXML score-partwise document.
 * @returns {PartInfo[]}
 */
export function readParts(xml) {
  const scoreParts = new Map();
  for (const m of xml.matchAll(/<score-part\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/score-part>/g)) {
    const [, id, body] = m;
    // MuseScore escapes "&" twice in part names ("Flutes 1 &amp;amp; 2").
    const name = decodeXml(decodeXml((body.match(/<part-name[^>]*>([\s\S]*?)<\/part-name>/)?.[1] ?? '').trim()));
    // midi-unpitched is 1-based (MIDI note + 1), per the MusicXML spec.
    const midiOf = new Map();
    for (const mi of body.matchAll(/<midi-instrument\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/midi-instrument>/g)) {
      const n = mi[2].match(/<midi-unpitched>\s*(\d+)\s*<\/midi-unpitched>/);
      if (n) midiOf.set(mi[1], Number(n[1]) - 1);
    }
    scoreParts.set(id, { name, midiOf });
  }

  const parts = [];
  for (const m of xml.matchAll(/<part\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/part>/g)) {
    const [, id, body] = m;
    const sp = scoreParts.get(id) ?? { name: '', midiOf: new Map() };
    const staffLines = body.match(/<staff-lines>\s*(\d+)\s*<\/staff-lines>/);
    // Tally which instrument sits at each staff position; the most common wins.
    const votes = new Map();
    let unpitched = false;
    for (const n of body.matchAll(/<note\b[\s\S]*?<\/note>/g)) {
      const u = n[0].match(/<unpitched>\s*<display-step>([A-G])<\/display-step>\s*<display-octave>(\d)<\/display-octave>/);
      if (!u) continue;
      unpitched = true;
      const pos = `${u[1].toLowerCase()}${u[2]}`;
      const inst = n[0].match(/<instrument\s+id="([^"]+)"/)?.[1];
      const midi = inst != null ? sp.midiOf.get(inst) : undefined;
      if (midi == null) continue;
      const v = votes.get(pos) ?? new Map();
      v.set(midi, (v.get(midi) ?? 0) + 1);
      votes.set(pos, v);
    }
    /** @type {Record<string, number>} */
    const drumMap = {};
    for (const [pos, v] of votes) {
      drumMap[pos] = [...v.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }
    parts.push({ id, name: sp.name || id, unpitched, drumMap, staffLines: staffLines ? Number(staffLines[1]) : null, extraStaves: extraStaves(body) });
  }
  return parts;
}

/**
 * The work title MusicXML carries, or null when absent / MuseScore's placeholder.
 *
 * @param {string} xml
 * @returns {string|null}
 */
export function readTitle(xml) {
  const t =
    xml.match(/<work-title>([\s\S]*?)<\/work-title>/)?.[1] ??
    xml.match(/<movement-title>([\s\S]*?)<\/movement-title>/)?.[1] ??
    null;
  const title = t ? decodeXml(t).trim() : '';
  return title && !/^untitled score$/i.test(title) ? title : null;
}

/**
 * The swing feel the score asks for (first <swing> direction that isn't
 * <straight/>), e.g. { first: 5, second: 3, unit: 8 } for swung eighths, or
 * null for straight playback. musicxml2ly ignores swing, so the MIDI score
 * applies it itself.
 *
 * @param {string} xml
 * @returns {{ first: number, second: number, unit: number }|null}
 */
export function readSwing(xml) {
  for (const m of xml.matchAll(/<swing>([\s\S]*?)<\/swing>/g)) {
    if (/<straight\s*\/>/.test(m[1])) continue;
    const first = Number(m[1].match(/<first>\s*(\d+)/)?.[1]);
    const second = Number(m[1].match(/<second>\s*(\d+)/)?.[1]);
    const type = m[1].match(/<swing-type>\s*([a-z0-9]+)/)?.[1] ?? 'eighth';
    const unit = { eighth: 8, '16th': 16 }[type];
    if (first > 0 && second > 0 && unit) return { first, second, unit };
  }
  return null;
}

/**
 * Notehead colour that tags cue notes for the cue fixup. musicxml2ly ignores
 * MusicXML's <cue/> (cue notes come out full size and audible) but keeps a
 * notehead colour as `\once \override NoteHead.color = #(rgb-color …)` right
 * before the note, so the colour carries the "this is a cue" fact through to
 * the LilyPond text, where fixups.cueNotes rewrites it. 0x0C/256 = 0.046875.
 */
export const CUE_COLOR = '#0C0C0C';

// MusicXML's <note> child order after <type>/<dot>: …, stem, notehead, …, staff,
// beam, notations, lyric, play. A new <notehead> goes after <stem> when there is
// one, else before the first element that must follow it.
const AFTER_NOTEHEAD = /<(?:notehead-text|staff|beam|notations|lyric|play|listen)\b/;

/** Marker a system text carries through musicxml2ly, read back by fixups.systemText. */
export const SYSTEM_TEXT_TAG = 'MBBBSYS';

/** Tempo instructions, printed italic as MuseScore's tempo text is (the export loses the style). */
const TEMPO_WORDS = /^(?:accel|rit|rall|riten|string|allarg|a tempo|tempo (?:primo|i\b)|meno mosso|pi[uù] mosso|poco|molto|rubato|l'istesso)/i;

/**
 * Turn the score's system text ("accel.", "rit.", "a tempo", "Swing") into
 * marks every part receives. MuseScore writes a system text on the top staff
 * only, as a direction with `system="only-top"`, and musicxml2ly makes it a
 * text script on that staff's next note, so no other part printed it. Written
 * as a rehearsal mark tagged SYSTEM_TEXT_TAG, it converts to a standalone
 * `\mark`, and `systemText` (fixups.js) prints it as tempo text — italic for
 * a tempo instruction or italic words, plain otherwise — which system-marks.js
 * then copies into every part. The mark is moved to the start of its bar: a
 * mark inside a bar stops LilyPond compressing a multi-bar rest around it in
 * every other part (eight whole rests instead of one bar with an 8), and the
 * bar is where a player reads an "accel." anyway. The dashed line MuseScore
 * exports with it (musicxml2ly draws it as a trill) is dropped.
 *
 * @param {string} xml  A MusicXML score-partwise document.
 * @returns {string}
 */
export function systemWords(xml) {
  return xml.replace(/<measure\b[^>]*>[\s\S]*?<\/measure>/g, (measure) => {
    const marks = [];
    let out = measure.replace(/<direction\b[^>]*\bsystem="only-top"[^>]*>[\s\S]*?<\/direction>\s*/g, (dir) => {
      const kept = dir.replace(/<direction-type>\s*<dashes\b[^>]*(?:\/>|>[\s\S]*?<\/dashes>)\s*<\/direction-type>\s*/g, '');
      const types = [...kept.matchAll(/<direction-type>([\s\S]*?)<\/direction-type>/g)];
      if (!types.length) return '';
      if (!types.every((t) => /^\s*<words\b[^>]*>[\s\S]*?<\/words>\s*$/.test(t[1]))) return kept;
      const words = types.map((t) => /** @type {RegExpMatchArray} */ (t[1].match(/<words\b([^>]*)>([\s\S]*?)<\/words>/)));
      const text = words.map((w) => w[2].replace(/\s+/g, ' ').trim()).join(' ');
      if (!text) return '';
      const italic = words.some((w) => /font-style="italic"/.test(w[1])) || TEMPO_WORDS.test(text);
      const bold = words.some((w) => /font-weight="bold"/.test(w[1]));
      const style = italic ? 'i' : bold ? 'b' : 'p';
      marks.push(`<direction placement="above"><direction-type><rehearsal>${SYSTEM_TEXT_TAG}${style} ${text}</rehearsal></direction-type></direction>\n`);
      return '';
    });
    if (!marks.length) return out;
    // At the bar's start: after its opening tag and any <print>/<attributes>.
    const head = /** @type {RegExpMatchArray} */ (out.match(/^<measure\b[^>]*>\s*(?:<(?:print|attributes)\b[\s\S]*?<\/(?:print|attributes)>\s*|<(?:print|attributes)\b[^>]*\/>\s*)*/));
    return out.slice(0, head[0].length) + marks.join('') + out.slice(head[0].length);
  });
}

/**
 * Tag every cue note (`<cue/>`) with CUE_COLOR on its notehead. musicxml2ly
 * drops notehead colour on chord notes, so a cue chord is reduced to its first
 * note (the other `<chord/>` cue notes are removed); cues are a hint to the
 * player, and cue chords are rare.
 *
 * @param {string} xml  A MusicXML score-partwise document.
 * @returns {string}
 */
export function markCues(xml) {
  return xml.replace(/<note\b[\s\S]*?<\/note>\s*/g, (note) => {
    if (!/<cue\s*\/>/.test(note)) return note;
    if (/<chord\s*\/>/.test(note)) return '';
    if (/<notehead\b/.test(note)) {
      return note.replace(/<notehead\b([^>]*?)(\/?)>/, (_, attrs, selfClose) => {
        const rest = attrs.replace(/\s+color="[^"]*"/, '');
        return `<notehead color="${CUE_COLOR}"${rest}${selfClose}>`;
      });
    }
    const tag = `<notehead color="${CUE_COLOR}">normal</notehead>`;
    const stemEnd = note.match(/<stem\b[^>]*>[\s\S]*?<\/stem>|<stem\b[^>]*\/>/);
    if (stemEnd) {
      const at = stemEnd.index + stemEnd[0].length;
      return note.slice(0, at) + tag + note.slice(at);
    }
    const next = note.match(AFTER_NOTEHEAD);
    const at = next ? next.index : note.lastIndexOf('</note>');
    return note.slice(0, at) + tag + note.slice(at);
  });
}

const REST_TYPES = ['whole', 'half', 'quarter', 'eighth', '16th', '32nd', '64th', '128th'];

/**
 * Typed rests (with dots) adding up to `duration` divisions, longest first.
 * A remainder too short for a 128th is folded into the last rest's duration,
 * so the bar's timing stays exact.
 */
function restPieces(duration, divisions) {
  const values = [];
  REST_TYPES.forEach((type, k) => {
    const base = (divisions * 4) / 2 ** k;
    values.push({ type, dots: 1, len: base * 1.5 }, { type, dots: 0, len: base });
  });
  const usable = values.filter((v) => Number.isInteger(v.len) && v.len > 0).sort((a, b) => b.len - a.len);
  const pieces = [];
  let left = duration;
  for (const v of usable) {
    while (left >= v.len) {
      pieces.push({ ...v });
      left -= v.len;
    }
  }
  if (!pieces.length) return [{ type: '128th', dots: 0, len: duration }];
  pieces[pieces.length - 1].len += left;
  return pieces;
}

/**
 * Make every rest something musicxml2ly can write. It crashes on a rest with
 * no <type> whose length isn't one note value (an OMR rounding leftover, or a
 * padding bar), and on a fractional <duration>. A typeless whole-bar rest that
 * fills its bar is left alone (musicxml2ly writes it as R); any other typeless
 * rest becomes typed rests adding up to its length, so timing never changes;
 * fractional durations are rounded.
 *
 * @param {string} xml  score-partwise MusicXML
 * @returns {string}
 */
export function fixRests(xml) {
  let out = xml.replace(/<duration>\s*(\d+\.\d+)\s*<\/duration>/g, (_, n) => `<duration>${Math.round(Number(n))}</duration>`);
  out = out.replace(/(<part(?=[\s>])[^>]*>)([\s\S]*?)(<\/part>)/g, (_, open, body, close) => {
    let divisions = 1;
    let beats = 4;
    let beatType = 4;
    const fixed = body.replace(/<measure\b[\s\S]*?<\/measure>/g, (m) => {
      divisions = Number(m.match(/<divisions>\s*(\d+)/)?.[1] ?? divisions);
      beats = Number(m.match(/<beats>\s*(\d+)/)?.[1] ?? beats);
      beatType = Number(m.match(/<beat-type>\s*(\d+)/)?.[1] ?? beatType);
      const bar = Math.round((divisions * beats * 4) / beatType);
      return m.replace(/<note\b[^>]*>(?:(?!<\/note>)[\s\S])*<\/note>/g, (n) => {
        if (!/<rest\b/.test(n) || /<type\b/.test(n) || /<grace\b/.test(n) || /<chord\s*\/>/.test(n)) return n;
        const duration = Number(n.match(/<duration>\s*(\d+)\s*<\/duration>/)?.[1] ?? 0);
        if (!duration || (duration === bar && /<rest\b[^>]*measure="yes"/.test(n))) return n;
        const keep = ['voice', 'staff'].map((t) => n.match(new RegExp(`<${t}>[\\s\\S]*?</${t}>`))?.[0] ?? '').join('');
        return restPieces(duration, divisions)
          .map((p) => `<note><rest/><duration>${p.len}</duration>${keep}<type>${p.type}</type>${p.dots ? '<dot/>' : ''}</note>`)
          .join('');
      });
    });
    return open + fixed + close;
  });
  return out;
}
