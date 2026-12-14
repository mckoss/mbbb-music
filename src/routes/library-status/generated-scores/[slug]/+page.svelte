<script lang="ts">
  import { page } from '$app/state';
  import { viewHref } from '$lib/view';
  import { fmtDate } from '$lib/format';
  import { instrumentDisplay } from '$lib/format';
  import { onMount } from 'svelte';
  import { invalidateAll } from '$app/navigation';
  import { writeFetch } from '$lib/client-version';
  import { buildProgress, fmtElapsed } from '$lib/build-progress';
  import { fmtUsd, type AiSpendSummary, type AiUsage } from '$lib/ai-spend';

  // One song's versions: every file grouped by origin (the band's originals, the
  // MuseScore master and MuseScore-built parts, LilyPond builds), a preview of
  // the LilyPond files, and a side-by-side viewer for any two part PDFs.
  type Origin = 'original' | 'musescore' | 'lilypond' | 'draft';
  interface VDoc {
    sha: string;
    name: string | null;
    instrumentSlug: string;
    instrument: string | null;
    partNumber: number | null;
    partNumbers: number[];
    format: string;
    source: string | null;
    origin: Origin;
    modified: string | null;
    current: boolean;
    /** Set on a "read as" transposition: the instrument it is written for. */
    readingFor?: string;
  }
  const data = $derived(page.data as {
    slug: string;
    title: string;
    build: {
      builtAt: string;
      builtBy: string | null;
      origin: 'mscz' | 'omr';
      passed: boolean;
      outputs: { sha256: string; name: string; kind: string; format?: string; part?: string }[];
      ai: { cost: number } | null;
      published: { at: string; by: string | null } | null;
      /** Steps the last build skipped because their inputs had not changed. */
      reused: string[];
      practiceMixes: boolean;
      /** The admin's reader choice for this song's PDFs. */
      reader: 'auto' | 'audiveris';
      /** Which reader each part's notes came from in the last build. */
      readers: { part: string; reader: 'copyist' | 'audiveris'; flagged: number | null }[];
    } | null;
    parts: VDoc[];
    scores: VDoc[];
    audio: VDoc[];
    musescore: VDoc[];
    pdfBuildable: boolean;
  });
  const ORIGIN_LABEL: Record<Origin, string> = {
    original: 'Original',
    musescore: 'MuseScore-built',
    lilypond: 'LilyPond',
    draft: 'Draft (from PDFs)',
  };

  // ── All versions: one row per part, one column per origin ──
  const origins = $derived(
    (['original', 'musescore', 'lilypond', 'draft'] as Origin[]).filter((o) =>
      [...data.parts, ...data.scores].some((d) => d.origin === o)
    )
  );
  // Drum parts share one instrument, so tell them apart by kind.
  const DRUM_KINDS: [RegExp, string][] = [
    [/snare/i, 'Snare'],
    [/tenor|toms?\b|quad/i, 'Tenors'],
    [/bass[\s_-]*drum|drums-bass/i, 'Bass drum'],
    [/kit|drum[\s_-]*set/i, 'Drum kit'],
    [/cymbal/i, 'Cymbals'],
  ];
  const drumKind = (d: VDoc) => DRUM_KINDS.find(([re]) => re.test(d.name ?? ''))?.[1] ?? '';
  const partName = (d: VDoc) => {
    const kind = d.instrumentSlug === 'drums' ? drumKind(d) : '';
    return `${d.instrument ?? d.instrumentSlug}${kind ? ` — ${kind}` : ''}${d.partNumbers.length ? ` ${d.partNumbers.join(' & ')}` : ''}${d.readingFor ? ` — read for ${d.readingFor}` : ''}`;
  };
  // A PDF in the scores bucket is either the full score or a generated part for
  // an instrument off the core roster (piccolo, xylophone) — name it as such.
  const scoreRowName = (d: VDoc) => {
    const stem = (d.name ?? '').replace(/\.pdf$/i, '').replace(/[-_ ](letter|lyre)$/i, '');
    if (d.origin === 'original' || /(^|[-_ ])(score|full|conductor)([-_ ]|$)/i.test(stem)) return 'Full score';
    const rest = stem.startsWith(`${data.slug}-`) ? stem.slice(data.slug.length + 1) : stem;
    const words = rest.replace(/[-_]+/g, ' ').trim();
    return words ? `${words[0].toUpperCase()}${words.slice(1)} (extra part)` : 'Full score';
  };
  const versionRows = $derived.by(() => {
    const rows = new Map<string, { label: string; cells: Record<string, VDoc[]> }>();
    const add = (key: string, label: string, d: VDoc) => {
      const row = rows.get(key) ?? { label, cells: {} };
      (row.cells[d.origin] ??= []).push(d);
      rows.set(key, row);
    };
    for (const d of data.parts) add(`p|${partName(d)}`, partName(d), d);
    for (const d of data.scores) add(`s|${scoreRowName(d)}`, scoreRowName(d), d);
    const rank = (l: string) => (l === 'Full score' ? 0 : /\(extra part\)$/.test(l) ? 2 : 1);
    return [...rows.values()].sort((a, b) => rank(a.label) - rank(b.label) || a.label.localeCompare(b.label));
  });
  const cellLabel = (d: VDoc, all: VDoc[]) => {
    const fmt = d.format === 'lyre' ? 'Lyre' : 'Letter';
    // Several files in one cell: tell them apart by format, then by name.
    const sameFmt = all.filter((x) => x.format === d.format).length > 1;
    return sameFmt ? `${fmt} · ${d.name ?? 'file'}` : fmt;
  };
  const from = $derived(page.url.pathname + page.url.search);
  // Back to wherever the song was opened from (Library Status or Generated).
  const back = $derived.by(() => {
    const f = page.url.searchParams.get('from') ?? '';
    return f.startsWith('/library-status') ? f : '/library-status/generated-scores';
  });
  const backLabel = $derived(back.startsWith('/library-status/generated-scores') ? 'Generated' : 'Library Status');

  // ── Admin: build / rebuild this song here (same queue as the Generated tab;
  // the server re-checks the admin role on /admin/lilypond) ──
  const isAdmin = $derived(page.data.user?.role === 'admin');
  const hasMaster = $derived(data.musescore.length > 0);
  interface Job {
    slug: string;
    status: 'queued' | 'running' | 'done' | 'failed' | 'stopped';
    stoppedBy?: string | null;
    error: string | null;
    lines: { t: number; msg: string }[];
    kind?: 'mscz' | 'pdf';
    ai?: boolean;
    queuedAt?: number;
    startedAt?: number | null;
    aiUsage?: AiUsage | null;
  }
  let aiSpend = $state<AiSpendSummary | null>(null);
  let job = $state<Job | null>(null);
  let aiAvailable = $state(false);
  let statusLoaded = $state(false);
  let buildError = $state<string | null>(null);
  /** Redo every step, even ones whose inputs haven't changed. */
  let forceFull = $state(false);
  /** PDF songs: read with copyist first (auto), or Audiveris only (an override for quality problems). */
  let readerChoice = $state<'auto' | 'audiveris'>('auto');
  $effect(() => {
    readerChoice = data.build?.reader ?? 'auto';
  });
  const busy = $derived(job?.status === 'queued' || job?.status === 'running');
  /** Builds queued or running ahead of this song's (the queue runs one at a time). */
  let queueAhead = $state(0);
  let now = $state(Date.now());
  const progress = $derived(job && busy ? buildProgress(job.lines, { pdf: job.kind === 'pdf' }) : null);
  const jobTitle = $derived(
    !job ? '' : job.kind === 'mscz' ? 'Building with LilyPond from the MuseScore master' : job.ai ? 'Building with AI from the band\'s PDFs' : 'Building a draft from the band\'s PDFs',
  );

  async function refreshStatus() {
    try {
      const res = await fetch('/admin/lilypond');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json();
      const wasBusy = busy;
      const all: Job[] = d.jobs ?? [];
      job = [...all].reverse().find((j: Job) => j.slug === data.slug) ?? null;
      if (!(job?.status === 'queued' || job?.status === 'running')) stopping = false;
      queueAhead =
        job?.status === 'queued'
          ? all.filter((j) => j !== job && (j.status === 'running' || (j.status === 'queued' && (j.queuedAt ?? 0) < (job?.queuedAt ?? 0)))).length
          : 0;
      aiAvailable = Boolean(d.aiAvailable);
      aiSpend = d.aiSpend ?? null;
      statusLoaded = true;
      if (wasBusy && !(job?.status === 'queued' || job?.status === 'running')) await invalidateAll();
    } catch (err) {
      buildError = `Could not load build status (${err instanceof Error ? err.message : err})`;
    }
  }
  /** Stop pressed and not yet confirmed by the server's status. */
  let stopping = $state(false);
  async function stopBuild() {
    stopping = true;
    await act({ action: 'stop', slug: data.slug });
  }
  async function act(body: Record<string, unknown>) {
    buildError = null;
    try {
      const res = await writeFetch('/admin/lilypond', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // The browser's time zone, so printed render dates show the admin's local time.
        body: JSON.stringify({ ...body, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
      });
      if (!res.ok) throw new Error(await res.text());
      const out = await res.json();
      if (out.skipped?.length) buildError = 'This song has nothing to build from.';
      await refreshStatus();
      if (body.action === 'revert' || body.action === 'publish') await invalidateAll();
    } catch (err) {
      buildError = err instanceof Error ? err.message : String(err);
    }
  }
  onMount(() => {
    if (!isAdmin) return;
    void refreshStatus();
    const timer = setInterval(() => {
      if (busy) void refreshStatus();
    }, 2500);
    const clock = setInterval(() => {
      if (busy) now = Date.now();
    }, 1000);
    return () => {
      clearInterval(timer);
      clearInterval(clock);
    };
  });
  const outputs = $derived(data.build?.outputs ?? []);
  const lySource = $derived(outputs.find((o) => o.kind === 'source') ?? null);
  const audio = $derived(outputs.find((o) => o.kind === 'audio') ?? null);
  const scores = $derived(outputs.filter((o) => o.kind === 'score'));
  const partOutputs = $derived(outputs.filter((o) => o.kind === 'part'));

  // The generated parts' rows, grouped by part name with Letter / Lyre side by side.
  const partRows = $derived.by(() => {
    const by = new Map<string, { part: string; letter?: string; lyre?: string }>();
    for (const o of partOutputs) {
      const key = o.part ?? o.name;
      const row = by.get(key) ?? { part: key };
      if (o.format === 'lyre') row.lyre = o.sha256;
      else row.letter = o.sha256;
      by.set(key, row);
    }
    return [...by.values()];
  });

  // ── LilyPond source preview ──
  let lyText = $state<string | null>(null);
  let lyOpen = $state(false);
  async function toggleLy() {
    lyOpen = !lyOpen;
    if (lyOpen && lyText == null && lySource) {
      const res = await fetch(`/blob/${lySource.sha256}`);
      lyText = res.ok ? await res.text() : `Could not load the file (HTTP ${res.status}).`;
    }
  }

  // ── Side-by-side compare: up to three PDFs of one part (or the full score),
  // e.g. the band's original, the MuseScore-built and the LilyPond version. ──
  const SCORE = '__score';
  const instruments = $derived([
    ...(data.scores.length ? [{ slug: SCORE, label: 'Full score' }] : []),
    ...[...new Map(data.parts.map((p) => [p.instrumentSlug, p.instrument ?? p.instrumentSlug])).entries()]
      .map(([slug, label]) => ({ slug, label }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  ]);
  let instrument = $state('');
  $effect(() => {
    if (!instruments.some((i) => i.slug === instrument) && instruments.length) {
      // Start on a real part rather than the score when there is one.
      instrument = (instruments.find((i) => i.slug !== SCORE) ?? instruments[0]).slug;
    }
  });
  const describe = (p: VDoc) =>
    `${ORIGIN_LABEL[p.origin]}${p.readingFor ? ` read for ${p.readingFor}` : ''} · ${p.format === 'lyre' ? 'Lyre' : 'Letter'}${p.partNumbers.length ? ` · part ${p.partNumbers.join(' & ')}` : ''}${p.current ? '' : p.origin === 'original' ? ' (original PDF)' : ' (older version)'}`;
  const choices = $derived(instrument === SCORE ? data.scores : data.parts.filter((p) => p.instrumentSlug === instrument));
  // Three panes; an empty value hides a pane.
  let panes = $state<string[]>(['', '', '']);
  let panesFor = '';
  $effect(() => {
    // Default the panes when the instrument changes: original, MuseScore-built,
    // LilyPond (Letter preferred) — whichever exist, in that order.
    if (panesFor === instrument) return;
    panesFor = instrument;
    const plain = choices.filter((p) => !p.readingFor);
    const pick = (o: Origin) => plain.find((p) => p.origin === o && p.format === 'letter') ?? plain.find((p) => p.origin === o);
    const picked = (['original', 'musescore', 'lilypond', 'draft'] as Origin[]).map(pick).filter(Boolean) as VDoc[];
    // A part with a "read as" version shows it last: e.g. original alto sax,
    // its draft, and the draft read for trumpet.
    const reading = choices.find((p) => p.readingFor && p.format === 'letter') ?? choices.find((p) => p.readingFor);
    if (reading) picked.splice(Math.min(picked.length, 2), 0, reading);
    panes = [0, 1, 2].map((i) => picked[i]?.sha ?? '');
  });
  const shown = $derived(panes.filter(Boolean));

  const pageCounts = $state<Record<string, number>>({});
  async function pagesOf(sha: string) {
    if (!sha || pageCounts[sha] != null) return;
    try {
      const res = await fetch(`/render/${sha}/info`);
      pageCounts[sha] = res.ok ? ((await res.json()).pages ?? 0) : 0;
    } catch {
      pageCounts[sha] = 0;
    }
  }
  $effect(() => {
    for (const sha of panes) void pagesOf(sha);
  });
  const pageList = (sha: string) => Array.from({ length: pageCounts[sha] ?? 0 }, (_, i) => i + 1);
</script>

<section class="status">
  <header>
    <p class="kicker"><a href={back}>← {backLabel}</a></p>
    <h2>{data.title}</h2>
    {#if data.build}
      <p class="count">
        {data.build.origin === 'omr' ? 'Draft master from PDFs' : 'LilyPond build'} · built {fmtDate(data.build.builtAt)}
        {data.build.builtBy ? ` by ${data.build.builtBy}` : ''}
        {#if data.build.origin !== 'omr'} · {data.build.passed ? 'matches the MuseScore master' : 'some parts differ from the master'}{/if}
        {data.build.ai ? ` · AI correction $${data.build.ai.cost.toFixed(2)}` : ''}
      </p>
      {#if data.build.origin === 'omr'}
        <p class="count">
          {#if data.build.published}
            <strong>Published to players</strong> {fmtDate(data.build.published.at)}{data.build.published.by ? ` by ${data.build.published.by}` : ''}:
            its parts replace the band's PDFs, which players can still pick as “original PDF”.
          {:else}
            <strong>Not published:</strong> players still see only the band's PDFs. Review the parts below, then publish.
          {/if}
        </p>
      {/if}
    {:else}
      <p class="count">No LilyPond build for this song yet.</p>
    {/if}
    {#if isAdmin}
      {#if busy && job}
        <div class="build-progress" role="status" aria-live="polite">
          <div class="bp-head">
            <span class="spinner" aria-hidden="true"></span>
            <strong>{jobTitle}</strong>
            <button type="button" class="ly-btn bp-stop" disabled={stopping} onclick={stopBuild}
              title="Stop this build. The song keeps its current build; finished steps are kept for the next build."
              >{stopping ? 'Stopping…' : job.status === 'queued' ? 'Remove from queue' : 'Stop build'}</button
            >
          </div>
          {#if job.status === 'queued'}
            <p class="bp-stage">
              Waiting in the queue{queueAhead ? ` behind ${queueAhead} other build${queueAhead === 1 ? '' : 's'}` : ''}…
            </p>
          {:else if progress}
            <div class="bp-bar" aria-hidden="true"><span style="width: {Math.round(progress.fraction * 100)}%"></span></div>
            <p class="bp-stage">
              <strong>{progress.stage}</strong>
              {#if job.startedAt}<span class="muted"> · {fmtElapsed(now - job.startedAt)} elapsed</span>{/if}
            </p>
            {#if job.ai}
              <p class="bp-ai">
                <strong>AI spent so far: {fmtUsd(job.aiUsage?.cost ?? 0)}</strong>
                <span class="muted">
                  · {job.aiUsage?.calls ?? 0} page{job.aiUsage?.calls === 1 ? '' : 's'} checked{job.aiUsage?.calls
                    ? ` · about ${fmtUsd((job.aiUsage.cost ?? 0) / job.aiUsage.calls)} a page`
                    : ''}
                </span>
                {#if aiSpend}
                  <br /><span class="muted">
                    All AI builds this month: {fmtUsd(aiSpend.thisMonth)} · <a href="/admin/history">Processing history</a>
                  </span>
                {/if}
              </p>
            {/if}
            <p class="bp-log-head">Recent steps</p>
            <ul class="bp-log">
              {#each job.lines.slice(-4) as line (line.t + line.msg)}
                <li>{line.msg}</li>
              {/each}
            </ul>
          {/if}
          <p class="hint muted">
            The build runs on the server: you can leave this page and come back.
            {#if data.build}The current {data.build.origin === 'omr' ? 'draft' : 'build'} stays as it is until this one finishes.{/if}
            {#if job.ai}Each page is a separate AI call, so this takes several minutes.{/if}
          </p>
        </div>
      {:else if job?.status === 'failed'}
        <p class="ly-error">Failed: {job.error}</p>
      {:else if job?.status === 'stopped'}
        <p class="ly-stopped">
          Build stopped{job.stoppedBy ? ` by ${job.stoppedBy}` : ''}. The song keeps its
          {data.build ? (data.build.origin === 'omr' ? ' current draft' : ' current build') : ' previous state'}; parts already read
          {job.ai ? 'or AI-checked ' : ''}are kept, so the next build continues from there.
        </p>
      {/if}
      <div class="admin-actions">
        {#if hasMaster}
          <button type="button" class="ly-btn primary" disabled={busy} onclick={() => act({ action: 'build', slugs: [data.slug], force: forceFull })}
            >{data.build ? 'Rebuild with LilyPond' : 'Build with LilyPond'}</button
          >
        {:else if data.pdfBuildable}
          <button type="button" class="ly-btn primary" disabled={busy} onclick={() => act({ action: 'build', slugs: [data.slug], force: forceFull, reader: readerChoice })}
            >{data.build ? 'Rebuild draft from PDFs' : 'Build draft from PDFs'}</button
          >
          <button
            type="button"
            class="ly-btn"
            disabled={busy || !aiAvailable}
            title={aiAvailable ? '' : 'Off: the server has no ANTHROPIC_API_KEY'}
            onclick={() => act({ action: 'build', slugs: [data.slug], ai: true, force: forceFull, reader: readerChoice })}>Build with AI</button
          >
        {/if}
        {#if data.build?.origin === 'omr'}
          {#if data.build.published}
            <button type="button" class="ly-btn" disabled={busy} onclick={() => act({ action: 'publish', slug: data.slug, published: false })}
              >Unpublish (back to band PDFs)</button
            >
          {:else}
            <button
              type="button"
              class="ly-btn primary"
              disabled={busy}
              title="Players get these parts in place of the band's PDFs (which stay selectable as original PDFs)"
              onclick={() => act({ action: 'publish', slug: data.slug, published: true })}>Publish to players</button
            >
          {/if}
        {/if}
        {#if data.build}
          <button type="button" class="ly-btn ghost" disabled={busy} onclick={() => act({ action: 'revert', slug: data.slug })}>Remove LilyPond output</button>
        {/if}
      </div>
      {#if !hasMaster && data.pdfBuildable}
        <label class="reader-choice">
          Read the PDFs with
          <select bind:value={readerChoice} disabled={busy}>
            <option value="auto">copyist, Audiveris where it can't (recommended)</option>
            <option value="audiveris">Audiveris only (override)</option>
          </select>
        </label>
        <p class="hint muted">
          copyist reads a PDF a notation program made from its engraving, not from a picture; a part it can't read, or
          whose bars don't match the printed bar numbers, is read with Audiveris. Pick Audiveris only if copyist's parts
          look wrong — the choice is kept for this song's later builds.
        </p>
        {#if data.build?.readers?.length}
          <p class="hint muted readers">
            Last build:
            {data.build.readers.filter((r) => r.reader === 'copyist').length} part{data.build.readers.filter((r) => r.reader === 'copyist').length === 1 ? '' : 's'} read by copyist{#if data.build.readers.some((r) => r.reader === 'audiveris')}, {data.build.readers.filter((r) => r.reader === 'audiveris').length} by Audiveris ({data.build.readers.filter((r) => r.reader === 'audiveris').map((r) => r.part).join(', ')}){/if}.
          </p>
        {/if}
      {/if}
      {#if data.build}
        <label class="force-full">
          <input type="checkbox" bind:checked={forceFull} disabled={busy} />
          Full rebuild: redo every step, even where nothing changed{hasMaster ? '' : ' (reads every PDF again; with AI, pays for every page again)'}
        </label>
        <p class="hint muted">
          A rebuild normally redoes only the steps whose inputs changed — an unchanged PDF isn't read again, an
          unchanged part isn't engraved again — and the Processing history lists what it reused.
        </p>
        {#if data.build.reused.length}
          <details class="reused">
            <summary>The last build reused {data.build.reused.length} unchanged step{data.build.reused.length === 1 ? '' : 's'}</summary>
            <ul>
              {#each data.build.reused as r, i (i)}<li>{r}</li>{/each}
            </ul>
          </details>
        {/if}
      {/if}
      {#if statusLoaded && !hasMaster && data.pdfBuildable && !aiAvailable}
        <p class="ly-warn">
          <strong>Build with AI is off:</strong> the server has no <code>ANTHROPIC_API_KEY</code>. Add it in
          Railway → the <em>mbbb-music</em> service → <em>Variables</em>, then click <em>Deploy</em> on the
          staged-changes banner.
        </p>
      {/if}
      {#if buildError}<p class="ly-error">{buildError}</p>{/if}
    {/if}
  </header>

  <section class="block">
    <h3>All versions</h3>
    <p class="hint muted">
      Every copy of each part, by where it came from. Players see the newest generated version by
      default and can pick the others: the band's Drive PDFs as "original PDF", earlier
      app-built ones as "older version".
    </p>
    <div class="scroller">
      <table class="parts versions">
        <thead>
          <tr>
            <th scope="col">Part</th>
            {#each origins as o (o)}<th scope="col">{ORIGIN_LABEL[o]}</th>{/each}
          </tr>
        </thead>
        <tbody>
          {#each versionRows as r (r.label)}
            <tr>
              <th scope="row">{r.label}</th>
              {#each origins as o (o)}
                <td>
                  {#each (r.cells[o] ?? []).sort((a, b) => a.format.localeCompare(b.format)) as d (d.sha)}
                    <a href={viewHref({ sha: d.sha, title: `${data.title} — ${r.label} (${ORIGIN_LABEL[o]})`, from })} title={d.name ?? ''}>{cellLabel(d, r.cells[o])}</a>
                  {:else}
                    <span class="muted">·</span>
                  {/each}
                </td>
              {/each}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    <ul class="files">
      {#each data.musescore as m (m.sha)}
        <li>
          <span>MuseScore master</span>
          <a href={`/blob/${m.sha}?dl=${encodeURIComponent(m.name ?? `${data.slug}.mscz`)}`}>download {m.name ?? ''}</a>
          {#if m.modified}<span class="muted">modified {fmtDate(m.modified)}</span>{/if}
        </li>
      {/each}
      {#each data.audio as a (a.sha)}
        <li>
          <span>{ORIGIN_LABEL[a.origin]} audio{a.current ? '' : ' (older version)'}</span>
          <audio controls preload="none" src={`/blob/${a.sha}`}></audio>
          <span class="muted">{a.name}</span>
        </li>
      {/each}
    </ul>
  </section>

  {#if data.build}
    <section class="block">
      <h3>LilyPond files</h3>
      <ul class="files">
        {#each scores as s (s.sha256)}
          <li><a href={viewHref({ sha: s.sha256, title: `${data.title} — Full score`, from })}>Full score</a> <span class="muted">{s.name}</span></li>
        {/each}
        {#if audio}
          <li>
            <span>Full band — LilyPond synth</span>
            <audio controls preload="none" src={`/blob/${audio.sha256}`}></audio>
          </li>
        {/if}
        {#if lySource}
          <li>
            <button type="button" class="link" onclick={toggleLy}>{lyOpen ? 'Hide' : 'Show'} LilyPond source</button>
            <a class="muted" href={`/blob/${lySource.sha256}?dl=${encodeURIComponent(lySource.name)}`}>download {lySource.name}</a>
          </li>
        {/if}
      </ul>
      {#if lyOpen}
        <pre class="ly">{lyText ?? 'Loading…'}</pre>
      {/if}
      {#if partRows.length}
        <table class="parts">
          <thead><tr><th scope="col">Part</th><th scope="col">Letter</th><th scope="col">Lyre</th></tr></thead>
          <tbody>
            {#each partRows as r (r.part)}
              <tr>
                <th scope="row">{r.part}</th>
                <td>{#if r.letter}<a href={viewHref({ sha: r.letter, title: `${data.title} — ${r.part}`, from })}>View</a>{:else}·{/if}</td>
                <td>{#if r.lyre}<a href={viewHref({ sha: r.lyre, title: `${data.title} — ${r.part} (Lyre)`, from })}>View</a>{:else}·{/if}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    </section>
  {/if}

  {#if instruments.length}
    <section class="block">
      <h3>Compare side by side</h3>
      <div class="pickers">
        <label>
          Instrument
          <select bind:value={instrument}>
            {#each instruments as i (i.slug)}<option value={i.slug}>{instrumentDisplay(i.label, null)}</option>{/each}
          </select>
        </label>
        {#each [0, 1, 2] as i (i)}
          <label>
            {['First', 'Second', 'Third'][i]}
            <select bind:value={panes[i]}>
              <option value="">— none —</option>
              {#each choices as p (p.sha)}<option value={p.sha}>{describe(p)}</option>{/each}
            </select>
          </label>
        {/each}
      </div>
      <div class="compare" style:grid-template-columns={`repeat(${Math.max(shown.length, 1)}, minmax(0, 1fr))`}>
        {#each shown as sha (sha)}
          {@const d = choices.find((c) => c.sha === sha)}
          <div class="col">
            {#if d}<p class="pane-title">{describe(d)}</p>{/if}
            {#if pageCounts[sha] == null}
              <p class="muted">Loading…</p>
            {:else}
              {#each pageList(sha) as n (n)}
                <img src={`/render/${sha}/${n}.webp`} alt={`Page ${n}`} loading="lazy" />
              {/each}
            {/if}
          </div>
        {/each}
      </div>
    </section>
  {/if}
</section>

<style>
  .status {
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 8px;
    box-shadow: var(--shadow);
    padding: 22px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .kicker a {
    text-decoration: none;
  }
  .admin-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-top: 10px;
  }
  .reader-choice {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    margin-top: 10px;
    font-size: 0.9rem;
  }
  .reader-choice select {
    min-height: 40px;
    max-width: 100%;
  }
  .force-full {
    display: flex;
    gap: 8px;
    align-items: center;
    margin-top: 10px;
    font-size: 0.9rem;
  }
  .reused {
    margin-top: 6px;
    font-size: 0.88rem;
  }
  .reused ul {
    margin: 6px 0 0;
    padding-left: 20px;
  }
  .ly-btn {
    min-height: 40px;
    padding: 6px 14px;
    border-radius: 6px;
    border: 1px solid var(--line);
    background: var(--paper);
    font-weight: 600;
  }
  .ly-btn.primary {
    background: var(--accent, #1f5f8b);
    border-color: transparent;
    color: #fff;
  }
  .ly-btn.ghost {
    background: transparent;
  }
  .ly-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .bp-stop {
    margin-left: auto;
  }
  .ly-stopped {
    margin: 0.5rem 0;
    color: #7a5208;
  }
  .build-progress {
    margin-top: 12px;
    padding: 12px 14px;
    border: 2px solid var(--accent, #1f5f8b);
    border-radius: 8px;
    background: color-mix(in srgb, var(--accent, #1f5f8b) 7%, var(--paper, #fff));
  }
  .bp-head {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 1.05rem;
  }
  .spinner {
    width: 18px;
    height: 18px;
    flex: none;
    border: 3px solid color-mix(in srgb, var(--accent, #1f5f8b) 25%, transparent);
    border-top-color: var(--accent, #1f5f8b);
    border-radius: 50%;
    animation: spin 0.9s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .spinner {
      animation-duration: 3s;
    }
  }
  .bp-bar {
    margin-top: 10px;
    height: 10px;
    border-radius: 5px;
    background: color-mix(in srgb, var(--accent, #1f5f8b) 15%, transparent);
    overflow: hidden;
  }
  .bp-bar span {
    display: block;
    height: 100%;
    background: var(--accent, #1f5f8b);
    transition: width 0.6s ease;
  }
  .bp-stage {
    margin: 8px 0 0;
  }
  .bp-ai {
    margin: 8px 0 0;
    padding: 8px 10px;
    border-radius: 6px;
    background: var(--paper, #fff);
    border: 1px solid var(--line);
    font-size: 0.92rem;
  }
  .bp-log-head {
    margin: 8px 0 0;
    font-size: 0.75rem;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--muted, #666);
  }
  .bp-log {
    margin: 6px 0 0;
    padding: 0;
    list-style: none;
    font-size: 0.85rem;
    color: var(--muted, #666);
  }
  .build-progress .hint {
    margin: 8px 0 0;
    font-size: 0.85rem;
  }
  .ly-error {
    color: #b3261e;
    font-size: 0.88rem;
  }
  .ly-warn {
    margin-top: 8px;
    padding: 8px 12px;
    border-radius: 6px;
    border: 1px solid #e0b252;
    background: #fdf5e2;
    color: #5c4300;
    font-size: 0.88rem;
  }
  .count,
  .muted {
    color: var(--muted);
    font-size: 0.85rem;
  }
  .block h3 {
    font-size: 0.85rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    margin-bottom: 8px;
  }
  .files {
    list-style: none;
    padding: 0;
    margin: 0 0 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .files li {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .link {
    background: none;
    border: none;
    padding: 0;
    text-decoration: underline;
    color: inherit;
    font: inherit;
    min-height: 32px;
  }
  .ly {
    max-height: 420px;
    overflow: auto;
    background: var(--paper);
    border: 1px solid var(--line);
    border-radius: 6px;
    padding: 10px;
    font-size: 0.78rem;
  }
  .parts {
    border-collapse: collapse;
    width: 100%;
    max-width: 640px;
  }
  .parts th,
  .parts td {
    text-align: left;
    padding: 6px 10px;
    border-bottom: 1px solid var(--line);
  }
  .versions {
    max-width: none;
  }
  .versions td {
    vertical-align: top;
  }
  .versions td a {
    display: inline-block;
    margin-right: 10px;
    min-height: 28px;
  }
  .scroller {
    overflow-x: auto;
    margin-bottom: 12px;
  }
  .hint {
    margin-bottom: 8px;
  }
  .pickers {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    margin-bottom: 12px;
  }
  .pickers label {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 0.82rem;
    color: var(--muted);
  }
  .pickers select {
    min-height: 40px;
    min-width: 220px;
  }
  .compare {
    display: grid;
    gap: 12px;
  }
  .pane-title {
    font-size: 0.8rem;
    font-weight: 600;
    position: sticky;
    top: 0;
    background: var(--panel);
    padding: 4px 0;
  }
  .col {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }
  .col img {
    width: 100%;
    height: auto;
    border: 1px solid var(--line);
    background: #fff;
  }
  @media (max-width: 700px) {
    .compare {
      grid-template-columns: 1fr !important;
    }
  }
</style>
