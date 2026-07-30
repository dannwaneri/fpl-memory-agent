export interface Env {
  MANAGER_DO: DurableObjectNamespace;
  // Optional override for local testing against a mock FPL server (set via
  // .dev.vars, never committed). Defaults to the real public FPL API.
  FPL_API_BASE?: string;

  // Which LlmClient implementation /advise uses (src/llm-client.ts).
  // Defaults to "qwen". Switching this is the entire provider swap — no
  // code path elsewhere knows or cares which provider is behind it.
  MODEL_PROVIDER?: string;

  // Qwen (DashScope) credentials. Required when MODEL_PROVIDER is unset or
  // "qwen"; no default key — .dev.vars locally, `wrangler secret put` once
  // deployed. Base URL/model overridable so a different DashScope
  // region/model is a config change, not a code change.
  QWEN_API_KEY?: string;
  QWEN_BASE_URL?: string;
  QWEN_MODEL?: string;

  // Anthropic credentials. Required when MODEL_PROVIDER is "anthropic".
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;

  // Per-manager daily cap on POST /advise calls — the first line of
  // defense before the LLM provider's own spend cap is ever hit. Defaults
  // to 20 (src/manager-do.ts) if unset or non-numeric.
  ADVISE_DAILY_LIMIT?: string;
}

// --- Raw FPL public API shapes (only the fields we actually use) ---

export interface BootstrapEvent {
  id: number;
  is_current: boolean;
  is_next: boolean;
  finished: boolean;
}

export interface BootstrapPlayer {
  id: number;
  web_name: string;
  now_cost: number; // tenths of a million, e.g. 55 = £5.5m
  element_type: number; // 1=GK, 2=DEF, 3=MID, 4=FWD
}

export interface BootstrapStatic {
  events: BootstrapEvent[];
  elements: BootstrapPlayer[];
}

export interface Fixture {
  id: number;
  event: number | null;
  team_h: number;
  team_a: number;
  kickoff_time: string | null;
  finished: boolean;
}

export interface Pick {
  element: number;
  position: number;
  multiplier: number;
  is_captain: boolean;
  is_vice_captain: boolean;
}

export interface EntryHistorySnapshot {
  event: number;
  points: number;
  total_points: number;
  rank: number | null;
  overall_rank: number | null;
  bank: number;
  value: number;
  event_transfers: number;
  event_transfers_cost: number;
  points_on_bench: number;
}

export interface PicksResponse {
  active_chip: string | null;
  picks: Pick[];
  entry_history: EntryHistorySnapshot;
}

export interface ChipPlayed {
  name: string;
  event: number;
  time: string;
}

export interface PastSeason {
  season_name: string;
  total_points: number;
  rank: number;
}

export interface HistoryResponse {
  current: EntryHistorySnapshot[];
  past: PastSeason[];
  chips: ChipPlayed[];
}

export interface TransferRecord {
  element_in: number;
  element_in_cost: number;
  element_out: number;
  element_out_cost: number;
  entry: number;
  event: number;
  time: string;
}

// --- What we persist in Durable Object storage ---

export interface SquadPlayer {
  element: number;
  position: number;
  multiplier: number;
  is_captain: boolean;
  is_vice_captain: boolean;
  // Not exposed by the public picks endpoint — only the authenticated
  // /my-team/{id}/ endpoint returns per-player buy/sell price. Left null
  // here; Task 2 (manual entry) or a future auth layer can populate them.
  purchase_price: number | null;
  selling_price: number | null;
}

export interface ChipUsed {
  chip_type: string;
  gameweek_used: number;
}

export interface Budget {
  bank: number;
  team_value: number;
}

export interface SeasonHistory {
  current: EntryHistorySnapshot[];
  past: PastSeason[];
}

export interface Preference {
  statement: string;
  gameweek_stated: number;
}

export interface GameweekLogEntry {
  gameweek: number;
  transfers_in: number[];
  transfers_out: number[];
  captain: number | null;
  points: number | null;
  timestamp: string;
}

export interface StoredManagerState {
  manager_id: string;
  squad: SquadPlayer[];
  budget: Budget;
  active_chip: string | null;
  chips_used: ChipUsed[];
  transfers: TransferRecord[];
  season_history: SeasonHistory;
  last_synced_event: number;
  last_synced_at: string;
}
