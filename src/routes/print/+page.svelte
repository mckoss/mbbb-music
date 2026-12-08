<script lang="ts">
  import { page } from '$app/state';
  import type { Catalog, Tune } from '$lib/types';
  import { instrumentSlug, printFormat, type PrintFormat } from '$lib/stores';
  import { activePdfs } from '$lib/resolve';
  import { instrumentDisplay } from '$lib/format';
  import { STATUS_DESC } from '$lib/song-status';
  import { defaultStatuses, filterTunes, hiddenStatusMatches } from '$lib/tune-filters';
  import { writeFetch } from '$lib/client-version';
  import TuneFilters from '$lib/components/TuneFilters.svelte';
  import { byTitle } from '$lib/tune-order';

  const catalog = $derived(page.data.catalog as Catalog);
  const tunes = $derived([...(catalog.tunes ?? [])].sort(byTitle));

  // The page's own pickers: they start from the header's choice and never change it.
  let pickInstrument = $state<string | null>(null);
  let pickFormat = $state<PrintFormat | null>(null);
  const instrument = $derived(pickInstrument ?? $instrumentSlug);
  const format = $derived(pickFormat ?? $printFormat);
  const instLabel = $derived.by(() => {
    const inst = catalog.instruments.find((i) => i.slug === instrument);
    return inst ? instrumentDisplay(inst.label, inst.key) : instrument;
  });
  const fmtLabel = $derived(format === 'lyre' ? 'Lyre' : 'Letter');

  let query = $state('');
  let show = $state(defaultStatuses());
  const filtered = $derived(filterTunes(tunes, query, show));
  const hiddenMatches = $derived(hiddenStatusMatches(tunes, query, show));

  // Songs with no part for the instrument can print their full score instead.
  let withScores = $state(false);

  /** What a song would print for this instrument and format. */
  function printable(t: Tune): { kind: 'part' | 'score' | 'none'; note: string } {
    const pdfs = activePdfs(t, instrument, format);
    const parts = pdfs.filter((p) => !p.isScore);
    if (parts.length) {
      const other = parts.some((p) => p.format !== format);
      return { kind: 'part', note: `${parts.length} part${parts.length === 1 ? '' : 's'}${other ? ` (no ${fmtLabel} copy — ${format === 'lyre' ? 'Letter' : 'Lyre'} used)` : ''}` };
    }
    if (pdfs.length) return { kind: 'score', note: `No ${instLabel} part — full score only` };
    return { kind: 'none', note: `No ${instLabel} part` };
  }
  const canPrint = (t: Tune) => {
    const k = printable(t).kind;
    return k === 'part' || (k === 'score' && withScores);
  };

  // Ticked songs, by slug. A song stays ticked when a filter hides it.
  let picked = $state(new Set<string>());
  const toggle = (slug: string) => {
    const next = new Set(picked);
    if (next.has(slug)) next.delete(slug);
    else next.add(slug);
    picked = next;
  };
  const selectShown = () => (picked = new Set([...picked, ...filtered.filter(canPrint).map((t) => t.slug)]));
  const clearAll = () => (picked = new Set());

  // What will actually be in the PDF: ticked songs that have music to print.
  const chosen = $derived(tunes.filter((t) => picked.has(t.slug) && canPrint(t)));
  const hiddenChosen = $derived(chosen.filter((t) => !filtered.includes(t)).length);
  // Plain letters only: a "♭" in the name makes some browsers save the file as "download".
  const fileName = $derived(
    `MBBB - ${instLabel} (${fmtLabel}) - ${chosen.length} song${chosen.length === 1 ? '' : 's'}.pdf`.replace(/♭/g, 'b').replace(/♯/g, '#').replace(/[^\x20-\x7e]/g, '')
  );

  let busy = $state(false);
  let problem = $state('');

  async function download() {
    if (busy || !chosen.length) return;
    busy = true;
    problem = '';
    try {
      const res = await writeFetch('/print/packet', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ instrument, format, scores: withScores, songs: chosen.map((t) => t.slug) }),
      });
      if (!res.ok) throw new Error(res.status === 404 ? 'None of the chosen songs has music to print.' : `The server answered ${res.status}.`);
      const blob = await res.blob();
      const file = new File([blob], fileName, { type: 'application/pdf' });
      // iPad and iPhone open a PDF inline, a dead end in the installed app: use the share sheet there.
      if (navigator.canShare?.({ files: [file] }) && /iP(hone|ad|od)/.test(navigator.userAgent + (navigator.maxTouchPoints > 1 ? ' iPad' : ''))) {
        await navigator.share({ files: [file], title: fileName });
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) problem = `Could not make the PDF. ${err instanceof Error ? err.message : ''}`;
    } finally {
      busy = false;
    }
  }
</script>

<svelte:head><title>Print music — MBBB</title></svelte:head>

