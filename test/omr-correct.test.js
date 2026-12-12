import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PDFDocument, StandardFonts } from 'pdf-lib';

import { measureToCompact, compactToMeasure, parseCompact, barLength, normalizeDivisions, ticksOf, resolvePrinted, toPrinted, tiedOver, DIVISIONS } from '../src/omr/compact.js';
import { correctPart, validatePage, pageFirstBars, pagesByFirstBars, pagesOf, usageCost, AI_MODEL, AI_RECIPE, SYSTEM_PROMPT, RESPONSE_FORMAT } from '../src/omr/correct.js';
import { hashOf } from '../src/lilypond/build-cache.js';

const roundTrip = (text, fullBar = 192) => measureToCompact(compactToMeasure('', text, { number: 1, fullBar, tiedFrom: new Set() }));

test('compact notation round-trips through MusicXML', () => {
  for (const text of [
    'T3/4 K-2 C5q Bb4e. Ab4s F4q',
    '|: [1 C5+E5+G5h rq re F#5e 1] :|',
    '3(C5e D5e E5e) 3(F5e G5e A5e) R5h'.replace('R5h', 'B5h'),
    'gD5s C5w',
    'F5qx F5qx rh',
    'C5h~ C5h',
    'R',
  ]) {
    assert.equal(roundTrip(text), text);
  }
});

test('ticks and bar lengths follow durations, dots and tuplets', () => {
  const Q = DIVISIONS;
  assert.equal(ticksOf('q'), Q);
  assert.equal(ticksOf('e', 1), (Q * 3) / 4);
  assert.equal(ticksOf('e', 0, { actual: 3, normal: 2 }), Q / 3);
  // Every supported tuplet, down to 32nds, is a whole number of ticks:
  // musicxml2ly crashes on a fractional <duration>.
  for (const actual of [2, 3, 5, 6, 7]) {
    const normal = { 2: 3, 3: 2, 5: 4, 6: 4, 7: 4 }[actual];
    for (const code of ['w', 'h', 'q', 'e', 's', 't']) assert.ok(Number.isInteger(ticksOf(code, 0, { actual, normal })), `${actual}-tuplet ${code}`);
  }
  assert.equal(barLength(parseCompact('3(C5e D5e E5e) rq rh'), 4 * Q), 4 * Q);
  assert.equal(barLength(parseCompact('5(C5s D5s E5s F5s G5s) rq rh'), 4 * Q), 4 * Q);
  assert.equal(barLength(parseCompact('gD5s C5w'), 4 * Q), 4 * Q, 'grace notes take no time');
  assert.equal(barLength(parseCompact('R'), 144), 144);
  assert.throws(() => parseCompact('C5z'), /Unreadable token/);
});

test('ties carry from one rebuilt bar into the next', () => {
  const tied = new Set();
  const a = compactToMeasure('', 'C5h~ C5h~', { number: 1, fullBar: 192, tiedFrom: tied });
  const b = compactToMeasure('', 'C5w', { number: 2, fullBar: 192, tiedFrom: tied });
  assert.equal((a.match(/<tie type="start"\/>/g) ?? []).length, 2);
  assert.match(b, /<tie type="stop"\/>/);
});

test('rebuilt bars keep attributes and directions, apply time changes', () => {
  const original = '<measure number="9"><attributes><divisions>48</divisions><key><fifths>3</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes><direction><sound tempo="90"/></direction><note><rest measure="yes"/><duration>192</duration></note></measure>';
  const m = compactToMeasure(original, 'T1/4 R', { number: 1, fullBar: 48, tiedFrom: new Set() });
  assert.match(m, /<beats>1<\/beats><beat-type>4<\/beat-type>/);
  assert.match(m, /<clef>/);
  assert.match(m, /<sound tempo="90"\/>/);
  assert.match(m, /<duration>48<\/duration>/);
});

test('rebuilt bars keep the sung words on the same notes', () => {
  const n = (step, text) => `<note><pitch><step>${step}</step><octave>5</octave></pitch><duration>96</duration><voice>1</voice><type>half</type><lyric number="1"><syllabic>single</syllabic><text>${text}</text></lyric></note>`;
  const original = `<measure number="5"><attributes><divisions>48</divisions></attributes>${n('C', 'hell')}${n('D', 'pay')}</measure>`;
  // The AI corrected the second note's pitch; the words stay on notes 1 and 2.
  const m = compactToMeasure(original, 'C5h E5h', { number: 5, fullBar: 192, tiedFrom: new Set() });
  assert.deepEqual([...m.matchAll(/<step>(\w)<\/step>[\s\S]*?<text>(\w+)<\/text>/g)].map((x) => x[1] + x[2]), ['Chell', 'Epay']);
});

