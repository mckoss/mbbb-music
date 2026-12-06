// AI spend over the build history (src/lib/server/build-history.ts): what the
// admin-only AI correction pass has cost, for the progress panel and the
// Processing history page. Pure, so it is shared by server and client code.

export interface AiUsage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cost: number;
}

export interface AiSpendSummary {
  /** Calendar month (UTC) of `now`. */
  thisMonth: number;
  last30Days: number;
  allTime: number;
  /** Builds that made at least one AI call. */
  aiBuilds: number;
  calls: number;
}

export const emptyUsage = (): AiUsage => ({ calls: 0, inputTokens: 0, outputTokens: 0, cost: 0 });

export function addUsage(a: AiUsage, b: Partial<AiUsage>): AiUsage {
  return {
    calls: a.calls + (b.calls ?? 0),
    inputTokens: a.inputTokens + (b.inputTokens ?? 0),
    outputTokens: a.outputTokens + (b.outputTokens ?? 0),
    cost: a.cost + (b.cost ?? 0),
  };
}

/** Totals by when each build started; builds with no AI calls don't count. */
export function summarizeAiSpend(entries: { startedAt: number | null; queuedAt: number; aiUsage: AiUsage | null }[], now = Date.now()): AiSpendSummary {
  const d = new Date(now);
  const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const since30 = now - 30 * 24 * 3600 * 1000;
  const out: AiSpendSummary = { thisMonth: 0, last30Days: 0, allTime: 0, aiBuilds: 0, calls: 0 };
  for (const e of entries) {
    const u = e.aiUsage;
    if (!u || !u.calls) continue;
    const at = e.startedAt ?? e.queuedAt;
    out.allTime += u.cost;
    out.calls += u.calls;
    out.aiBuilds += 1;
    if (at >= monthStart) out.thisMonth += u.cost;
    if (at >= since30) out.last30Days += u.cost;
  }
  return out;
}

/** "$0.74" — cents for small sums, never "-$0.00". */
export function fmtUsd(n: number): string {
  return `$${Math.max(0, n).toFixed(2)}`;
}
