// Row text for the Processing history page (/admin/history): one plain-language
// line per run, whatever produced it. Pure, so it is unit-tested.

export interface FileLike {
  kind: string;
  name: string;
}

/** "24 PDFs · 1 MP3 · 2 other files" for the files a build made. */
export function filesSummary(files: FileLike[]): string {
  let pdf = 0;
  let mp3 = 0;
  let other = 0;
  for (const f of files) {
    if (/\.pdf$/i.test(f.name)) pdf += 1;
    else if (/\.mp3$/i.test(f.name)) mp3 += 1;
    else other += 1;
  }
  const bits = [
    pdf ? `${pdf} PDF${pdf === 1 ? '' : 's'}` : '',
    mp3 ? `${mp3} MP3${mp3 === 1 ? '' : 's'}` : '',
    other ? `${other} other file${other === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  return bits.length ? bits.join(' · ') : 'no files';
}

/** What a LilyPond build did, in words. */
export function buildWhat(kind: string, ai: boolean, review?: { reader?: string; skipped?: unknown; failed?: unknown }[]): string {
  if (kind === 'mscz') return 'Engraved with LilyPond from the MuseScore master';
  // Name the readers whose notes it holds (builds before copyist read with Audiveris).
  const used = new Set((review ?? []).filter((o) => !o.skipped && !o.failed).map((o) => o.reader ?? 'audiveris'));
  const names = [used.has('copyist') && 'copyist', used.has('audiveris') && 'Audiveris', ai && 'AI'].filter(Boolean);
  return `Draft engraved with LilyPond, read from the band's PDFs${names.length ? ` (${names.join(' + ')})` : ''}`;
}

/** "3 new, 2 updated, 1 removed" from a Drive sync's change counts. */
export function syncChanges(counts: Record<string, number | undefined>): string {
  const order: [string, string][] = [
    ['added', 'new'],
    ['updated', 'updated'],
    ['restored', 'restored'],
    ['removed', 'removed'],
  ];
  const bits = order.filter(([k]) => counts[k]).map(([k, label]) => `${counts[k]} ${label}`);
  return bits.length ? bits.join(', ') : 'no changes';
}
