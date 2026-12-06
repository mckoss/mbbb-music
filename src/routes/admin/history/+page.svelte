<script lang="ts">
  import { fmtUsd } from '$lib/ai-spend';

  let { data } = $props();

  let show = $state<'all' | 'build' | 'ai' | 'sync'>('all');
  const rows = $derived(
    data.rows.filter((r) =>
      show === 'all' ? true : show === 'ai' ? r.type === 'build' && Boolean(r.aiUsage?.calls) : r.type === show,
    ),
  );
  const duration = (s: number | null) => (s == null ? '' : s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`);
  const STATUS: Record<string, string> = { running: 'Running', done: 'Done', failed: 'Failed', interrupted: 'Interrupted' };
</script>

<svelte:head><title>Processing History · MBBB Music</title></svelte:head>

<section class="history">
  <header>
    <p class="kicker">Admin</p>
    <h2>Processing history</h2>
    <p class="body">
      Every file-processing run, newest first: LilyPond builds (from a MuseScore master, or a draft read from the band's
      PDFs, with or without the AI correction pass) and Drive syncs. A build cut off by a deploy shows as
      <em>Interrupted</em>, with whatever AI it had already spent.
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
    authority. Builds before this page existed are not listed.
  </p>

  <div class="filters" role="group" aria-label="Show">
    {#each [['all', 'Everything'], ['build', 'Builds'], ['ai', 'AI builds'], ['sync', 'Drive syncs']] as [key, label] (key)}
      <button type="button" class:on={show === key} aria-pressed={show === key} onclick={() => (show = key as typeof show)}>{label}</button>
    {/each}
  </div>

  {#if rows.length}
    <div class="panel">
      <ul class="runs">
        {#each rows as r (r.type + r.id)}
          <li>
            {#if r.type === 'build'}
              <a class="run" href={`/library-status/generated-scores/${r.slug}?from=/admin/history`}>
                <span class="when">
                  <strong>{r.title}</strong>
                  <span class="muted">{r.what} · {r.when} · {r.by}{#if r.seconds != null}{' · '}{duration(r.seconds)}{/if}</span>
                  {#if r.error && r.status !== 'done'}<span class="err">{r.error}</span>{/if}
                </span>
                <span class="outcome">
                  {#if r.aiUsage?.calls}
                    <span class="chip ai" title="{r.aiUsage.calls} AI calls · {r.aiUsage.inputTokens.toLocaleString()} input / {r.aiUsage.outputTokens.toLocaleString()} output tokens"
                      >AI {fmtUsd(r.aiUsage.cost)} · {r.aiUsage.calls} page{r.aiUsage.calls === 1 ? '' : 's'}</span
                    >
                  {/if}
                  <span class="chip {r.status}">{STATUS[r.status] ?? r.status}</span>
                  {#if r.status === 'done'}<span class="muted">{r.outputs} files</span>{/if}
                </span>
              </a>
            {:else}
              <a class="run" href={`/admin/sync-history/${r.id}`}>
                <span class="when">
                  <strong>Drive sync</strong>
                  <span class="muted">{r.when} · {r.by} · {duration(r.seconds)}{#if r.seen != null}{' · '}{r.seen} files checked{/if}</span>
                  {#if !r.ok && r.error}<span class="err">{r.error}</span>{/if}
                </span>
                <span class="outcome">
                  <span class="chip {r.ok ? 'done' : 'failed'}">{r.ok ? 'Done' : 'Failed'}</span>
                  <span class="muted">{r.changed ? `${r.changed} file${r.changed === 1 ? '' : 's'} changed` : 'No changes'}</span>
                </span>
              </a>
            {/if}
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
  .chip.interrupted {
    background: #fbf0d9;
    color: #7a5208;
    border-color: #ecd4a0;
  }
</style>
