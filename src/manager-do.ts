import { DurableObject } from "cloudflare:workers";
import {
  FplApiError,
  fetchBootstrapStatic,
  fetchHistory,
  fetchPicks,
  fetchTransfers,
  resolveCurrentEvent,
} from "./fpl-api";
import { CHIP_LIMITS } from "./chips";
import { buildDerivedSummary } from "./summarize";
import { buildAdviseMessages, buildRetryMessages } from "./advise";
import { createLlmClient, LlmClientError } from "./llm-client";
import { validateAdvice } from "./validate-advice";
import type { CaptaincyAdvice } from "./llm-client";
import type { DerivedSummary } from "./summarize";
import type {
  Budget,
  ChipUsed,
  Env,
  GameweekLogEntry,
  Preference,
  SeasonHistory,
  SquadPlayer,
  StoredManagerState,
  TransferRecord,
} from "./types";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const MANAGER_ID_PATH =
  /^\/manager\/([^/]+)\/(sync|squad|transfer|chip|history|summary|preference|advise)$/;

interface TransferRequestBody {
  player_out: number;
  player_in: number;
  player_out_price: number;
  player_in_price: number;
  gameweek: number;
}

interface ChipRequestBody {
  chip_type: string;
  gameweek: number;
}

interface PreferenceRequestBody {
  statement: string;
  gameweek_stated: number;
}

interface AdviseRequestBody {
  question: string;
}

interface AdviseRateLimitState {
  date: string; // YYYY-MM-DD, UTC
  count: number;
}

const DEFAULT_ADVISE_DAILY_LIMIT = 20;

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

async function parseJsonBody<T>(request: Request): Promise<T | null> {
  try {
    return await request.json<T>();
  } catch {
    return null;
  }
}