test('normalizeDivisions rescales durations to DIVISIONS per quarter', () => {
  const [m1, m2] = normalizeDivisions([
    '<measure><attributes><divisions>8</divisions></attributes><note><duration>8</duration></note></measure>',
    '<measure><note><duration>4</duration></note></measure>',
  ]);
  assert.match(m1, new RegExp(`<divisions>${DIVISIONS}</divisions>.*<duration>${DIVISIONS}</duration>`));
  assert.match(m2, new RegExp(`<duration>${DIVISIONS / 2}</duration>`));
});

test('validatePage flags bars that do not add up, allowing pickups', () => {
  const ok = validatePage(['C5q', 'C5w'], { time: [4, 4], isFirstPage: true });
  assert.deepEqual(ok.problems, [], 'a short first bar is a pickup');
  const bad = validatePage(['C5w', 'C5h', 'C5w'], { time: [4, 4], isFirstPage: false });
  assert.match(bad.problems[0], /^bar 2 adds up to 2 beats, not 4/);
  const meter = validatePage(['T3/4 C5h.', 'C5h.'], { time: [4, 4], isFirstPage: false });
  assert.deepEqual(meter.problems, []);
  assert.deepEqual(meter.timeAfter, [3, 4]);
});

test('pagesByFirstBars splits a reading with no page turns by the printed bar numbers', () => {
  assert.deepEqual(pagesByFirstBars(6, [1, 4]), [[0, 1, 2], [3, 4, 5]]);
  assert.equal(pagesByFirstBars(6, [1, null]), null, 'a page without its first bar');
  assert.equal(pagesByFirstBars(6, [1, 9]), null, 'past the end of the reading');
});

test('validatePage fails a bar whose grace note leads to no note', () => {
  const ok = validatePage(['gB3e C4q rq gB4e C5q rq', 'gB4s gC5s D5w'], { time: [4, 4], isFirstPage: false });
  assert.deepEqual(ok.problems, []);
  const moved = validatePage(['gB3e C4q rq C5q gB4e rq', 'C5w gD5s'], { time: [4, 4], isFirstPage: false });
  assert.deepEqual(moved.problems, ['bar 1: a grace note leads to no note', 'bar 2: a grace note leads to no note']);
});

test('pageFirstBars skips printed page numbers', () => {
  const pages = [
    { width: 600, height: 800, items: [{ text: '5', x: 40, y: 300 }] },
    { width: 600, height: 800, items: [{ text: '2', x: 40, y: 30 }, { text: '9', x: 40, y: 80 }] },
  ];
  assert.deepEqual(pageFirstBars(pages), [1, 9]);
});

test('usageCost prices Opus 5.5 tokens', () => {
  assert.equal(usageCost({ input_tokens: 1e6 }), 4);
  assert.equal(usageCost({ output_tokens: 1e6 }), 20);
  assert.equal(usageCost({ cache_read_input_tokens: 1e6 }), 0.2);
});

async function twoPagePdf(dir) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([612, 792]).drawText('Part', { x: 200, y: 740, size: 14, font });
  doc.addPage([612, 792]).drawText('3', { x: 40, y: 700, size: 10, font });
  const path = join(dir, 'part.pdf');
  writeFileSync(path, await doc.save());
  return path;
}

const bar = (n, body, extra = '') => `<measure number="${n}">${extra}${body}</measure>`;
const note = (step, dur, type) => `<note><pitch><step>${step}</step><octave>5</octave></pitch><duration>${dur}</duration><voice>1</voice><type>${type}</type></note>`;

