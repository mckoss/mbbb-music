<script lang="ts">
  import { fmtUsd } from '$lib/ai-spend';

  let { data } = $props();

  const FILTERS = [
    ['all', 'Everything'],
    ['drive', 'Drive copies'],
    ['lilypond', 'LilyPond builds'],
    ['ai', 'AI builds'],
    ['mix', 'Practice mixes'],
    ['reading', '“Read as” parts'],
    ['origins', 'Origins'],
  ] as const;
  let show = $state<(typeof FILTERS)[number][0]>('all');
  const rows = $derived(
    data.rows.filter((r) => (show === 'all' ? true : show === 'ai' ? Boolean(r.ai) : r.category === show)),
  );
  const duration = (s: number | null) => (s == null ? '' : s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`);
  const STATUS: Record<string, string> = { running: 'Running', done: 'Done', failed: 'Failed', interrupted: 'Interrupted', stopped: 'Stopped' };
  const CATEGORY: Record<string, string> = { drive: 'Drive copy', lilypond: 'LilyPond', origins: 'Origins', mix: 'Practice mix', reading: 'Read as' };
</script>

<svelte:head><title>Processing History · MBBB Music</title></svelte:head>

<section class="history">
  <header>
    <p class="kicker">Admin</p>
    <h2>Processing history</h2>
    <p class="body">
      Every file-processing run, newest first: copying files from Google Drive, engraving PDFs and audio with LilyPond
      (from a MuseScore master, or a draft read from the band's PDFs, with or without the AI pass), practice mixes, and
      recovering file origins. A rebuild redoes only the steps whose inputs changed; each build lists what it skipped. Open a run to see each file. A run cut off by a deploy shows as <em>Interrupted</em>, with whatever AI it
      had already spent.
    </p>
  </header>

  <div class="spend" aria-label="AI spend">
    <div class="stat"><span class="label">AI this month</span><strong>{fmtUsd(data.aiSpend.thisMonth)}</strong></div>
    <div class="stat"><span class="label">Last 30 days</span><strong>{fmtUsd(data.aiSpend.last30Days)}</strong></div>
    <div class="stat"><span class="label">All time</span><strong>{fmtUsd(data.aiSpend.allTime)}</strong></div>
    <div class="stat">
      <span class="label">AI builds · pages</span><strong>{data.aiSpend.aiBuilds} · {data.aiSpend.calls}</strong>
    </div>
  </div>
  <p class="note muted">
    AI spend is the Claude API cost the app computed for each call (list prices); your Anthropic console bill is the
    authority. Builds interrupted before this history began are not counted.
  </p>

  <div class="filters" role="group" aria-label="Show">
    {#each FILTERS as [key, label] (key)}
      <button type="button" class:on={show === key} aria-pressed={show === key} onclick={() => (show = key)}>{label}</button>
    {/each}
  </div>

  {#if rows.length}
    <div class="panel">
      <ul class="runs">
        {#each rows as r (r.key)}
          <li>
            <svelte:element this={r.href ? 'a' : 'div'} class="run" href={r.href ?? undefined}>
              <span class="when">
                <span class="cat {r.category}">{CATEGORY[r.category]}</span>
                <strong>{r.title}</strong>
                <span class="what">{r.what}{r.detail ? ` — ${r.detail}` : ''}</span>
                <span class="muted">{r.when} · {r.by}{#if r.seconds != null}{' · '}{duration(r.seconds)}{/if}</span>
                {#if r.error}<span class="err">{r.error}</span>{/if}
                {#if r.note}<span class="muted small">{r.note}</span>{/if}
                {#if r.reused.length}
                  <span class="reused small">
                    <strong>Skipped — inputs unchanged:</strong>
                    {#each r.reused as line, i (i)}<span class="reused-line">{line}</span>{/each}
                  </span>
                {/if}
              </span>
              <span class="outcome">
                {#if r.ai}
                  <span class="chip ai" title="{r.ai.calls} AI calls · {r.ai.inputTokens.toLocaleString()} input / {r.ai.outputTokens.toLocaleString()} output tokens"
                    >AI {fmtUsd(r.ai.cost)} · {r.ai.calls} page{r.ai.calls === 1 ? '' : 's'}</span
                  >
                {/if}
                <span class="chip {r.status}">{STATUS[r.status] ?? r.status}</span>
              </span>
            </svelte:element>
          </li>
        {/each}
      </ul>
    </div>
  {:else}
    <p class="panel empty">Nothing recorded here yet.</p>
  {/if}
</section>

<style>
  .history {
    max-width: 1100px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  h2 {
    font-size: clamp(1.4rem, 3vw, 2rem);
  }
  .kicker {
    text-transform: uppercase;
    letter-spacing: 0.06em;
    font-size: 0.72rem;
    font-weight: 800;
    color: var(--accent-strong);
  }
  .body,
  .muted {
    color: var(--muted);
  }
  .body {
    max-width: 70ch;
  }
  .note {
    margin-top: -8px;
    font-size: 0.82rem;
  }
  .spend {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 10px;
  }
  .stat {
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .stat .label {
    font-size: 0.75rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
  }
  .stat strong {
    font-size: 1.5rem;
    font-variant-numeric: tabular-nums;
  }
  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .filters button {
    min-height: 40px;
    padding: 6px 14px;
    border-radius: 999px;
    border: 1px solid var(--line);
    background: var(--panel);
    font-weight: 600;
  }
  .filters button.on {
    background: var(--accent, #1f5f8b);
    border-color: transparent;
    color: #fff;
  }
  .panel {
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 8px;
    box-shadow: var(--shadow);
    padding: 8px 18px;
  }
  .empty {
    padding: 16px 18px;
    color: var(--muted);
  }
  .runs {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .runs li + li {
    border-top: 1px solid var(--line);
  }
  .run {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 16px;
    padding: 12px 0;
    min-height: 44px;
    color: inherit;
    text-decoration: none;
  }
  .run:hover strong {
    text-decoration: underline;
  }
  .when {
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: 0.9rem;
    min-width: 0;
  }
  .when .muted {
    font-size: 0.8rem;
  }
  .cat {
    align-self: flex-start;
    font-size: 0.68rem;
    font-weight: 800;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--muted);
  }
  .what {
    font-size: 0.85rem;
  }
  .small {
    font-size: 0.75rem;
  }
  .reused {
    display: flex;
    flex-direction: column;
    gap: 2px;
    color: var(--muted);
    border-left: 3px solid var(--line);
    padding-left: 8px;
  }
  .reused strong {
    color: var(--ink, inherit);
  }
  .err {
    color: #8a2219;
    font-size: 0.8rem;
    overflow-wrap: anywhere;
  }
  .outcome {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    font-size: 0.82rem;
  }
  .chip {
    border-radius: 999px;
    padding: 3px 10px;
    font-weight: 700;
    font-size: 0.78rem;
    border: 1px solid var(--line);
    white-space: nowrap;
  }
  .chip.done {
    background: #e3f2e1;
    color: #1f5f1a;
    border-color: #b9dcb4;
  }
  .chip.ai {
    background: #e4edf8;
    color: #1d4b80;
    border-color: #b8cde8;
  }
  .chip.running {
    background: #efe6f6;
    color: #5b2d80;
    border-color: #d5c1e6;
  }
  .chip.failed {
    background: #f8e3e1;
    color: #8a2219;
    border-color: #e6bab5;
  }
  .chip.stopped,
  .chip.interrupted {
    background: #fbf0d9;
    color: #7a5208;
    border-color: #ecd4a0;
  }
</style>
