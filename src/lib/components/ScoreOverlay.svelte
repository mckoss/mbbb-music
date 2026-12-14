<script lang="ts">
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto, invalidateAll } from '$app/navigation';
  import { writeFetch } from '$lib/client-version';
  import type { ReadAsInfo } from '$lib/read-as';
  import { instrumentSlug, printFormat, type PrintFormat } from '$lib/stores';
  import type { Catalog } from '$lib/types';
  import { viewableDocs, partsForFormat, transpositionsFor } from '$lib/resolve';
  import { instrumentDisplay, audioLabel, stripCopyOf, partShortLabel } from '$lib/format';
  import { assetIndexFor, urlForSha } from '$lib/asset-urls';
  import { youtubeId, youtubeThumb } from '$lib/youtube';
  import { track } from '$lib/track';
  import PracticePlayer from './PracticePlayer.svelte';
  import PdfPager from './PdfPager.svelte';
  import { partChoices } from '$lib/stores';
  import { preferenceKey } from '$lib/part-preferences';

  // The overlay is driven entirely by the URL: it's open when ?view=score, and
  // shows the PDF for ?song / ?instrument / ?format / ?part (each falling back to
  // the cookie-persisted store when absent). This makes it shareable and survive
  // a refresh, and the browser Back button closes it.
  const catalog = $derived(page.data.catalog as Catalog);
  const assetIndex = $derived(assetIndexFor(catalog));
  const openUrl = (sha: string) => urlForSha(assetIndex, sha) ?? `/blob/${sha}`;
  const dlUrl = (sha: string) => `${openUrl(sha)}?dl`;
  const params = $derived(page.url.searchParams);
  const open = $derived(params.get('view') === 'score');
  const tune = $derived(catalog?.tunes?.find((t) => t.slug === params.get('song')) ?? null);
  const instrument = $derived(params.get('instrument') ?? $instrumentSlug);
  const format = $derived(((params.get('format') as PrintFormat) || $printFormat) as PrintFormat);
  // `part` is the chosen part's content sha (a unique handle), or null for the
  // default/full score. Addressing by sha — not a part number — lets two variants
  // that share an instrument/key (different arrangements) each be selected.
  const partSha = $derived(params.get('part'));

  // Three ways to read a score. Score view (default): full chrome — the
  // instrument/part/format pickers, a Files menu, and the roomy player — with the
  // page scaled below. From there you launch one of two immersive, tap-paged,
  // full-screen states: Practice (a one-line player on top) or Perform (no
  // player). The back arrow always steps out to the Collection.
  type Mode = 'score' | 'practice' | 'performance';
  const mode = $derived<Mode>(
    params.get('mode') === 'performance'
      ? 'performance'
      : params.get('mode') === 'practice'
        ? 'practice'
        : 'score'
  );
  // Plain booleans for template branching, so Svelte's TS narrowing doesn't
  // collapse `mode` to a literal across blocks. `immersive` covers both
  // full-screen, tap-paged states (Practice and Perform).
  const isScore = $derived(mode === 'score');
  const isPractice = $derived(mode === 'practice');
  const immersive = $derived(mode !== 'score');

  // Every PDF this song can show — the instrument's parts, the full-band
  // score(s), and notes. The chosen one is addressed by sha (?part); absent or
  // stale, fall back to the first (a part, else a real score).
  const docs = $derived(open && tune ? viewableDocs(tune, instrument, format) : []);
  // Includes older versions (originals a generated part replaced), after the current parts.
  const parts = $derived(open && tune ? partsForFormat(tune, instrument, format, { withOlder: true }) : []);
  const choiceKey = $derived(preferenceKey(page.data.user?.email ?? '', tune?.slug ?? '', instrument, format));
  const savedPart = $derived(parts.some((p) => p.sha256 === $partChoices[choiceKey]) ? $partChoices[choiceKey] : null);
  const current = $derived(docs.find((d) => d.sha === partSha) ?? docs.find((d) => d.sha === savedPart) ?? docs[0] ?? null);
  const title = $derived(tune?.title ?? '');

  // The Part picker offers the instrument's parts only — "which part of my
  // instrument". The full-band score and notes are still viewable, but reached
  // through the Files menu, so this dropdown stays focused and uncluttered.
  const currentIsPart = $derived(current ? parts.some((p) => p.sha256 === current.sha) : false);
  // If a non-part doc (full score / notes) is being viewed via the Files menu,
  // surface it as a leading option so the picker still reflects what's on screen
  // and you can switch back to a real part.
  const partOptions = $derived.by(() => {
    const opts = parts.map((p) => ({ sha: p.sha256, label: partShortLabel(p, parts) }));
    if (current && !currentIsPart) opts.unshift({ sha: current.sha, label: current.label });
    return opts;
  });

  // The instrument's display name (with key), for the caption under the title.
  const instruments = $derived(catalog?.instruments ?? []);
  const instObj = $derived(instruments.find((i) => i.slug === instrument) ?? null);
  const instLabel = $derived(instObj ? instrumentDisplay(instObj.label, instObj.key) : instrument);
  const instName = (slug: string) => {
    const i = instruments.find((x) => x.slug === slug);
    return i ? instrumentDisplay(i.label, i.key) : slug;
  };

  // "Read as": the part transposed for another instrument (e.g. an alto sax
  // part for a trumpet player filling in). Kept out of the Part picker so it
  // doesn't fill up with translations; ?as=<instrument> picks one.
  const currentPart = $derived(currentIsPart ? (parts.find((p) => p.sha256 === current?.sha) ?? null) : null);
  // What else this part could be read as: any other instrument, engraved by
  // the server the first time someone asks (then kept for everyone). A derived
  // part (alto horn made from trombone) is read from its source part.
  let readAsInfo = $state<ReadAsInfo>({ targets: [], why: null });
  const readAsFrom = $derived(currentPart && readAsInfo.source ? { instrumentSlug: readAsInfo.source.from, partNumber: readAsInfo.source.partNumber } : currentPart);
  const readAsOptions = $derived(
    tune ? transpositionsFor(tune, readAsFrom, format).filter((x) => x.to !== currentPart?.instrumentSlug) : []
  );
  const readAs = $derived(readAsOptions.find((x) => x.to === params.get('as')) ?? null);
  // The PDF actually on screen: the transposition when one is chosen.
  const shownSha = $derived(readAs?.sha256 ?? current?.sha ?? '');
  const readAsLabel = $derived(readAs ? `for ${instName(readAs.to)}${readAs.draft ? ' (draft)' : ''}` : '');

  const readAsKey = $derived(
    open && tune && currentPart?.instrumentSlug ? `${tune.slug}|${currentPart.instrumentSlug}|${currentPart.partNumber ?? ''}` : ''
  );
  $effect(() => {
    const key = readAsKey;
    readAsInfo = { targets: [], why: null };
    if (!browser || !key) return;
    const [slug, from, partNumber] = key.split('|');
    let live = true;
    fetch(`/api/read-as?slug=${encodeURIComponent(slug)}&from=${encodeURIComponent(from)}&partNumber=${partNumber}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => live && d && (readAsInfo = d))
      .catch(() => {});
    return () => {
      live = false;
    };
  });
  // Instruments not made yet for this part.
  const readAsToMake = $derived(readAsInfo.targets.filter((x) => !readAsOptions.some((o) => o.to === x.to)));
  const hasReadAs = $derived(readAsOptions.length > 0 || readAsToMake.length > 0);
  // A part that can't be transposed still shows the list, disabled, with the reason.
  const readAsWhy = $derived(!hasReadAs && currentPart && readAsInfo.why ? readAsInfo.why : '');
  let making = $state('');
  let readAsError = $state('');
  const makingLabel = $derived(readAsInfo.targets.find((x) => x.to === making)?.label ?? instName(making));

  /** Ask the server to engrave this part for `to` (octave: shift from the best fit), then show it. */
  async function makeReading(to: string, octave = 0) {
    if (!tune || !currentPart || making) return;
    making = to;
    readAsError = '';
    try {
      const res = await writeFetch('/api/read-as', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          slug: tune.slug,
          from: currentPart.instrumentSlug,
          partNumber: currentPart.partNumber ?? null,
          to,
          octave,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
        })
      });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.message || 'The server could not make it.');
      await invalidateAll();
      setReadAs(to);
    } catch (err) {
      readAsError = `Could not make this part for ${makingLabel}: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      making = '';
    }
  }

  function chooseReadAs(value: string) {
    readAsError = '';
    if (value.startsWith('make:')) void makeReading(value.slice(5));
    else setReadAs(value);
  }
  const readAsValue = $derived(making && !readAsOptions.some((o) => o.to === making) ? `make:${making}` : (readAs?.to ?? ''));

  function setReadAs(to: string) {
    const p = new URLSearchParams(page.url.search);
    if (to) p.set('as', to);
    else p.delete('as');
    goto(`?${p}`, { replaceState: true, keepFocus: true, noScroll: true });
  }

  // "Trumpet · 1st · Letter" — quiet context line under the song title.
  const caption = $derived(
    [instLabel, current?.label, readAsLabel, format === 'lyre' ? 'Lyre' : 'Letter'].filter(Boolean).join(' · ')
  );

  // Where the pager jumped inside a whole-band chart, reported by PdfPager once it
  // has read the chart's part index. Null for an ordinary single-instrument part.
  let partStart = $state<{ page: number; label: string } | null>(null);
  // Naming the label the chart itself prints ("Bb melody") is what makes the jump
  // trustworthy: the player can check it against the page in front of them, and
  // page away if the arrangement wants them somewhere else.
  const startNote = $derived(
    partStart
      ? `Opened at page ${partStart.page}${partStart.label ? ` — ${partStart.label}` : ''}`
      : ''
  );

  // Record the view when the overlay opens or switches mode — each mode is its
  // own kind of use (plain view / practice / performance). Server-side dedup
  // collapses repeats; the local key avoids re-firing on unrelated reactive ticks.
  let lastTracked = '';
  $effect(() => {
    if (!browser || !open || !tune) return;
    const key = `${tune.slug}|${instrument}|${mode}`;
    if (key === lastTracked) return;
    lastTracked = key;
    track(mode === 'score' ? 'score-view' : mode, tune.title, instrument);
  });

  const practicePartOptions = $derived(partOptions.map((o) => ({ value: o.sha, label: o.label })));
  // The part being practised, for "boosted" / "minus" practice mixes of it.
  const practicePart = $derived({ instrumentSlug: currentPart?.instrumentSlug ?? instrument, partNumber: currentPart?.partNumber ?? null });

  // Recordings live in PracticePlayer (pickers + transport + fallback, shared
  // with the gig practice bar); this count is only for the no-chart hint below.
  const audios = $derived(tune?.audio ?? []);

  // A song's optional reference video (a YouTube link, set on Library Status).
  // Not a synced asset — it opens externally; shown as a small thumbnail beside
  // the player so it reads as an alternative to the recordings.
  const videoUrl = $derived(tune?.videoUrl ?? null);
  const videoId = $derived(videoUrl ? youtubeId(videoUrl) : null);

  // Downloads for this song, surfaced via the Files menu. The currently-shown
  // part comes first, then full scores, MuseScore, recordings, notes, and other
  // files. PDFs that the on-screen pager can render are also viewable in place.
  interface DlItem {
    sha: string;
    label: string;
  }
  let filesOpen = $state(false);
  const downloads = $derived.by<DlItem[]>(() => {
    if (!tune) return [];
    const out: DlItem[] = [];
    if (current && current.kind === 'part') out.push({ sha: current.sha, label: 'This part (PDF)' });
    for (const x of readAsOptions) out.push({ sha: x.sha256, label: `This part for ${instName(x.to)}${x.draft ? ' (draft)' : ''} (PDF)` });
    tune.scores.forEach((s, i) =>
      out.push({ sha: s.sha256, label: `Full score${tune!.scores.length > 1 ? ` ${i + 1}` : ''} (PDF)` })
    );
    // Whole-band charts the importer couldn't pin to an instrument. Named from the
    // source file, since that's all we know about them.
    (tune.unclassified ?? []).forEach((u) =>
      out.push({ sha: u.sha256, label: `${u.originalName ? stripCopyOf(u.originalName) : 'Band chart'} (PDF)` })
    );
    if (tune.musescore[0]) out.push({ sha: tune.musescore[0].sha256, label: 'MuseScore' });
    tune.audio.forEach((a) => out.push({ sha: a.sha256, label: audioLabel(a.originalName, a.museScore, a.lilypond, a.omrDraft) }));
    tune.notes.forEach((n) =>
      out.push({ sha: n.sha256, label: `${n.originalName ? stripCopyOf(n.originalName) : 'Notes'} (PDF)` })
    );
    tune.files.forEach((f) =>
      out.push({ sha: f.sha256, label: f.originalName ? stripCopyOf(f.originalName) : (f.assetType ?? 'Download') })
    );
    return out;
  });
  // The shas the pager can show on screen (parts + full scores + notes), so the
  // Files menu can offer "view" alongside "download" for those rows.
  const viewableShas = $derived(new Set(docs.map((d) => d.sha)));

  function close() {
    if (!browser) return;
    // Pop our pushed entry so Back stays consistent; if we got here directly
    // (deep link / fresh tab), just drop the score params in place. Works from
    // any mode — the arrow always returns to the Collection.
    if (window.history.length > 1) history.back();
    else {
      const p = new URLSearchParams(page.url.search);
      p.delete('view');
      p.delete('part');
      p.delete('mode');
      goto(`?${p}`, { replaceState: true });
    }
  }

  function setFormat(fmt: PrintFormat) {
    printFormat.set(fmt); // keep the cookie/global in sync
    const p = new URLSearchParams(page.url.search);
    p.set('format', fmt);
    goto(`?${p}`, { replaceState: true, keepFocus: true, noScroll: true });
  }

  function setInstrument(slug: string) {
    instrumentSlug.set(slug); // keep the cookie/global in sync
    const p = new URLSearchParams(page.url.search);
    p.set('instrument', slug);
    p.delete('part'); // a part number is meaningless for a different instrument
    p.delete('as');
    goto(`?${p}`, { replaceState: true, keepFocus: true, noScroll: true });
  }

  function setPart(value: string) {
    if (parts.some((part) => part.sha256 === value)) {
      partChoices.update((choices) => ({ ...choices, [choiceKey]: value }));
    }
    const p = new URLSearchParams(page.url.search);
    if (value === '') p.delete('part');
    else p.set('part', value);
    goto(`?${p}`, { replaceState: true, keepFocus: true, noScroll: true });
  }

  function viewDoc(sha: string) {
    setPart(sha);
    filesOpen = false;
  }

  function setMode(m: Mode) {
    const p = new URLSearchParams(page.url.search);
    if (m === 'score') p.delete('mode'); // Score view is the default (no param)
    else p.set('mode', m);
    goto(`?${p}`, { replaceState: true, keepFocus: true, noScroll: true });
  }

  function onKey(e: KeyboardEvent) {
    if (e.key !== 'Escape' || !open) return;
    if (filesOpen) filesOpen = false;
    else close();
  }

  // Close the Files popover when clicking anywhere outside it.
  function onWindowClick(e: MouseEvent) {
    if (filesOpen && !(e.target as HTMLElement).closest('.files')) filesOpen = false;
  }

  // Open the raw PDF in a new tab so the browser's own viewer handles a reliable
  // full-document print (the on-screen view shows one rasterized page at a time).
  function print() {
    if (browser && current) {
      track('print', tune?.title ?? null, instrument);
      window.open(openUrl(shownSha), '_blank', 'noopener');
    }
    filesOpen = false;
  }
</script>

<svelte:window onkeydown={onKey} onclick={onWindowClick} />

{#if open && tune}
  <div class="overlay" class:immersive>
    {#if isPractice}
      <!-- Practice: one top bar in normal flow — back arrow, part and recording
           pickers, and the one-line player. Reserves its own height so the score sits
           below it with no overlap. The arrow steps back to the Score view. -->
      <div class="immersive-bar">
        <button class="back" onclick={() => setMode('score')} aria-label="Back to Score view" title="Back to Score view">←</button>
        <PracticePlayer
          {tune}
          partOptions={practicePartOptions}
          selectedPart={current?.sha ?? ''}
          {practicePart}
          onPartChange={setPart}
        />
        {#if hasReadAs}
          <select class="read-as-mini" value={readAsValue} disabled={Boolean(making)} onchange={(e) => chooseReadAs(e.currentTarget.value)} aria-label="Read as">
            <option value="">As written</option>
            {#each readAsOptions as x (x.sha256)}
              <option value={x.to}>For {instName(x.to)}{x.draft ? ' (draft)' : ''}</option>
            {/each}
            {#if readAsToMake.length}
              <optgroup label="Make for another instrument">
                {#each readAsToMake as x (x.to)}
                  <option value={`make:${x.to}`}>For {x.label}</option>
                {/each}
              </optgroup>
            {/if}
          </select>
        {/if}
      </div>
    {:else if !isScore}
      <!-- Perform: minimal chrome — just a floating back arrow (top-left) that
           steps back to the Score view. It floats above the page-tap zones so it
           always wins a tap, on a solid pill so it stays visible over a white
           score page. -->
      <button class="back floating-back" onclick={() => setMode('score')} aria-label="Back to Score view" title="Back to Score view">←</button>
      {#if readAsOptions.length}
        <!-- One tap flips between the part as written and its transposition
             (the first target; today only alto sax → trumpet exists). -->
        <button
          class="floating-read-as"
          onclick={() => setReadAs(readAs ? '' : readAsOptions[0].to)}
          aria-pressed={Boolean(readAs)}
          title={readAs ? 'Show the part as written' : `Show this part for ${instName(readAsOptions[0].to)}`}
        >
          {readAs ? `✓ For ${instName(readAs.to)}` : `Read for ${instName(readAsOptions[0].to)}`}
        </button>
      {/if}
      {#if startNote}
        <!-- Perform keeps no permanent chrome, so the jump announces itself once
             and fades: enough to confirm the viewer landed on the right part
             ("Opened at page 2 — Bb melody") without leaving anything over the
             music for the rest of the tune. -->
        {#key partStart}
          <p class="start-note" role="status">{instLabel} · {startNote}</p>
        {/key}
      {/if}
    {:else}
      <header class="bar">
        <button class="back" onclick={close} aria-label="Back to Collection" title="Back to Collection">←</button>
        <div class="info">
          <h2>{title}</h2>
          <p class="sub">{caption}{startNote ? ` · ${startNote}` : ''}</p>
        </div>
        <!-- Launch the two immersive states. Not a toggle — you step into one and
             the back arrow returns to the Collection. -->
        <div class="mode-launch" role="group" aria-label="Open full-screen mode">
          <button onclick={() => setMode('practice')} title="Full-screen score with a one-line player">✎ Practice</button>
          <button onclick={() => setMode('performance')} title="Full-screen score, no player">▶ Perform</button>
        </div>
      </header>

      <!-- View pickers, always adjacent: Instrument · Part · Format. The Files
           menu (overflow) sits flush right. -->
      <div class="pickers">
        {#if instruments.length}
          <label class="fmt">
            <span class="eyebrow">Instrument</span>
            <select value={instrument} onchange={(e) => setInstrument(e.currentTarget.value)}>
              {#each instruments as inst (inst.slug)}
                <option value={inst.slug}>{instrumentDisplay(inst.label, inst.key)}</option>
              {/each}
            </select>
          </label>
        {/if}
        {#if partOptions.length > 1}
          <label class="fmt">
            <span class="eyebrow">Part</span>
            <select value={current?.sha ?? ''} onchange={(e) => setPart(e.currentTarget.value)}>
              {#each partOptions as o (o.sha)}
                <option value={o.sha}>{o.label}</option>
              {/each}
            </select>
          </label>
        {/if}
        {#if hasReadAs}
          <label class="fmt">
            <span class="eyebrow">Read as</span>
            <select value={readAsValue} disabled={Boolean(making)} onchange={(e) => chooseReadAs(e.currentTarget.value)}>
              <option value="">As written ({instLabel})</option>
              {#each readAsOptions as x (x.sha256)}
                <option value={x.to}>For {instName(x.to)}{x.draft ? ' (draft)' : ''}</option>
              {/each}
              {#if readAsToMake.length}
                <optgroup label="Make for another instrument (about 20 seconds)">
                  {#each readAsToMake as x (x.to)}
                    <option value={`make:${x.to}`}>For {x.label}</option>
                  {/each}
                </optgroup>
              {/if}
            </select>
          </label>
          {#if readAs}
            <!-- The server picks the octave that fits the instrument's range;
                 a player who disagrees moves the whole part. -->
            <div class="octave" role="group" aria-label="Octave of this transposition">
              <button type="button" disabled={Boolean(making)} onclick={() => makeReading(readAs.to, readAs.octave ?? 0)} title="Engrave this transposition again from the song’s current build">Re-engrave</button>
              <button type="button" disabled={Boolean(making) || (readAs.octave ?? 0) <= -2} onclick={() => makeReading(readAs.to, (readAs.octave ?? 0) - 1)} title="Engrave this transposition an octave lower">Octave ↓</button>
              <button type="button" disabled={Boolean(making) || (readAs.octave ?? 0) >= 2} onclick={() => makeReading(readAs.to, (readAs.octave ?? 0) + 1)} title="Engrave this transposition an octave higher">Octave ↑</button>
              {#if readAs.octave}
                <button type="button" disabled={Boolean(making)} onclick={() => makeReading(readAs.to, 0)} title="Back to the octave that best fits the instrument’s range">Best fit</button>
              {/if}
            </div>
          {/if}
        {/if}
        {#if readAsWhy}
          <label class="fmt" title={readAsWhy}>
            <span class="eyebrow">Read as</span>
            <select disabled aria-describedby="read-as-why">
              <option>As written ({instLabel})</option>
            </select>
            <span id="read-as-why" class="read-as-why">{readAsWhy}</span>
          </label>
        {/if}
        <label class="fmt">
          <span class="eyebrow">Format</span>
          <select value={format} onchange={(e) => setFormat(e.currentTarget.value as PrintFormat)}>
            <option value="letter">Letter</option>
            <option value="lyre">Lyre</option>
          </select>
        </label>

        <div class="files">
          <button class="ghost" onclick={() => (filesOpen = !filesOpen)} aria-expanded={filesOpen}>
            Files ⤓
          </button>
          {#if filesOpen}
            <div class="files-pop">
              {#if current}
                <button class="file-action" onclick={print}>🖨 Print / open current PDF</button>
              {/if}
              {#each downloads as d (d.sha + d.label)}
                <div class="file-row">
                  {#if viewableShas.has(d.sha)}
                    <button class="file-view" onclick={() => viewDoc(d.sha)} title="View on screen">{d.label}</button>
                  {:else}
                    <span class="file-name">{d.label}</span>
                  {/if}
                  <a class="file-dl" href={dlUrl(d.sha)} download aria-label={`Download ${d.label}`} title="Download">⤓</a>
                </div>
              {/each}
              {#if downloads.length === 0}
                <span class="dl-empty">Nothing to download.</span>
              {/if}
            </div>
          {/if}
        </div>
      </div>

      <!-- Audio gets its own full-width row. A reference video (if any) sits at
           the right of it as a small thumbnail that opens YouTube in a new tab. -->
      <div class="player-row">
        <PracticePlayer {tune} {practicePart} />
        {#if videoUrl}
          <a class="video-link" href={videoUrl} target="_blank" rel="noopener" title="Open reference video on YouTube">
            {#if videoId}
              <img src={youtubeThumb(videoId)} alt="" width="100" height="56" loading="lazy" />
            {/if}
            <span class="video-play" aria-hidden="true">▶</span>
            <span class="video-cap">Reference video</span>
          </a>
        {/if}
      </div>
    {/if}

    <div class="stage">
      {#if current}
        {#if making}
          <p class="draft-note" role="status">
            Engraving this part for {makingLabel}… about 20 seconds. It is made once, then kept for everyone.
          </p>
        {:else if readAsError}
          <p class="draft-note" role="alert">{readAsError}</p>
        {:else if readAs?.octave && isScore}
          <p class="draft-note">
            Moved {Math.abs(readAs.octave)} octave{Math.abs(readAs.octave) === 1 ? '' : 's'} {readAs.octave > 0 ? 'up' : 'down'} from the best fit for {instName(readAs.to)}; some notes may be outside its usual range.
          </p>
        {/if}
        {#if readAs?.draft && isScore}
          <p class="draft-note">
            Draft: this transposition was read from the band’s PDF by machine. Check it against the part as written.
          </p>
        {/if}
        <PdfPager
          sha={shownSha}
          title={`${title} — ${current.label}${readAsLabel ? ` ${readAsLabel}` : ''}`}
          tap={immersive}
          openHref={openUrl(shownSha)}
          instrument={currentIsPart ? '' : instrument}
          partPages={current.asset?.partPages}
          bind:partStart
        />
      {:else}
        <div class="no-chart">
          <p>No chart for “{title}” in this instrument / format.</p>
          <p class="hint">
            Switch the instrument or format above{audios.length ? ', or play a recording below' : ''}.
          </p>
        </div>
      {/if}
    </div>
  </div>
{/if}

<style>
  .overlay {
    position: fixed;
    inset: 0;
    z-index: 1000;
    background: #202124;
    color: #fffdf7;
    display: flex;
    flex-direction: column;
    overflow: auto;
  }

  /* --- Score view header: [←] [title block] ............ [Practice|Perform] --- */
  .bar {
    display: flex;
    gap: 16px;
    align-items: center;
    padding: 16px 24px 12px;
    border-bottom: 1px solid rgba(255, 253, 247, 0.12);
  }

  .info {
    flex: 1;
    min-width: 0;
  }

  h2 {
    font-size: 1.4rem;
    line-height: 1.2;
  }

  .sub {
    color: #b9b6ac;
    font-size: 0.82rem;
    margin-top: 2px;
  }

  /* Shared control sizing: every button and select on a score surface is 44px. */
  select,
  button {
    min-height: 44px;
    border-radius: 6px;
    font-size: 0.82rem;
    font-weight: 700;
  }

  select {
    border: 1px solid rgba(255, 253, 247, 0.25);
    background: #2c2d31;
    color: #fffdf7;
    padding: 0 10px;
    font-weight: 600;
  }

  button {
    padding: 0 18px;
  }

  .ghost {
    background: transparent;
    color: #fffdf7;
    border: 1px solid rgba(255, 253, 247, 0.35);
  }

  .ghost:hover {
    background: rgba(255, 253, 247, 0.12);
  }

  /* Perform's transient "you are here" note: top-centre, clear of the back arrow
     and above the tap zones, gone after a few seconds. `pointer-events: none` so
     it can never swallow a page tap while it's visible. */
  .start-note {
    position: absolute;
    top: 12px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 11;
    pointer-events: none;
    max-width: min(90%, 520px);
    padding: 8px 16px;
    border-radius: 999px;
    background: rgba(32, 33, 36, 0.92);
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.45);
    color: #fffdf7;
    font-size: 0.9rem;
    text-align: center;
    animation: start-note-fade 4.5s ease-out forwards;
  }

  @keyframes start-note-fade {
    0%,
    72% {
      opacity: 1;
    }
    100% {
      opacity: 0;
    }
  }

  /* Honour a reduced-motion preference by simply not showing the animated note;
     the Score view caption still carries the same text. */
  @media (prefers-reduced-motion: reduce) {
    .start-note {
      animation: none;
      opacity: 0;
    }
  }

  @media print {
    .start-note {
      display: none;
    }
  }

  /* Back arrow — the single, consistent "step out" affordance, top-left on every
     score surface. Always returns to the Collection. */
  .back {
    min-width: 44px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 1.4rem;
    line-height: 1;
    background: rgba(255, 253, 247, 0.12);
    color: #fffdf7;
    border: 1px solid rgba(255, 253, 247, 0.35);
    border-radius: 8px;
    flex: none;
  }

  .back:hover {
    background: rgba(255, 253, 247, 0.22);
  }

  .bar .back {
    align-self: flex-start;
  }

  /* Two launch buttons into the immersive states, as a segmented control. */
  .mode-launch {
    display: inline-flex;
    border: 1px solid rgba(255, 253, 247, 0.25);
    border-radius: 6px;
    overflow: hidden;
    flex: none;
  }

  .mode-launch button {
    border: 0;
    border-radius: 0;
    background: transparent;
    color: #dfddd4;
    padding: 0 16px;
    white-space: nowrap;
  }

  .mode-launch button:hover {
    background: var(--accent);
    color: #fffdf7;
  }

  .mode-launch button + button {
    border-left: 1px solid rgba(255, 253, 247, 0.25);
  }

  /* --- Pickers row: Instrument · Part · Format ............ Files --- */
  .pickers {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 10px;
    padding: 12px 24px;
  }

  .fmt {
    display: inline-flex;
    flex-direction: column;
    gap: 4px;
  }

  .eyebrow {
    font-size: 0.62rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #b9b6ac;
  }

  /* Files menu pushes to the right edge of the pickers row. */
  .files {
    position: relative;
    margin-left: auto;
  }

  .files-pop {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    z-index: 20;
    min-width: 260px;
    max-height: 60vh;
    overflow: auto;
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 8px;
    border-radius: 8px;
    background: #2c2d31;
    border: 1px solid rgba(255, 253, 247, 0.25);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
  }

  /* A Files row: a view target (when the pager can show it) plus a download icon. */
  .file-row {
    display: flex;
    align-items: stretch;
    gap: 4px;
  }

  .file-view,
  .file-name,
  .file-action {
    flex: 1;
    min-height: 40px;
    display: inline-flex;
    align-items: center;
    text-align: left;
    padding: 0 12px;
    border-radius: 6px;
    font-size: 0.82rem;
    font-weight: 600;
    color: #fffdf7;
    background: rgba(255, 253, 247, 0.08);
    border: 1px solid rgba(255, 253, 247, 0.2);
  }

  .file-action {
    margin-bottom: 4px;
    color: #f2d36b;
  }

  .file-view:hover,
  .file-action:hover {
    background: rgba(255, 253, 247, 0.18);
  }

  .file-name {
    background: transparent;
    border-color: transparent;
    color: #dfddd4;
  }

  .file-dl {
    min-width: 44px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 6px;
    text-decoration: none;
    color: #fffdf7;
    background: rgba(255, 253, 247, 0.08);
    border: 1px solid rgba(255, 253, 247, 0.2);
    font-size: 1rem;
  }

  .file-dl:hover {
    background: rgba(255, 253, 247, 0.18);
  }

  .dl-empty {
    color: #b9b6ac;
    font-size: 0.82rem;
    padding: 6px;
  }

  /* Shown in the stage when the song has no chart for the chosen instrument/format. */
  .no-chart {
    margin: auto;
    text-align: center;
    color: #dfddd4;
    padding: 24px;
  }

  .no-chart .hint {
    color: #b9b6ac;
    font-size: 0.85rem;
    margin-top: 8px;
  }

  /* The Score view's player line — compact single row, own full-width band. */
  .player-row {
    padding: 4px 24px 12px;
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }

  /* Reference-video thumbnail in the player row — fixed size so it never grows
     the band; a ▶ overlay marks it as a video and it opens YouTube externally. */
  .video-link {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex: none;
    padding: 3px 10px 3px 3px;
    border-radius: 8px;
    border: 1px solid rgba(255, 253, 247, 0.25);
    background: #2c2d31;
    color: #fffdf7;
    text-decoration: none;
    font-size: 0.78rem;
    font-weight: 600;
  }

  .video-link:hover {
    background: rgba(255, 253, 247, 0.16);
  }

  .video-link img {
    display: block;
    border-radius: 5px;
    object-fit: cover;
  }

  .video-link .video-play {
    position: absolute;
    top: 3px;
    left: 3px;
    width: 100px;
    height: 56px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: #fff;
    font-size: 1.3rem;
    text-shadow: 0 1px 4px rgba(0, 0, 0, 0.9);
  }

  .video-cap {
    white-space: nowrap;
  }

  .stage {
    flex: 1;
    min-height: 0;
    display: flex;
    justify-content: center;
    padding: 8px 24px 24px;
  }

  /* --- Immersive modes (Practice / Perform): the page fills the screen. --- */
  .overlay.immersive {
    overflow: hidden;
  }

  .overlay.immersive .stage {
    padding: 12px;
  }

  /* Practice bar: in normal flow along the top, reserving its height so the score
     sits below with no overlap. Back · part · recording · one-line player. */
  .immersive-bar {
    margin: 12px 12px 0;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 10px;
    padding: 8px 12px;
    border-radius: 10px;
    background: rgba(32, 33, 36, 0.92);
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.45);
  }

  /* Perform: a single floating back arrow (top-left), above the pager's tap
     zones (no z-index) so it wins a tap. A solid dark pill keeps it visible even
     where the white score page reaches the corner. */
  .floating-back {
    position: absolute;
    top: 12px;
    left: 12px;
    z-index: 10;
    background: rgba(32, 33, 36, 0.92);
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.45);
  }

  /* Perform's "read as" toggle sits beside the back arrow, the same pill. */
  .floating-read-as {
    position: absolute;
    top: 12px;
    left: 68px;
    z-index: 10;
    padding: 0 14px;
    color: #fffdf7;
    border: 1px solid rgba(255, 253, 247, 0.35);
    background: rgba(32, 33, 36, 0.92);
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.45);
  }

  .floating-read-as[aria-pressed='true'] {
    background: #8a5a00;
    border-color: #d4a017;
  }

  .octave {
    display: flex;
    gap: 6px;
    align-items: flex-end;
  }
  .octave button {
    min-height: 40px;
    padding: 0 12px;
    border: 1px solid var(--line, #c9c2b4);
    border-radius: 8px;
    background: var(--panel, #fff);
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .octave button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .read-as-why {
    display: block;
    max-width: 22em;
    font-size: 0.75rem;
    color: var(--muted);
  }
  .read-as-mini {
    flex: none;
    max-width: 11rem;
  }

  .draft-note {
    margin: 8px 16px 0;
    padding: 8px 12px;
    border-radius: 6px;
    background: rgba(212, 160, 23, 0.18);
    color: #f5deb3;
    font-size: 0.82rem;
  }

  @media print {
    .bar,
    .pickers,
    .player-row,
    .immersive-bar,
    .floating-back,
    .floating-read-as,
    .draft-note {
      display: none;
    }

    .overlay {
      position: static;
      background: #fff;
    }
  }
</style>