test('correctPart applies valid page answers and keeps OMR where an answer fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mbbb-omr-correct-'));
  const pdfPath = await twoPagePdf(dir);
  const xml = `<score-partwise><part id="P1">
${bar(1, note('C', 4, 'whole'), '<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>')}
${bar(2, note('D', 2, 'half'))}
${bar(3, note('E', 4, 'whole'), '<print new-page="yes"/>')}
${bar(4, note('F', 4, 'whole'))}
</part></score-partwise>`;
  const requests = [];
  const client = {
    beta: {
      messages: {
        stream(params) {
          requests.push(params);
          const text = params.messages[0].content.find((c) => c.type === 'text').text;
          // Page 1: fix bar 2 (OMR lost half its length). Page 2: a bad answer.
          const bars = /Page 1 of/.test(text) ? ['C5w', 'D5h D5h'] : ['E5w', 'F5h'];
          return {
            async finalMessage() {
              return { stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 100 }, content: [{ type: 'text', text: JSON.stringify({ bars, notes: 'fixed bar 2' }) }] };
            },
          };
        },
      },
    },
  };
  const live = [];
  const r = await correctPart({ xml, pdfPath, partName: 'Trumpet 1', client, onUsage: (d) => live.push(d) });
  const measures = [...r.xml.matchAll(/<measure\b[\s\S]*?<\/measure>/g)].map((m) => m[0]);
  assert.deepEqual(measures.map(measureToCompact), ['T4/4 C5w', 'D5h D5h', 'E5w', 'F5w']);
  assert.ok(r.notes.some((n) => /page 1: fixed bar 2/.test(n)));
  assert.deepEqual(r.changes, [{ page: 1, bar: 2, omr: 'D5h', ai: 'D5h D5h' }], 'only the bar the AI changed, unchanged bars and kept OMR bars left out');
  assert.ok(r.notes.includes('AI: changed 1 of 4 bars.'));
  assert.ok(r.notes.some((n) => /page 2: applied 1 of 2 bars/.test(n)), 'the bad bar kept its OMR reading');
  assert.equal(r.usage.calls, 2);
  assert.equal(live.length, 2, 'live usage after every call');
  assert.ok(Math.abs(live.reduce((t, d) => t + d.cost, 0) - r.usage.cost) < 1e-9);
  assert.ok(Math.abs(r.usage.cost - 2 * (1000 * 4 + 100 * 20) / 1e6) < 1e-9);

  const p = requests[0];
  assert.equal(p.model, AI_MODEL);
  assert.deepEqual(p.output_config, { effort: 'high', format: RESPONSE_FORMAT });
  assert.equal(p.fallbacks, 'default');
  assert.equal(p.system[0].text, SYSTEM_PROMPT);
  assert.deepEqual(p.system[0].cache_control, { type: 'ephemeral' });
  assert.equal(p.messages[0].content[0].type, 'image');
  assert.match(p.messages[0].content[1].text, /This page holds bars 1–2 \(2 bars\)/);
  assert.equal(pagesOf(measures).length, 2);
});

test('correctPart keeps the OMR reading on a refusal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mbbb-omr-correct-'));
  const pdfPath = await twoPagePdf(dir);
  const xml = `<part id="P1">${bar(1, note('C', 4, 'whole'), '<attributes><divisions>1</divisions></attributes>')}${bar(2, note('D', 4, 'whole'), '<print new-page="yes"/>')}</part>`;
  const client = { beta: { messages: { stream: () => ({ finalMessage: async () => ({ stop_reason: 'refusal', usage: {}, content: [] }) }) } } };
  const r = await correctPart({ xml, pdfPath, partName: 'Horn', client });
  assert.ok(r.notes.some((n) => /no usable answer \(refusal\)/.test(n)));
  assert.deepEqual([...r.xml.matchAll(/<measure\b[\s\S]*?<\/measure>/g)].map((m) => measureToCompact(m[0])), ['C5w', 'D5w']);
});

test('a stopped AI pass keeps finished pages, and the next run pays only for the rest', async () => {
  const { withAbort, BuildStopped } = await import('../src/lilypond/abort.js');
  const dir = mkdtempSync(join(tmpdir(), 'mbbb-omr-correct-'));
  const pdfPath = await twoPagePdf(dir);
  const xml = `<part id="P1">${bar(1, note('C', 4, 'whole'), '<attributes><divisions>1</divisions></attributes>')}${bar(2, note('D', 4, 'whole'), '<print new-page="yes"/>')}</part>`;
  const kept = new Map();
  const pageCache = { get: async (k) => kept.get(k) ?? null, put: async (k, v) => kept.set(k, v) };
  const answer = (bars) => ({ stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 1 }, content: [{ type: 'text', text: JSON.stringify({ bars, notes: '' }) }] });

  // First run: page 1 answers, then Stop is pressed while page 2 is asked.
  const ctrl = new AbortController();
  let calls = 0;
  const stopping = {
    beta: {
      messages: {
        stream(params, opts) {
          calls++;
          const page1 = /Page 1 of/.test(params.messages[0].content[1].text);
          if (!page1) ctrl.abort();
          return { finalMessage: async () => (opts?.signal?.aborted ? Promise.reject(new Error('aborted')) : answer(['E5w'])) };
        },
      },
    },
  };
  await assert.rejects(withAbort(ctrl.signal, () => correctPart({ xml, pdfPath, partName: 'Horn', client: stopping, pageCache })), BuildStopped);
  assert.equal(calls, 2);
  assert.equal(kept.size, 1, 'page 1’s answer was kept');

  // Second run: page 1 comes from the cache, only page 2 is asked.
  const asked = [];
  const client = { beta: { messages: { stream: (params) => (asked.push(params), { finalMessage: async () => answer(['F5w']) }) } } };
  const live = [];
  const r = await correctPart({ xml, pdfPath, partName: 'Horn', client, pageCache, onUsage: (d) => live.push(d) });
  assert.equal(asked.length, 1);
  assert.match(asked[0].messages[0].content[1].text, /Page 2 of/);
  assert.equal(r.reusedPages, 1);
  assert.equal(r.usage.calls, 1, 'a reused page is not counted as spend');
  assert.equal(live.length, 1);
  assert.deepEqual([...r.xml.matchAll(/<measure\b[\s\S]*?<\/measure>/g)].map((m) => measureToCompact(m[0])), ['E5w', 'F5w']);
  assert.ok(r.notes.some((n) => /1 page reused from an earlier build/.test(n)));

  // The cache key covers how the model was asked: AI_RECIPE is exactly the
  // request's model, effort, token limit, system prompt and answer format.
  const p = asked[0];
  assert.equal(hashOf(p.model, p.output_config.effort, String(p.max_tokens), p.system[0].text, JSON.stringify(p.output_config.format)), AI_RECIPE);
});