<div class="print">
  <header>
    <h2>Print music</h2>
    <p class="lead">Tick the songs you want, then download them as one PDF for your instrument.</p>
  </header>

  <div class="pickers">
    <label>
      <span>Instrument</span>
      <select value={instrument} onchange={(e) => (pickInstrument = e.currentTarget.value)}>
        {#each catalog.instruments as i (i.slug)}
          <option value={i.slug}>{instrumentDisplay(i.label, i.key)}</option>
        {/each}
      </select>
    </label>
    <label>
      <span>Format</span>
      <select value={format} onchange={(e) => (pickFormat = e.currentTarget.value as PrintFormat)}>
        <option value="letter">Letter</option>
        <option value="lyre">Lyre</option>
      </select>
    </label>
    <label class="check">
      <input type="checkbox" bind:checked={withScores} />
      <span>Print the full score when a song has no {instLabel} part</span>
    </label>
  </div>

  <TuneFilters bind:query bind:show hidden={hiddenMatches} />

  <div class="bulk">
    <button type="button" onclick={selectShown}>Select all {filtered.filter(canPrint).length} shown</button>
    <button type="button" onclick={clearAll} disabled={picked.size === 0}>Clear</button>
    <span class="count">{filtered.length} of {tunes.length} titles shown</span>
  </div>

  <ul class="rows">
    {#each filtered as t (t.slug)}
      {@const p = printable(t)}
      {@const ok = p.kind === 'part' || (p.kind === 'score' && withScores)}
      <li class:off={!ok}>
        <label>
          <input type="checkbox" checked={ok && picked.has(t.slug)} disabled={!ok} onchange={() => toggle(t.slug)} />
          <span class="title">{t.title}</span>
          <span class="status" title={STATUS_DESC[t.status]}>{t.status}</span>
          <span class="note">{p.note}</span>
        </label>
      </li>
    {:else}
      <li class="empty">No songs match.</li>
    {/each}
  </ul>

  <div class="bar">
    <div class="summary">
      <strong>{chosen.length} song{chosen.length === 1 ? '' : 's'}</strong> · {instLabel} · {fmtLabel}
      {#if hiddenChosen}<span class="muted"> ({hiddenChosen} not shown by the filter)</span>{/if}
    </div>
    <button type="button" class="go" onclick={download} disabled={busy || chosen.length === 0}>
      {busy ? 'Making the PDF…' : 'Download PDF'}
    </button>
  </div>
  {#if problem}<p class="problem" role="alert">{problem}</p>{/if}
</div>

<style>
  .print { max-width: 900px; margin: 0 auto; padding-bottom: 96px; }
  h2 { margin: 0; }
  .lead { margin: 4px 0 14px; color: var(--muted); }
  .pickers { display: flex; flex-wrap: wrap; gap: 12px 16px; align-items: end; margin-bottom: 14px; }
  .pickers label { display: flex; flex-direction: column; gap: 4px; font-size: 0.8rem; font-weight: 600; color: var(--muted); }
  .pickers select { min-height: 44px; padding: 0 10px; border: 1px solid var(--line); border-radius: 6px; background: var(--paper); color: var(--ink); font: inherit; }
  .pickers .check { flex-direction: row; align-items: center; gap: 8px; min-height: 44px; font-weight: 500; color: var(--ink); font-size: 0.9rem; }
  input[type='checkbox'] { width: 22px; height: 22px; flex: none; accent-color: var(--accent); }
  .bulk { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 12px 0 8px; }
  .bulk button { min-height: 44px; padding: 0 14px; border: 1px solid var(--line); border-radius: 6px; background: var(--paper); color: var(--ink); font: inherit; font-weight: 600; cursor: pointer; }
  .bulk button:disabled { opacity: 0.5; cursor: default; }
  .count { margin-left: auto; color: var(--muted); font-size: 0.85rem; }
  .rows { list-style: none; margin: 0; padding: 0; border: 1px solid var(--line); border-radius: 8px; background: var(--paper); }
  .rows li + li { border-top: 1px solid var(--line); }
  .rows label { display: grid; grid-template-columns: auto 1fr auto; gap: 2px 12px; align-items: center; min-height: 52px; padding: 6px 12px; cursor: pointer; }
  .rows .title { font-weight: 600; }
  .rows .status { font-size: 0.72rem; font-weight: 700; color: var(--muted); border: 1px solid var(--line); border-radius: 999px; padding: 2px 8px; }
  .rows .note { grid-column: 2 / -1; font-size: 0.82rem; color: var(--muted); }
  .rows li.off label { cursor: default; }
  .rows li.off .title { color: var(--muted); font-weight: 500; }
  .rows .empty { padding: 16px; color: var(--muted); }
  .bar { position: sticky; bottom: 0; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-top: 12px; padding: 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--paper); box-shadow: 0 -4px 14px rgba(0, 0, 0, 0.08); }
  .muted { color: var(--muted); }
  .go { min-height: 48px; padding: 0 22px; border: 1px solid var(--accent-strong); border-radius: 6px; background: var(--accent); color: #fffdf7; font: inherit; font-weight: 700; cursor: pointer; }
  .go:disabled { opacity: 0.5; cursor: default; }
  .problem { margin-top: 10px; padding: 10px 12px; border-left: 4px solid #b3261e; background: #fdecea; color: #5f1410; border-radius: 6px; }
</style>
