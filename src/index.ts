import { FplApiError, getFixtures, getGeneralData } from "./fpl-api";
import type { Env } from "./types";

export { ManagerDO } from "./manager-do";

const MANAGER_ROUTE =
  /^\/manager\/([^/]+)\/(sync|squad|transfer|chip|history|summary|preference|advise)$/;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const ROUTES = [
  "GET  /",
  "GET  /general",
  "GET  /general/fixtures?event=N",
  "POST /manager/:id/sync",
  "GET  /manager/:id/squad",
  "POST /manager/:id/transfer",
  "POST /manager/:id/chip",
  "GET  /manager/:id/history?gameweek=N",
  "POST /manager/:id/summary",
  "POST /manager/:id/preference",
  "POST /manager/:id/advise",
];

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/" && request.method === "GET") {
      return json({
        service: "fpl-memory-agent",
        status: "ok",
        routes: ROUTES,
      });
    }

    // General (non-manager-specific) FPL data — live prices/fixtures with
    // short-TTL caching. No Durable Object involved: this data is the same
    // for every manager, so there's nothing per-manager to key it on.
    if (url.pathname === "/general" && request.method === "GET") {
      try {
        return json(await getGeneralData(env.FPL_API_BASE));
      } catch (err) {
        return json(
          { error: `Failed to fetch general FPL data: ${(err as Error).message}` },
          err instanceof FplApiError ? 502 : 500,
        );
      }
    }

    if (url.pathname === "/general/fixtures" && request.method === "GET") {
      const eventParam = url.searchParams.get("event");
      const event = eventParam === null ? NaN : Number(eventParam);
      if (!Number.isInteger(event) || event < 1) {
        return json({ error: "Query param event must be a positive integer" }, 400);
      }
      try {
        return json(await getFixtures(event, env.FPL_API_BASE));
      } catch (err) {
        return json(
          { error: `Failed to fetch fixtures: ${(err as Error).message}` },
          err instanceof FplApiError ? 502 : 500,
        );
      }
    }

    const match = url.pathname.match(MANAGER_ROUTE);
    if (!match) {
      return json({ error: "Not found" }, 404);
    }

    const [, managerId] = match;
    if (!/^\d+$/.test(managerId)) {
      return json({ error: "manager id must be numeric" }, 400);
    }

    // One DO instance per manager ID — idFromName gives a stable, durable
    // identity across restarts/redeploys for the same manager.
    const id = env.MANAGER_DO.idFromName(managerId);
    const stub = env.MANAGER_DO.get(id);
    return stub.fetch(request);
  },
} satisfies ExportedHandler<Env>;