test('printed accidentals: a flat carries to the barline and over a tie', () => {
  // The trombone bar the AI got wrong: F-flat, then an F tied to an F with no sign.
  const r = resolvePrinted(['K-4 Gb3h Fb3s rs rs F3s~ F3q']);
  assert.deepEqual(r.bars, ['K-4 Gb3h Fb3s rs rs Fb3s~ Fb3q']);
  // A tie over the barline keeps the flat into the next bar, then the key returns.
  const t = resolvePrinted(['Fb3h. F3q~', 'F3h F3h'], { fifths: 0 });
  assert.deepEqual(t.bars, ['Fb3h. Fb3q~', 'Fb3h F3h']);
});

test('printed accidentals: key signature, naturals, chords, octaves and grace notes', () => {
  const r = resolvePrinted(['B4q E5q Bn4q B4q', 'B4q B5q C5+E5q gF5s F#5q F5q'], { fifths: -2 });
  assert.deepEqual(r.bars, ['Bb4q Eb5q B4q B4q', 'Bb4q Bb5q C5+Eb5q gF5s F#5q F#5q']);
  assert.equal(r.fifths, -2);
  // A key change on a bar applies from there on.
  assert.deepEqual(resolvePrinted(['K2 F4q C5q G4h']).bars, ['K2 F#4q C#5q G4h']);
  // Tuplets keep their accidentals in force too.
  assert.deepEqual(resolvePrinted(['3(Eb4e E4e E4e) rh.']).bars, ['3(Eb4e Eb4e Eb4e) rh.']);
});

test('toPrinted is the inverse of resolvePrinted', () => {
  const actual = ['K-4 Gb3h Fb3s rs rs Fb3s~ Fb3q', 'Fb3h F3h', 'Bb3q B3q Bb3q Db4+Ab4q', 'K0 F#4q F#4q F4h'];
  const printed = toPrinted(actual);
  assert.deepEqual(printed.bars, ['K-4 Gb3h Fb3s rs rs F3s~ F3q', 'Fb3h Fn3h', 'B3q Bn3q Bb3q D4+A4q', 'K0 F#4q F4q Fn4h']);
  assert.deepEqual(resolvePrinted(printed.bars).bars, actual);
  assert.deepEqual([...tiedOver('C5h E5h~')], [['E5', 0]]);
  assert.deepEqual([...tiedOver('C5h E5h')], []);
});

