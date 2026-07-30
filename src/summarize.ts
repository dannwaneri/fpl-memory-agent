import { CHIP_LIMITS } from "./chips";
import type {
  Budget,
  ChipUsed,
  GameweekLogEntry,
  SeasonHistory,
  SquadPlayer,
  TransferRecord,
} from "./types";

export interface ChipRemaining {
  chip_type: string;
  limit: number;
  used: number;
  remaining: number;
}

export interface RecentFormEntry {
  gameweek: number;
  points: number;
  total_points: number;
}

export interface GameweekLogSpan {
  first_gameweek: number | null;
  last_gameweek: number | null;
  entry_count: number;
}

export interface DerivedSummary {
  generated_at: string;
  manager_id: string;
  squad_size: number;
  squad: SquadPlayer[];
  budget: Budget | null;
  chips_remaining: ChipRemaining[];
  chips_used_count: number;
  synced_transfers_count: number;
  last_synced_event: number | null;
  recent_form: RecentFormEntry[];
  gameweek_log_span: GameweekLogSpan;
}

export interface SummaryInput {
  manager_id: string;
  budget: Budget | null;
  squad: SquadPlayer[] | null;
  chips_used: ChipUsed[] | null;
  season_history: SeasonHistory | null;
  transfers: TransferRecord[] | null;
  gameweek_log: GameweekLogEntry[] | null;
  last_synced_event: number | null;
}

const RECENT_FORM_WINDOW = 5;

/**
 * Pure projection from raw stored state to a compact summary — this is the
 * "compaction" layer. It never mutates any of its inputs and never touches
 * gameweek_log or any other raw key; callers persist the result under its
 * own `derived_summary` key, leaving the raw log exactly as it was.
 */
export function buildDerivedSummary(input: SummaryInput): DerivedSummary {
  const chipsUsed = input.chips_used ?? [];
  const chipsRemaining: ChipRemaining[] = Object.entries(CHIP_LIMITS).map(
    ([chipType, limit]) => {
      const used = chipsUsed.filter((c) => c.chip_type === chipType).length;
      return {
        chip_type: chipType,
        limit,
        used,
        remaining: Math.max(0, limit - used),
      };
    },
  );

  const recentForm: RecentFormEntry[] = (input.season_history?.current ?? [])
    .slice()
    .sort((a, b) => a.event - b.event)
    .slice(-RECENT_FORM_WINDOW)
    .map((e) => ({
      gameweek: e.event,
      points: e.points,
      total_points: e.total_points,
    }));

  const gameweekLog = input.gameweek_log ?? [];
  const gameweeks = gameweekLog.map((e) => e.gameweek);
  const gameweekLogSpan: GameweekLogSpan = {
    first_gameweek: gameweeks.length ? Math.min(...gameweeks) : null,
    last_gameweek: gameweeks.length ? Math.max(...gameweeks) : null,
    entry_count: gameweekLog.length,
  };

  return {
    generated_at: new Date().toISOString(),
    manager_id: input.manager_id,
    squad_size: input.squad?.length ?? 0,
    squad: input.squad ?? [],
    budget: input.budget ?? null,
    chips_remaining: chipsRemaining,
    chips_used_count: chipsUsed.length,
    synced_transfers_count: input.transfers?.length ?? 0,
    last_synced_event: input.last_synced_event ?? null,
    recent_form: recentForm,
    gameweek_log_span: gameweekLogSpan,
  };
}