export class ManagerDO extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const match = url.pathname.match(MANAGER_ID_PATH);
    if (!match) {
      return json({ error: "Not found" }, 404);
    }
    const [, managerId, action] = match;

    if (action === "sync" && request.method === "POST") {
      return this.handleSync(managerId);
    }
    if (action === "squad" && request.method === "GET") {
      return this.handleGetSquad();
    }
    if (action === "transfer" && request.method === "POST") {
      return this.handleTransfer(request);
    }
    if (action === "chip" && request.method === "POST") {
      return this.handleChip(request);
    }
    if (action === "history" && request.method === "GET") {
      return this.handleHistory(url);
    }
    if (action === "summary" && request.method === "POST") {
      return this.handleSummary();
    }
    if (action === "preference" && request.method === "POST") {
      return this.handlePreference(request);
    }
    if (action === "advise" && request.method === "POST") {
      return this.handleAdvise(request);
    }
    return json({ error: "Method not allowed" }, 405);
  }

  private async handleSync(managerId: string): Promise<Response> {
    const baseUrl = this.env.FPL_API_BASE;

    let currentEvent: number | null;
    try {
      const bootstrap = await fetchBootstrapStatic(baseUrl);
      currentEvent = resolveCurrentEvent(bootstrap);
    } catch (err) {
      return json(
        { error: `Failed to resolve current gameweek: ${(err as Error).message}` },
        err instanceof FplApiError ? 502 : 500,
      );
    }
    if (currentEvent === null) {
      return json({ error: "Could not resolve current gameweek from bootstrap-static" }, 502);
    }

    let picksRes, historyRes, transfersRes;
    try {
      [picksRes, historyRes, transfersRes] = await Promise.all([
        fetchPicks(managerId, currentEvent, baseUrl),
        fetchHistory(managerId, baseUrl),
        fetchTransfers(managerId, baseUrl),
      ]);
    } catch (err) {
      const status = err instanceof FplApiError && err.status === 404 ? 404 : 502;
      return json(
        {
          error: `Failed to fetch data for manager ${managerId}: ${(err as Error).message}`,
        },
        status,
      );
    }

    const squad: SquadPlayer[] = picksRes.picks.map((p) => ({
      element: p.element,
      position: p.position,
      multiplier: p.multiplier,
      is_captain: p.is_captain,
      is_vice_captain: p.is_vice_captain,
      purchase_price: null,
      selling_price: null,
    }));

    const chipsUsed: ChipUsed[] = historyRes.chips.map((c) => ({
      chip_type: c.name,
      gameweek_used: c.event,
    }));

    const budget: Budget = {
      bank: picksRes.entry_history.bank / 10,
      team_value: picksRes.entry_history.value / 10,
    };

    const state: StoredManagerState = {
      manager_id: managerId,
      squad,
      budget,
      active_chip: picksRes.active_chip,
      chips_used: chipsUsed,
      transfers: transfersRes,
      season_history: {
        current: historyRes.current,
        past: historyRes.past,
      },
      last_synced_event: currentEvent,
      last_synced_at: new Date().toISOString(),
    };

    // Bulk write — single durable transaction across all keys.
    await this.ctx.storage.put(state as unknown as Record<string, unknown>);

    return json({
      manager_id: managerId,
      synced_event: currentEvent,
      squad_size: squad.length,
      chips_used: chipsUsed.length,
      transfers_count: transfersRes.length,
      synced_at: state.last_synced_at,
    });
  }

  private async handleGetSquad(): Promise<Response> {
    const managerId = await this.ctx.storage.get<string>("manager_id");
    if (!managerId) {
      return json(
        { error: "No squad synced yet for this manager. POST /manager/:id/sync first." },
        404,
      );
    }

    const [squad, budget, chipsUsed, activeChip, lastSyncedEvent, lastSyncedAt] =
      await Promise.all([
        this.ctx.storage.get<SquadPlayer[]>("squad"),
        this.ctx.storage.get<Budget>("budget"),
        this.ctx.storage.get<ChipUsed[]>("chips_used"),
        this.ctx.storage.get<string | null>("active_chip"),
        this.ctx.storage.get<number>("last_synced_event"),
        this.ctx.storage.get<string>("last_synced_at"),
      ]);

    return json({
      manager_id: managerId,
      squad,
      budget,
      active_chip: activeChip,
      chips_used: chipsUsed,
      last_synced_event: lastSyncedEvent,
      last_synced_at: lastSyncedAt,
    });
  }

  private async handleTransfer(request: Request): Promise<Response> {
    const managerId = await this.ctx.storage.get<string>("manager_id");
    if (!managerId) {
      return json(
        { error: "No manager state found. POST /manager/:id/sync first." },
        404,
      );
    }

    const body = await parseJsonBody<TransferRequestBody>(request);
    if (
      !body ||
      !isFiniteNumber(body.player_out) ||
      !isFiniteNumber(body.player_in) ||
      !isFiniteNumber(body.player_out_price) ||
      !isFiniteNumber(body.player_in_price) ||
      !isFiniteNumber(body.gameweek)
    ) {
      return json(
        {
          error:
            "Body must include numeric player_out, player_in, player_out_price, player_in_price, gameweek",
        },
        400,
      );
    }

    const budget = await this.ctx.storage.get<Budget>("budget");
    if (!budget) {
      return json({ error: "No budget on record for this manager" }, 404);
    }

    const newBank = round2(
      budget.bank + body.player_out_price - body.player_in_price,
    );
    if (newBank < 0) {
      return json(
        {
          error: `Transfer would overspend bank: ${budget.bank} + ${body.player_out_price} - ${body.player_in_price} = ${newBank}`,
        },
        400,
      );
    }

    const updatedBudget: Budget = { ...budget, bank: newBank };
    const gameweekLog =
      (await this.ctx.storage.get<GameweekLogEntry[]>("gameweek_log")) ?? [];

    const entry: GameweekLogEntry = {
      gameweek: body.gameweek,
      transfers_in: [body.player_in],
      transfers_out: [body.player_out],
      captain: null,
      points: null,
      timestamp: new Date().toISOString(),
    };

    // Append-only: gameweek_log is never rewritten in place, only grown.
    const updatedLog = [...gameweekLog, entry];

    await this.ctx.storage.put({
      budget: updatedBudget,
      gameweek_log: updatedLog,
    });

    return json({
      manager_id: managerId,
      budget: updatedBudget,
      gameweek_log_entry: entry,
      gameweek_log_length: updatedLog.length,
    });
  }

  private async handleChip(request: Request): Promise<Response> {
    const managerId = await this.ctx.storage.get<string>("manager_id");
    if (!managerId) {
      return json(
        { error: "No manager state found. POST /manager/:id/sync first." },
        404,
      );
    }

    const body = await parseJsonBody<ChipRequestBody>(request);
    if (
      !body ||
      typeof body.chip_type !== "string" ||
      !isFiniteNumber(body.gameweek)
    ) {
      return json(
        { error: "Body must include chip_type (string) and gameweek (number)" },
        400,
      );
    }

    const limit = CHIP_LIMITS[body.chip_type];
    if (limit === undefined) {
      return json(
        {
          error: `Unknown chip_type "${body.chip_type}". Valid values: ${Object.keys(CHIP_LIMITS).join(", ")}`,
        },
        400,
      );
    }

    const chipsUsed =
      (await this.ctx.storage.get<ChipUsed[]>("chips_used")) ?? [];
    const usesSoFar = chipsUsed.filter(
      (c) => c.chip_type === body.chip_type,
    ).length;

    if (usesSoFar >= limit) {
      return json(
        {
          error: `Chip "${body.chip_type}" already used ${usesSoFar}/${limit} times this season`,
        },
        409,
      );
    }

    const updated: ChipUsed[] = [
      ...chipsUsed,
      { chip_type: body.chip_type, gameweek_used: body.gameweek },
    ];
    await this.ctx.storage.put("chips_used", updated);

    return json({
      manager_id: managerId,
      chip_type: body.chip_type,
      gameweek_used: body.gameweek,
      chips_used: updated,
    });
  }

  private async handleHistory(url: URL): Promise<Response> {
    const managerId = await this.ctx.storage.get<string>("manager_id");
    if (!managerId) {
      return json(
        { error: "No manager state found. POST /manager/:id/sync first." },
        404,
      );
    }

    const gwParam = url.searchParams.get("gameweek");
    const gameweek = gwParam === null ? NaN : Number(gwParam);
    if (!Number.isInteger(gameweek) || gameweek < 1) {
      return json(
        { error: "Query param gameweek must be a positive integer" },
        400,
      );
    }

    const [seasonHistory, transfers, gameweekLog, chipsUsed] =
      await Promise.all([
        this.ctx.storage.get<SeasonHistory>("season_history"),
        this.ctx.storage.get<TransferRecord[]>("transfers"),
        this.ctx.storage.get<GameweekLogEntry[]>("gameweek_log"),
        this.ctx.storage.get<ChipUsed[]>("chips_used"),
      ]);

    const snapshot =
      seasonHistory?.current.find((e) => e.event === gameweek) ?? null;
    const matchingTransfers =
      transfers?.filter((t) => t.event === gameweek) ?? [];
    const manualLogEntries =
      gameweekLog?.filter((e) => e.gameweek === gameweek) ?? [];
    const chipPlayed =
      chipsUsed?.find((c) => c.gameweek_used === gameweek)?.chip_type ?? null;

    const hasLocalData =
      snapshot !== null ||
      matchingTransfers.length > 0 ||
      manualLogEntries.length > 0 ||
      chipPlayed !== null;

    if (hasLocalData) {
      return json({
        manager_id: managerId,
        gameweek,
        source: "local",
        snapshot,
        transfers: matchingTransfers,
        manual_log_entries: manualLogEntries,
        chip_played: chipPlayed,
      });
    }

    // Nothing cached for this gameweek locally (e.g. it predates the
    // manager's first sync) — fall back to the FPL API's own history for
    // that specific event rather than claiming "no record".
    try {
      const picks = await fetchPicks(managerId, gameweek, this.env.FPL_API_BASE);
      return json({
        manager_id: managerId,
        gameweek,
        source: "fpl_api_fallback",
        active_chip: picks.active_chip,
        picks: picks.picks,
        snapshot: picks.entry_history,
      });
    } catch (err) {
      const status = err instanceof FplApiError && err.status === 404 ? 404 : 502;
      return json(
        {
          error: `No local record for gameweek ${gameweek}, and FPL API fallback failed: ${(err as Error).message}`,
        },
        status,
      );
    }
  }

  // Shared by handleSummary (which always recomputes + persists) and
  // handleAdvise (which prefers the cached copy, only computing if none
  // exists yet). Reads raw keys, never writes — pure w.r.t. storage.
  private async computeDerivedSummary(managerId: string): Promise<DerivedSummary> {
    const [budget, squad, chipsUsed, seasonHistory, transfers, gameweekLog, lastSyncedEvent] =
      await Promise.all([
        this.ctx.storage.get<Budget>("budget"),
        this.ctx.storage.get<SquadPlayer[]>("squad"),
        this.ctx.storage.get<ChipUsed[]>("chips_used"),
        this.ctx.storage.get<SeasonHistory>("season_history"),
        this.ctx.storage.get<TransferRecord[]>("transfers"),
        this.ctx.storage.get<GameweekLogEntry[]>("gameweek_log"),
        this.ctx.storage.get<number>("last_synced_event"),
      ]);

    return buildDerivedSummary({
      manager_id: managerId,
      budget: budget ?? null,
      squad: squad ?? null,
      chips_used: chipsUsed ?? null,
      season_history: seasonHistory ?? null,
      transfers: transfers ?? null,
      gameweek_log: gameweekLog ?? null,
      last_synced_event: lastSyncedEvent ?? null,
    });
  }

  private async handleSummary(): Promise<Response> {
    const managerId = await this.ctx.storage.get<string>("manager_id");
    if (!managerId) {
      return json(
        { error: "No manager state found. POST /manager/:id/sync first." },
        404,
      );
    }

    // Pure transform — reads raw keys, writes only derived_summary. Never
    // touches gameweek_log or any other raw key, so it can be called as
    // many times as we like without the raw log ever shrinking.
    const summary = await this.computeDerivedSummary(managerId);
    await this.ctx.storage.put("derived_summary", summary);

    return json(summary);
  }

  private async handlePreference(request: Request): Promise<Response> {
    const managerId = await this.ctx.storage.get<string>("manager_id");
    if (!managerId) {
      return json(
        { error: "No manager state found. POST /manager/:id/sync first." },
        404,
      );
    }

    const body = await parseJsonBody<PreferenceRequestBody>(request);
    if (
      !body ||
      typeof body.statement !== "string" ||
      body.statement.trim().length === 0 ||
      !isFiniteNumber(body.gameweek_stated)
    ) {
      return json(
        {
          error:
            "Body must include a non-empty string statement and numeric gameweek_stated",
        },
        400,
      );
    }

    const preferences =
      (await this.ctx.storage.get<Preference[]>("preferences")) ?? [];

    const entry: Preference = {
      statement: body.statement.trim(),
      gameweek_stated: body.gameweek_stated,
    };

    // Append-only, same as gameweek_log — a later preference never edits or
    // removes an earlier one. If a manager's stance genuinely changes, the
    // newer statement is what /advise's prompt-building should weight, but
    // the old one stays in the record rather than being erased.
    const updated = [...preferences, entry];
    await this.ctx.storage.put("preferences", updated);

    return json({
      manager_id: managerId,
      preference: entry,
      preferences: updated,
    });
  }

  // First line of defense before the LLM (and its spend cap) is ever
  // touched: a hard per-manager daily cap on /advise calls. Checked and
  // incremented atomically before any prompt is built or provider is
  // called, so a blocked request costs nothing.
  private async checkAndIncrementAdviseRateLimit(): Promise<{
    allowed: boolean;
    count: number;
    limit: number;
    resetsAt: string;
  }> {
    const limit = Number(this.env.ADVISE_DAILY_LIMIT) || DEFAULT_ADVISE_DAILY_LIMIT;
    const today = new Date().toISOString().slice(0, 10);
    const resetsAt = `${today}T23:59:59.999Z`;

    const stored = await this.ctx.storage.get<AdviseRateLimitState>("advise_rate_limit");
    const state: AdviseRateLimitState =
      stored && stored.date === today ? stored : { date: today, count: 0 };

    if (state.count >= limit) {
      return { allowed: false, count: state.count, limit, resetsAt };
    }

    state.count += 1;
    await this.ctx.storage.put("advise_rate_limit", state);
    return { allowed: true, count: state.count, limit, resetsAt };
  }

  private async handleAdvise(request: Request): Promise<Response> {
    const managerId = await this.ctx.storage.get<string>("manager_id");
    if (!managerId) {
      return json(
        { error: "No manager state found. POST /manager/:id/sync first." },
        404,
      );
    }

    const body = await parseJsonBody<AdviseRequestBody>(request);
    if (!body || typeof body.question !== "string" || body.question.trim().length === 0) {
      return json({ error: "Body must include a non-empty string question" }, 400);
    }

    const rateLimit = await this.checkAndIncrementAdviseRateLimit();
    if (!rateLimit.allowed) {
      return json(
        {
          error: `Daily /advise limit reached (${rateLimit.count}/${rateLimit.limit}). Resets ${rateLimit.resetsAt}.`,
        },
        429,
      );
    }

    // Prefer the cached derived_summary (that's the whole point of Task
    // 4's compaction layer) — only compute fresh if nothing's cached yet.
    let summary = await this.ctx.storage.get<DerivedSummary>("derived_summary");
    if (!summary) {
      summary = await this.computeDerivedSummary(managerId);
      await this.ctx.storage.put("derived_summary", summary);
    }

    const preferences =
      (await this.ctx.storage.get<Preference[]>("preferences")) ?? [];

    const messages = buildAdviseMessages({
      summary,
      preferences,
      question: body.question.trim(),
    });

    const client = createLlmClient(this.env);
    let advice: CaptaincyAdvice;
    try {
      advice = await client.getCaptaincyAdvice(messages);
    } catch (err) {
      return json(
        { error: `Failed to get advice: ${(err as Error).message}` },
        err instanceof LlmClientError ? 502 : 500,
      );
    }

    let validation = validateAdvice(advice, { summary, preferences });
    let finalMessages = messages;
    let retried = false;

    // Bounded single retry — never open-ended. A reject-level validation
    // failure means the model invented or misstated something on top of
    // facts it was actually given; one corrective nudge is worth trying,
    // but if that also fails we say so rather than looping or silently
    // returning something known to be wrong.
    if (!validation.ok) {
      const rejectReasons = validation.issues
        .filter((i) => i.severity === "reject")
        .map((i) => i.message);

      const retryRateLimit = await this.checkAndIncrementAdviseRateLimit();
      if (retryRateLimit.allowed) {
        retried = true;
        const retryMessages = buildRetryMessages(messages, rejectReasons);
        try {
          const retryAdvice = await client.getCaptaincyAdvice(retryMessages);
          advice = retryAdvice;
          validation = validateAdvice(retryAdvice, { summary, preferences });
          finalMessages = retryMessages;
        } catch {
          // Retry call itself failed (network/parse) — fall through with
          // the original rejection intact rather than throwing it away.
        }
      }
    }

    if (!validation.ok) {
      return json(
        {
          manager_id: managerId,
          question: body.question.trim(),
          error: "Advice failed validation and was not returned.",
          validation,
          retried,
          raw_advice_rejected: advice,
          rate_limit: { count: rateLimit.count, limit: rateLimit.limit, resets_at: rateLimit.resetsAt },
        },
        422,
      );
    }

    return json({
      manager_id: managerId,
      question: body.question.trim(),
      ...advice,
      validation,
      retried,
      rate_limit: { count: rateLimit.count, limit: rateLimit.limit, resets_at: rateLimit.resetsAt },
      prompt_messages: finalMessages,
    });
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