test('correctPart reads printed accidentals from the model and resolves them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mbbb-omr-correct-'));
  const pdfPath = await twoPagePdf(dir);
  const fnote = (alter, dur, type, tie = '') =>
    `<note><pitch><step>F</step>${alter ? `<alter>${alter}</alter>` : ''}<octave>3</octave></pitch><duration>${dur}</duration>${tie}<voice>1</voice><type>${type}</type></note>`;
  const xml = `<score-partwise><part id="P1">
${bar(1, fnote(-1, 4, 'whole'), '<attributes><divisions>1</divisions><key><fifths>-4</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time></attributes>')}
${bar(2, fnote(0, 4, 'whole'))}
${bar(3, fnote(0, 4, 'whole'), '<print new-page="yes"/>')}
${bar(4, fnote(0, 4, 'whole'))}
</part></score-partwise>`;
  const sent = [];
  const client = {
    beta: {
      messages: {
        stream(params) {
          const text = params.messages[0].content.find((c) => c.type === 'text').text;
          sent.push(text);
          const bars = /Page 1 of/.test(text) ? ['K-4 Fb3h F3h~', 'F3h Fb3h~'] : ['F3h F3h', 'F3w'];
          return {
            async finalMessage() {
              return { stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: 'text', text: JSON.stringify({ bars, notes: '' }) }] };
            },
          };
        },
      },
    },
  };
  const r = await correctPart({ xml, pdfPath, partName: 'Trombone', client });
  const measures = [...r.xml.matchAll(/<measure\b[\s\S]*?<\/measure>/g)].map((m) => m[0]);
  // The model is shown the OMR reading as printed (F isn't flat in this key).
  assert.match(sent[0], /1\. T4\/4 K-4 Fb3w\n2\. F3w/);
  // Its answer is resolved: the flat carries in the bar, over ties, and across the page turn.
  assert.deepEqual(measures.map((m) => measureToCompact(m).replace(/^T4\/4 K-4 /, '')), ['Fb3h Fb3h~', 'Fb3h Fb3h~', 'Fb3h F3h', 'F3w']);
  // Changes are reported as printed, the model's own text beside the OMR reading.
  assert.deepEqual(r.changes[0], { page: 1, bar: 1, omr: 'T4/4 K-4 Fb3w', ai: 'K-4 Fb3h F3h~' });
  assert.equal(r.changes.length, 3, 'bar 4 (F3w) matches what OMR read');
});

test('correctPart keeps OMR where the model moves a grace note past its note, and keeps unchanged bars as read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mbbb-omr-correct-'));
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const pdfPath = join(dir, 'part.pdf');
  writeFileSync(pdfPath, await doc.save());
  const n = (step, oct, dur, type, more = '') => `<note>${dur ? '' : '<grace slash="yes"/>'}<pitch><step>${step}</step><octave>${oct}</octave></pitch>${dur ? `<duration>${dur}</duration>` : ''}<voice>1</voice><type>${type}</type>${more}</note>`;
  const rest = '<note><rest/><duration>2</duration><voice>1</voice><type>quarter</type></note>';
  const slur = (t) => `<notations><slur type="${t}" number="1"/></notations>`;
  // Chicken Dance, bar 1: B♮ grace → C, rest, B♮ grace → high C, rest (in F).
  const graces = n('B', 3, 0, 'eighth', `<accidental>natural</accidental>${slur('start')}`) + n('C', 4, 2, 'quarter', slur('stop')) + rest + n('B', 4, 0, 'eighth', `<accidental>natural</accidental>${slur('start')}`) + n('C', 5, 2, 'quarter', slur('stop')) + rest;
  const xml = `<score-partwise><part id="P1">
${bar(1, graces, '<attributes><divisions>2</divisions><key><fifths>-1</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time></attributes>')}
${bar(2, n('C', 5, 2, 'quarter', slur('start')) + n('D', 5, 2, 'quarter', slur('stop')) + n('A', 4, 4, 'half'))}
${bar(3, n('F', 4, 8, 'whole'))}
</part></score-partwise>`;
  const client = {
    beta: {
      messages: {
        stream() {
          return {
            async finalMessage() {
              // Bar 1 with the second grace note moved after its C; bar 2 as read; bar 3 fixed.
              const bars = ['T4/4 K-1 gBn3e C4q rq C5q gBn4e rq', 'C5q D5q A4h', 'F4h F4h'];
              return { stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: 'text', text: JSON.stringify({ bars, notes: '' }) }] };
            },
          };
        },
      },
    },
  };
  const r = await correctPart({ xml, pdfPath, partName: 'Trumpet 1', client });
  const measures = [...r.xml.matchAll(/<measure\b[\s\S]*?<\/measure>/g)].map((m) => m[0]);
  assert.deepEqual(measures.map((m) => measureToCompact(normalizeDivisions([m])[0])), ['T4/4 K-1 gB3e C4q rq gB4e C5q rq', 'C5q D5q A4h', 'F4h F4h']);
  assert.match(measures[0], /<grace slash="yes"\/>/, 'the grace notes keep their slash');
  assert.equal((measures[0].match(/<slur /g) ?? []).length, 4, 'and their slurs');
  assert.equal((measures[1].match(/<slur /g) ?? []).length, 2, 'a bar the model left alone keeps its slur');
  assert.ok(r.notes.some((x) => /applied 2 of 3 bars/.test(x) && /grace note leads to no note/.test(x)));
  assert.deepEqual(r.changes.map((c) => c.bar), [3]);
});
