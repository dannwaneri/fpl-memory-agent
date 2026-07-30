import type {
  BootstrapPlayer,
  BootstrapStatic,
  Fixture,
  HistoryResponse,
  PicksResponse,
  TransferRecord,
} from "./types";

const DEFAULT_BASE = "https://fantasy.premierleague.com/api";

// The FPL API rejects requests with no User-Agent.
const HEADERS = {
  "User-Agent":
    "fpl-memory-agent/0.1 (+https://github.com/dannwaneri/fpl-memory-agent)",
  Accept: "application/json",
};

export class FplApiError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "FplApiError";
  }
}

async function getJson<T>(url: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { headers: HEADERS });
  } catch (err) {
    throw new FplApiError(
      `Network error fetching ${url}: ${(err as Error).message}`,
    );
  }
  if (!res.ok) {
    throw new FplApiError(
      `FPL API returned ${res.status} ${res.statusText} for ${url}`,
      res.status,
    );
  }
  return res.json<T>();
}

export function fetchBootstrapStatic(
  baseUrl: string = DEFAULT_BASE,
): Promise<BootstrapStatic> {
  return getJson<BootstrapStatic>(`${baseUrl}/bootstrap-static/`);
}

export function fetchPicks(
  managerId: string,
  event: number,
  baseUrl: string = DEFAULT_BASE,
): Promise<PicksResponse> {
  return getJson<PicksResponse>(
    `${baseUrl}/entry/${managerId}/event/${event}/picks/`,
  );
}

export function fetchHistory(
  managerId: string,
  baseUrl: string = DEFAULT_BASE,
): Promise<HistoryResponse> {
  return getJson<HistoryResponse>(`${baseUrl}/entry/${managerId}/history/`);
}

export function fetchTransfers(
  managerId: string,
  baseUrl: string = DEFAULT_BASE,
): Promise<TransferRecord[]> {
  return getJson<TransferRecord[]>(`${baseUrl}/entry/${managerId}/transfers/`);
}

export function fetchFixturesRaw(
  event: number,
  baseUrl: string = DEFAULT_BASE,
): Promise<Fixture[]> {
  return getJson<Fixture[]>(`${baseUrl}/fixtures/?event=${event}`);
}

/** Resolves the gameweek to sync picks for: the live current event, or
 * the next upcoming one if the season hasn't kicked off / is between events. */
export function resolveCurrentEvent(bootstrap: BootstrapStatic): number | null {
  const current = bootstrap.events.find((e) => e.is_current);
  if (current) return current.id;
  const next = bootstrap.events.find((e) => e.is_next);
  if (next) return next.id;
  return null;
}

// --- Short-TTL caching for general (non-manager-specific) data ---
//
// This cache is a plain module-scope variable: it lives only for the
// lifetime of the current Worker isolate and is NOT shared across isolates
// or colos. That's a deliberate, documented tradeoff for a hobby-scale
// tool — it still cuts repeated-request volume against the FPL API's
// informal rate limits within a warm isolate, without standing up a KV
// namespace or DO just to cache data that's supposed to go stale in
// minutes anyway.

const GENERAL_DATA_TTL_MS = 5 * 60 * 1000;
const FIXTURES_TTL_MS = 5 * 60 * 1000;

export interface GeneralData {
  current_gameweek: number | null;
  players: BootstrapPlayer[];
  fetched_at: string;
  stale: boolean;
}

export interface FixturesData {
  event: number;
  fixtures: Fixture[];
  fetched_at: string;
  stale: boolean;
}

let bootstrapCache: { data: BootstrapStatic; fetchedAt: number } | null = null;
const fixturesCache = new Map<number, { data: Fixture[]; fetchedAt: number }>();

function toGeneralData(
  data: BootstrapStatic,
  fetchedAt: number,
  stale: boolean,
): GeneralData {
  return {
    current_gameweek: resolveCurrentEvent(data),
    players: data.elements.map((e) => ({
      id: e.id,
      web_name: e.web_name,
      now_cost: e.now_cost,
      element_type: e.element_type,
    })),
    fetched_at: new Date(fetchedAt).toISOString(),
    stale,
  };
}

/**
 * Current gameweek + player price list, cached for GENERAL_DATA_TTL_MS.
 * On a fetch failure, falls back to the last cached response with
 * `stale: true` rather than erroring — only throws if there's no cache to
 * fall back to at all (e.g. the very first call fails).
 */
export async function getGeneralData(
  baseUrl: string = DEFAULT_BASE,
): Promise<GeneralData> {
  const now = Date.now();
  if (bootstrapCache && now - bootstrapCache.fetchedAt < GENERAL_DATA_TTL_MS) {
    return toGeneralData(bootstrapCache.data, bootstrapCache.fetchedAt, false);
  }
  try {
    const data = await fetchBootstrapStatic(baseUrl);
    bootstrapCache = { data, fetchedAt: now };
    return toGeneralData(data, now, false);
  } catch (err) {
    if (bootstrapCache) {
      return toGeneralData(bootstrapCache.data, bootstrapCache.fetchedAt, true);
    }
    throw err;
  }
}

/**
 * Fixtures for a given gameweek, cached per-event for FIXTURES_TTL_MS, with
 * the same stale-fallback-on-failure behavior as getGeneralData.
 */
export async function getFixtures(
  event: number,
  baseUrl: string = DEFAULT_BASE,
): Promise<FixturesData> {
  const now = Date.now();
  const cached = fixturesCache.get(event);
  if (cached && now - cached.fetchedAt < FIXTURES_TTL_MS) {
    return {
      event,
      fixtures: cached.data,
      fetched_at: new Date(cached.fetchedAt).toISOString(),
      stale: false,
    };
  }
  try {
    const data = await fetchFixturesRaw(event, baseUrl);
    fixturesCache.set(event, { data, fetchedAt: now });
    return {
      event,
      fixtures: data,
      fetched_at: new Date(now).toISOString(),
      stale: false,
    };
  } catch (err) {
    if (cached) {
      return {
        event,
        fixtures: cached.data,
        fetched_at: new Date(cached.fetchedAt).toISOString(),
        stale: true,
      };
    }
    throw err;
  }
}
