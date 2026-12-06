<script lang="ts">
  import { fmtUsd } from '$lib/ai-spend';
  import { viewHref } from '$lib/view';

  let { data } = $props();
  const e = $derived(data.entry);
  const from = $derived(`/admin/history/${encodeURIComponent(data.entry.id)}`);
  const GROUPS = [
    ['score', 'Full score'],
    ['part', 'Parts'],
    ['reading', '"Read as" transpositions'],
    ['audio', 'Audio'],
    ['source', 'LilyPond source and MIDI'],
  ] as const;
  const groupOf = (f: { kind: string; readingFor?: string }) => (f.readingFor ? 'reading' : f.kind);
  const kb = (n?: number) => (n == null ? '' : n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
  const duration = (s: number | null) => (s == null ? '' : s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`);
</script>

<svelte:head><title>{e.title} build · MBBB Music</title></svelte:head>

<section class="detail">
  <header>
    <p class="kicker"><a href="/admin/history">Processing history</a></p>
    <h2>{e.title}</h2>
    <p class="body">{e.what}</p>
    <p class="muted">
      {e.when} · {e.by}{#if e.seconds != null}{' · '}{duration(e.seconds)}{/if} · {e.status === 'done' ? `Made ${e.summary}${e.reusedFiles ? `; reused ${e.reusedFiles} unchanged` : ''}` : e.status}
      {#if e.ai}· AI {fmtUsd(e.ai.cost)} for {e.ai.calls} page{e.ai.calls === 1 ? '' : 's'}{/if}
    </p>
    {#if e.error && e.status !== 'done'}<p class="err">{e.error}</p>{/if}
    {#if e.fromBuildRecord}<p class="muted small">From the song’s build record (made before this history began).</p>{/if}
    {#if e.force}<p class="muted small">Full rebuild: every step ran again, even where nothing had changed.</p>{/if}
    {#if e.reused.length}
      <div class="reused">
        <strong>Skipped because their inputs had not changed</strong>
        <ul>
          {#each e.reused as line, i (i)}<li>{line}</li>{/each}
        </ul>
      </div>
    {/if}
    <p><a href={`/library-status/generated-scores/${e.slug}?from=${encodeURIComponent(from)}`}>Open the song’s Generated page</a></p>
  </header>

  {#if data.review.length}
    <div class="panel review">
      <h3>Reading the part PDFs{#if data.review.some((r) => r.aiChanges)}{' '}— what the AI changed{/if}</h3>
      <p class="muted small">
        Readings are as printed: an accidental only where one is printed (n = natural). Bar numbers count from the
        start of the part.
      </p>
      {#each data.review as r, i (i)}
        <details open={(r.aiChanges?.length ?? 0) > 0 && (r.aiChanges?.length ?? 0) <= 12}>
          <summary>
            <strong>{r.part}</strong>
            <span class="muted small">
              {#if r.skipped}skipped{:else if r.failed}could not be read{:else}{r.bars} bars{#if r.aiChanges}{' · '}AI changed {r.aiChanges.length}{/if}{/if}
            </span>
          </summary>
          {#if r.notes.length}
            <ul class="notes">
              {#each r.notes as n, j (j)}<li>{n}</li>{/each}
            </ul>
          {/if}
          {#if r.aiChanges?.length}
            <div class="table-wrap">
              <table class="changes">
                <thead><tr><th>Page</th><th>Bar</th><th>OMR read</th><th>AI wrote</th></tr></thead>
                <tbody>
                  {#each r.aiChanges as c, j (j)}
                    <tr>
                      <td>{c.page}</td>
                      <td>{c.bar ?? '—'}</td>
                      <td><code>{c.omr ?? '(added)'}</code></td>
                      <td><code>{c.ai ?? '(removed)'}</code></td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {/if}
        </details>
      {/each}
    </div>
  {/if}

  {#if data.files.length}
    {#each GROUPS as [key, label] (key)}
      {@const group = data.files.filter((f) => groupOf(f) === key)}
      {#if group.length}
        <div class="panel">
          <h3>{label} <span class="muted">({group.length})</span></h3>
          <ul class="files">
            {#each group as f (f.sha256 + f.name)}
              <li>
                <span class="name">
                  {f.part ?? f.name}{#if f.readingFor}{' '}for {f.readingFor}{/if}{#if f.format}{' · '}{f.format === 'lyre' ? 'Lyre' : 'Letter'}{/if}
                  <span class="muted small">{f.name}{f.size ? ` · ${kb(f.size)}` : ''}{f.reused ? ' · reused (unchanged)' : ''}</span>
                </span>
                <span class="links">
                  {#if /\.mp3$/i.test(f.name)}<a href={`/blob/${f.sha256}`} target="_blank" rel="noopener">Play</a>{/if}
                  {#if /\.pdf$/i.test(f.name)}<a href={viewHref({ sha: f.sha256, title: `${e.title} — ${f.part ?? f.name}`, from })}>View</a>{/if}
                  <a href={`/blob/${f.sha256}?dl=${encodeURIComponent(f.name)}`}>Download</a>
                </span>
              </li>
            {/each}
          </ul>
        </div>
      {/if}
    {/each}
  {:else if e.status === 'done'}
    <p class="panel empty">This build’s file list wasn’t recorded.</p>
  {:else}
    <p class="panel empty">This build made no files.</p>
  {/if}
</section>

<style>
  .detail {
    max-width: 1100px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  h2 {
    font-size: clamp(1.4rem, 3vw, 2rem);
  }
  .reused {
    border-left: 3px solid var(--line);
    padding-left: 10px;
    font-size: 0.9rem;
  }
  .reused ul {
    margin: 4px 0 0;
    padding-left: 18px;
    color: var(--muted);
  }
  h3 {
    font-size: 1rem;
    margin: 4px 0 8px;
  }
  .kicker {
    text-transform: uppercase;
    letter-spacing: 0.06em;
    font-size: 0.72rem;
    font-weight: 800;
  }
  .muted {
    color: var(--muted);
  }
  .small {
    font-size: 0.78rem;
  }
  .err {
    color: #8a2219;
    overflow-wrap: anywhere;
  }
  .panel {
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 10px 18px;
  }
  .empty {
    color: var(--muted);
  }
  .files {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .files li {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 6px 16px;
    padding: 8px 0;
    min-height: 44px;
  }
  .files li + li {
    border-top: 1px solid var(--line);
  }
  .name {
    display: flex;
    flex-direction: column;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .links {
    display: flex;
    gap: 16px;
  }
  .review details {
    padding: 8px 0;
  }
  .review details + details {
    border-top: 1px solid var(--line);
  }
  .review summary {
    cursor: pointer;
    min-height: 32px;
    display: flex;
    gap: 10px;
    align-items: baseline;
    flex-wrap: wrap;
  }
  .notes {
    margin: 6px 0;
    padding-left: 18px;
    font-size: 0.88rem;
    color: var(--muted);
  }
  .table-wrap {
    overflow-x: auto;
  }
  .changes {
    border-collapse: collapse;
    font-size: 0.85rem;
    width: 100%;
  }
  .changes th,
  .changes td {
    text-align: left;
    padding: 4px 8px;
    border-bottom: 1px solid var(--line);
    vertical-align: top;
  }
  .changes code {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
</style>
