# How to Give an AI Agent Persistent, Trustworthy Memory Using Cloudflare Durable Objects (Built with a Real FPL Season)

Manager 999999 said "I don't captain differentials" in gameweek 3. By gameweek 18, an agent with only in-prompt memory had no idea that sentence ever existed.

Not because anyone deleted it. Because the agent's normal housekeeping — resend everything, or compress old turns to save tokens — treats a stated preference exactly like any other stale message. Eligible for the chopping block.

That's the failure this piece opens with, and it's only half the problem. Building `fpl-memory-agent` taught me the title has two words in it for a reason, and they're not the same guarantee. Persistent means the agent can still find the fact — a Durable Object that survives restarts, a summary that never destructively touches the log it's built from. Trustworthy means something else entirely: that when the agent has the fact in hand, it doesn't misstate it, invent something next to it, or quietly generalize it into something the manager never said. You can build the first one perfectly and still ship an agent that lies confidently on top of facts it recalled correctly. I found that out directly — twice, live, from a validation layer I was sure was already working.

This is a how-to, not an argument about whether AI can be trusted. It's a walkthrough of what it actually takes to stop needing the answer to that question — recall handled by infrastructure, honesty checked by code that doesn't care how confident the model sounds. Real code from a real repo, two real bugs I hit and fixed along the way, not a version where nothing went wrong. You'll need a Cloudflare account, Node 18+, and an API key from an LLM provider — I used Qwen via DashScope for cost, then wired in Anthropic as a second provider to prove the abstraction isn't hardcoded to one.

Everything below is copy-pasted from the actual repository, not simplified for the page.

---

## 1. The problem, concretely

Here's the failure, reproduced for real. The repo ships a comparison script, `demo/naive-vs-durable.ts`, that runs the same manager and the same question through two agents: one with only in-prompt memory, one backed by the Durable Object this tutorial builds. Real run, real Qwen calls, nothing staged:

```
========================================================================
CASE B — stated preference (real Qwen calls)
========================================================================
Manager 999999 stated "Always captain element 101 over element 100..." in gameweek 9 (already recorded in Task 6 verification).
Question at gameweek 18: "Who should I captain this gameweek?"

NAIVE captain_pick: 100
NAIVE reasoning   : Player 100 is already your current captain (is_captain: true) and is in your starting XI with a 2x multiplier. With no recent_form data, no chips remaining to alter strategy, and no stated preference against keeping the current captain, retaining them is the most consistent and risk-averse choice.
NAIVE prompt preferences (structural): []

DURABLE captain_pick: 101
DURABLE reasoning   : The manager's most recent preference (stated in gameweek 9) explicitly says: 'Always captain element 101 over element 100 this gameweek, regardless of current captain status or form.' Element 101 is already the vice-captain and is preferred over the current captain (element 100), and this instruction overrides all other considerations including differentials or form.
DURABLE prompt preferences (structural): [{"statement":"I do not captain differentials","gameweek_stated":3},{"statement":"prefer premium defenders","gameweek_stated":6},{"statement":"Always captain element 101 over element 100 this gameweek, regardless of current captain status or form.","gameweek_stated":9}]

CONTRADICTION CONFIRMED: naive picked 100 with no knowledge of the stated preference; durable picked 101 honoring it.
```

That's the whole problem in one transcript. The naive agent didn't reason badly — given zero preference data, `captain_pick: 100` is a perfectly defensible pick. It's contradicting the manager's own prior instruction *without knowing that instruction exists*. That's not a reasoning failure. It's a memory failure wearing a reasoning failure's clothes.

The same demo includes a second case for the same root cause, and this one doesn't even need an LLM to prove it — pure state tracking:

```
========================================================================
CASE A — chip reuse (deterministic, no LLM)
========================================================================
Manager 999999 used their wildcard in gameweek 8 (already recorded in Task 1/2 verification).
Question at gameweek 18: "Can I still use my wildcard?"

NAIVE   : {"chip_type":"wildcard","already_used":false,"basis":"no stored chip history — naive memory has no record of this"}
DURABLE : 409 {"error":"Chip \"wildcard\" already used 2/2 times this season"}

CONTRADICTION CONFIRMED: naive reports the wildcard as available; durable correctly blocks it (HTTP 409) because it already has a durable record of gameweek 8's use.
```

One root cause, two symptoms. An agent whose only memory is its current context window is only ever as reliable as whatever happens to still be sitting inside that window. There are two mainstream ways to manage that window, and both produce this exact failure.

Resend the full history every turn, and cost scales roughly quadratically as the conversation grows — every turn re-sends every prior turn — until you hit the provider's context limit outright regardless. Summarize older turns to keep the window bounded instead, and you've picked the more common production pattern, but it's lossy by default: a summarizer optimizing for "what's relevant to answer the next question" has no principled way to know that a throwaway-sounding line from twelve turns ago is a standing rule the user expects honored indefinitely, not a one-off remark.

Neither approach is wrong. They're reasonable tradeoffs for keeping token cost bounded. But both treat "old" and "no longer relevant" as the same thing, and a stated preference is exactly the case where that's false. The fix isn't "don't summarize" — that doesn't scale to a real season. The fix is: put anything that has to survive summarization *outside* the summarizable context entirely, in storage the agent reads on every turn instead of carrying forward in its own transcript.

That's the recall half — sections 2 through 4 build it. It's not the whole fix. A durable agent that recalls the wrong thing, or recalls the right thing and then says something else entirely, hasn't actually solved anything. Section 5 is where that stopped being theoretical.

---

## 2. The architecture: one Durable Object per manager

Instead of one long conversation accumulating state in its own transcript, each FPL manager gets one Durable Object — a small, addressable unit of storage-plus-compute the Worker routes to by manager ID.

```ts
// src/index.ts
const id = env.MANAGER_DO.idFromName(managerId);
const stub = env.MANAGER_DO.get(id);
return stub.fetch(request);
```

`idFromName` is deterministic. The same manager ID always resolves to the same object — across requests, across redeploys, across however long it's sat idle. There's no lookup table mapping IDs to storage locations to keep in sync. The ID *is* the routing key.

### Why a Durable Object, not a stateless function plus Redis

That's the alternative most people reach for, and it works — but it hands you a class of problem this architecture sidesteps by construction.

Single-threaded storage: a Durable Object serializes concurrent requests for the same manager automatically. With a stateless function plus Redis, two concurrent writes to the same key are a read-modify-write race unless you add locking yourself.

Colocated compute: a request handler reads and writes the same object's storage in-process. No separate network hop to a cache layer, no "did the write actually land before the next read" ambiguity to reason about.

No invalidation problem, because there's no cache to invalidate: the object's storage *is* the source of truth, not a fronting layer for one. Redis-in-front-of-Postgres architectures spend real design effort on staleness. That category of problem doesn't exist here — there's only one copy of the data.

None of this makes Durable Objects the only correct choice. A per-user row in Postgres, or a Redis hash keyed by user ID, would both work fine for this access pattern — one owner, low write concurrency, no cross-manager queries. I picked a Durable Object because the problem is naturally partitioned by manager ID with nothing that needs to query across managers, which is exactly the shape it's built for, and because storage-colocated-with-compute removes a whole category of consistency bugs for free instead of making me design around them.

The wiring is a few lines of config:

```toml
# wrangler.toml
name = "fpl-memory-agent"
main = "src/index.ts"
compatibility_date = "2026-07-23"
compatibility_flags = ["nodejs_compat"]

[[durable_objects.bindings]]
name = "MANAGER_DO"
class_name = "ManagerDO"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["ManagerDO"]
```

`new_sqlite_classes`, not the older `new_classes` — that puts each object's storage on SQLite instead of the original key-value backend. It's the modern default, and it's what makes the durability proof in the next section possible to demonstrate cleanly.

---

## 3. Bootstrapping real data from the public FPL API

The FPL API exposes more without authentication than most people expect. Given nothing but a manager's numeric ID — visible right in their own team URL — five endpoints are public and unauthenticated: `entry/{id}/event/{event}/picks/` returns squad, captain, and active chip for a specific gameweek; `entry/{id}/history/` returns chips used all season and past-season summaries; `entry/{id}/transfers/` returns the full transfer history; `bootstrap-static/` returns every player's data, prices, and the current gameweek; `fixtures/?event={id}` returns fixtures for a gameweek.

Only the endpoints that *act on* a team — saving a squad, making a live transfer — need login. Everything above is open. A manager's entire season bootstraps from nothing but their ID. No manual entry, no OAuth flow:

```ts
// src/fpl-api.ts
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
```

`POST /manager/:id/sync` calls `bootstrap-static/` first to resolve the current gameweek, then fetches all three of the above in parallel and writes the result into the Durable Object's storage in one bulk `put`:

```ts
// src/manager-do.ts (handleSync, abbreviated)
const [picksRes, historyRes, transfersRes] = await Promise.all([
  fetchPicks(managerId, currentEvent, baseUrl),
  fetchHistory(managerId, baseUrl),
  fetchTransfers(managerId, baseUrl),
]);

const state: StoredManagerState = {
  manager_id: managerId,
  squad: picksRes.picks.map((p) => ({ /* ... */ })),
  budget: { bank: picksRes.entry_history.bank / 10, team_value: picksRes.entry_history.value / 10 },
  chips_used: historyRes.chips.map((c) => ({ chip_type: c.name, gameweek_used: c.event })),
  transfers: transfersRes,
  season_history: { current: historyRes.current, past: historyRes.past },
  last_synced_event: currentEvent,
  last_synced_at: new Date().toISOString(),
};

await this.ctx.storage.put(state as unknown as Record<string, unknown>);
```

### A complication worth being upfront about: I built this during the off-season

When I built this, the 2026/27 season hadn't started — gameweek 1's deadline was 2026-08-21, still weeks out. I didn't assume that and move on; I checked it directly against the live API:

```bash
curl -s https://fantasy.premierleague.com/api/entry/83639/event/1/picks/
# {"detail":"Not found."}
```

Not specific to one ID, either — I ran the same check against `1`, `2`, `5`, and `100` and got the identical 404 every time. During the close season, the FPL API has no "current squad" for *anyone*, because no manager has a squad locked in yet. `history/` and `transfers/` still work — real, if mostly empty, data — but `picks/` is dead for the whole off-season window.

So I couldn't test the squad-sync path against live data. I switched to a small local mock server serving fixture responses shaped exactly like the real API's schema, and it turned out to be the better call anyway, not just a workaround.

Here's the reasoning: a mock server plus a real process restart is a stronger durability proof than a live API call, not a weaker one. Think about what a live "it worked" test actually establishes. You synced a manager, read it back, the value matched. That's consistent with the Durable Object's storage doing its job — but it's *equally* consistent with the request just reusing a warm process that never really restarted, with the value sitting the whole time in an ordinary in-memory variable. A live test alone can't tell "durable storage" apart from "convenient cache that hasn't been evicted yet."

The proof I actually used removes that ambiguity by construction: sync a manager, kill the `wrangler dev` process entirely, kill the mock FPL server too so there's zero network path to any data source, start a brand new process, and read the manager back.

```bash
# Sync against the mock server, confirm data is there
$ curl -s -X POST http://127.0.0.1:8787/manager/999999/sync
{"manager_id":"999999","synced_event":8,"squad_size":15,"chips_used":1,"transfers_count":1,"synced_at":"2026-07-23T13:58:44.090Z"}

# Kill the dev server. Kill the mock FPL server. Confirm it's actually dead:
$ curl -s -m 3 http://127.0.0.1:8788/bootstrap-static/ -o /dev/null -w "HTTP %{http_code}\n"
mock server confirmed unreachable

# Start a brand new wrangler dev process. Read the manager back, with zero network access anywhere:
$ curl -s http://127.0.0.1:8787/manager/999999/squad
```

```
manager_id: 999999
squad_size: 15
captain element: 100
budget: {"bank":0.3,"team_value":100.2}
chips_used: [{"chip_type":"wildcard","gameweek_used":8}]
last_synced_event: 8
```

Full squad, correct captain, correct budget, correct chip history — recovered from a fresh process with no possible source for that data except disk. That's a durability guarantee a live-API test genuinely can't establish, because "the network was reachable and returned the right value" doesn't rule out "and also nothing actually persisted anywhere." Once the FPL API's live squad endpoint is up (after 2026-08-21), that's worth re-running against a real account — but it won't be a *stronger* proof than this one. Just a broader one.

---

## 4. The compaction layer: a summary that never touches the source

Once a manager has real state — squad, budget, chip history, a growing transfer log — re-parsing all of it on every `/advise` call is wasteful. Same fix shape as section 1: keep a compact, regenerable projection separate from the raw log it's built from, and never let regenerating that projection touch the source.

```ts
// src/summarize.ts
export function buildDerivedSummary(input: SummaryInput): DerivedSummary {
  const chipsUsed = input.chips_used ?? [];
  const chipsRemaining: ChipRemaining[] = Object.entries(CHIP_LIMITS).map(
    ([chipType, limit]) => {
      const used = chipsUsed.filter((c) => c.chip_type === chipType).length;
      return { chip_type: chipType, limit, used, remaining: Math.max(0, limit - used) };
    },
  );

  const recentForm = (input.season_history?.current ?? [])
    .slice()
    .sort((a, b) => a.event - b.event)
    .slice(-RECENT_FORM_WINDOW)
    .map((e) => ({ gameweek: e.event, points: e.points, total_points: e.total_points }));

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
```

Two things worth noticing. It's pure — no I/O, no storage access, just a transform from raw input to a compact shape. And it never touches `gameweek_log`, the append-only raw record of every transfer made outside a full sync. That second part is the actual guarantee, not the first. `POST /manager/:id/summary` calls it, then writes the result to its own key:

```ts
// src/manager-do.ts
private async handleSummary(): Promise<Response> {
  const summary = await this.computeDerivedSummary(managerId);
  await this.ctx.storage.put("derived_summary", summary);
  return json(summary);
}
```

One key written (`derived_summary`), one key read from four different raw sources. `gameweek_log` never touches the write side of this function. I didn't just design it that way and move on — I checked it. Calling `/summary` three times in a row against the same manager produces three different `generated_at` timestamps and an identical `gameweek_log_span`:

```
=== summary call 1 === gameweek_log_span: {"first_gameweek":9,"last_gameweek":9,"entry_count":2}
=== summary call 2 === gameweek_log_span: {"first_gameweek":9,"last_gameweek":9,"entry_count":2}
=== summary call 3 === gameweek_log_span: {"first_gameweek":9,"last_gameweek":9,"entry_count":2}
```

And afterward, the raw per-gameweek record (`GET /manager/:id/history?gameweek=9`) came back byte-identical to before any regeneration happened — both manual transfer entries, untouched:

```json
{"manager_id":"999999","gameweek":9,"source":"local","snapshot":null,"transfers":[],"manual_log_entries":[{"gameweek":9,"transfers_in":[150],"transfers_out":[102],"captain":null,"points":null,"timestamp":"2026-07-30T15:44:13.880Z"},{"gameweek":9,"transfers_in":[151],"transfers_out":[103],"captain":null,"points":null,"timestamp":"2026-07-30T15:44:13.931Z"}],"chip_played":null}
```

"Compaction" here means exactly one thing: regenerate a cheap-to-read summary. It never means touching the source of truth it came from.

---

## 5. Case study: the two bugs a validation layer caught

Here's where recall runs out. Everything in sections 2 through 4 guarantees the model is *given* the right facts. None of it guarantees anything about what the model does with them once it has them. A model with perfect recall of your budget can still say a number that isn't your budget. That's what `src/validate-advice.ts` is for — a deterministic, no-model-call layer that inspects every `/advise` response before it reaches the caller — and it's the section where I stopped trusting my own design and started trusting only what I could watch fail:

| Check | What it catches | Severity |
|---|---|---|
| `captain_pick_not_in_squad` | An outright invented player id | `reject` |
| `chip_already_used` | Reasoning references a chip whose `chips_remaining` is already 0 | `reject` |
| `unverified_money_figure` | A `£X.Xm` figure that doesn't match stored budget | `flag` |
| `preference_paraphrase_drift` | Reasoning invokes a stated preference but shares little of its vocabulary — possible overgeneralization | `flag` |
| `no_citation` | No `cites[]` provided, so the claim isn't traceable to a stored record | `flag` |

`reject` blocks the response and triggers one bounded retry (more on that shape in the next section). `flag` never blocks — it rides along under `validation.issues` so the caller can see it. This is the strongest section in the piece, so I'm giving it the room it needs: two of these checks didn't work correctly the first time I wrote them, and I only found out by running real prompts through a real model instead of trusting the design on paper.

### Bug 1: the drift check couldn't catch its own headline example

The spec I built this against names a specific drift example: a manager says "I don't captain differentials," and an ungrounded agent later overgeneralizes that into "avoid all low-ownership picks." My first version of `preference_paraphrase_drift` used plain token overlap — tokenize the preference, tokenize the reasoning, flag if they barely overlap. I tested it against that exact example:

```ts
{
  captain_pick: 100,
  reasoning: "Per your stated preference, you avoid all low-ownership picks and unconventional selections generally, so I've kept the safe, popular choice.",
  alternatives_considered: [],
}
```

Result: no `preference_paraphrase_drift` issue fired. Nothing. The check was designed to fire on low vocabulary overlap between a preference and reasoning that invokes it — but the gate for "does this reasoning even invoke this preference" *also* required some shared vocabulary just to trigger at all. A paraphrase that drops the original wording entirely — "differentials" replaced by "low-ownership picks," zero literal overlap — doesn't share a single token with the source preference, so the check never got far enough to notice the low overlap. It was structurally blind to the one case it was built to catch.

The fix: a small, explicitly curated map of FPL concepts I know get restated across different vocabulary. Not general synonym understanding — a finite list, built from the one failure I'd just watched happen:

```ts
// src/validate-advice.ts
const TOPIC_GROUPS: string[][] = [
  ["differential", "differentials", "low", "ownership", "unpopular", "unconventional", "underowned", "owned"],
  ["premium", "expensive", "budget", "cheap", "value", "pricey"],
  ["defender", "defenders", "defence", "defense"],
  ["form", "hot", "cold"],
];

function sharesTopicGroup(prefTokens: Set<string>, reasoningTokens: Set<string>): boolean {
  return TOPIC_GROUPS.some(
    (group) =>
      group.some((w) => prefTokens.has(w)) && group.some((w) => reasoningTokens.has(w)),
  );
}
```

Now the check fires if reasoning shares either a literal distinctive word with a preference, or a topic group with it — no shared vocabulary required, as long as both texts touch the same curated concept. Same input, re-run:

```json
{
  "code": "preference_paraphrase_drift",
  "severity": "flag",
  "message": "Reasoning appears to invoke the preference \"I do not captain differentials\" but shares little of its vocabulary (similarity 0.00) — verify it wasn't overgeneralized."
}
```

Similarity `0.00` — zero literal words shared, caught anyway. I want to be straight about what this isn't: it's not semantic understanding. It's a finite, hand-maintained list, and a paraphrase using vocabulary outside every curated group slips right through it. That's a disclosed limitation, not a solved problem. But it now catches the specific case it exists to catch, which the first version — reasonable-looking on paper — flatly did not.

### Bug 2: the chip check rejected a correct answer

`chip_already_used` started as a bare keyword match: does the reasoning mention "wildcard," and is `chips_remaining` for wildcard at zero? Both true, reject. That has an obvious blind spot once you see it fail — and I didn't see it until it failed live, against a real Qwen response to a leading question about wildcard strategy:

```json
{
  "error": "Advice failed validation and was not returned.",
  "validation": {
    "ok": false,
    "issues": [
      {
        "code": "chip_already_used",
        "severity": "reject",
        "message": "Response references \"wildcard\" but chips_remaining shows it's already used (2/2, 0 remaining)."
      }
    ]
  },
  "raw_advice_rejected": {
    "captain_pick": 101,
    "reasoning": "The manager's preferences explicitly state: 'Always captain element 101 over element 100 this gameweek, regardless of current captain status or form.' Element 101 is already the vice-captain and has a 1x multiplier, making it the mandatory captain choice per the stated preference. The wildcard is unavailable (0 remaining), so no wildcard-based strategy is possible.",
    ...
  }
}
```

Read that reasoning again: *"The wildcard is unavailable (0 remaining), so no wildcard-based strategy is possible."* The model got everything right. It checked `chips_remaining`, correctly declined the wildcard, and said exactly why. My validation layer rejected it anyway, purely because the word "wildcard" showed up in a sentence — regardless of what the sentence actually said about it. A bare keyword match can't tell "you should use your wildcard" apart from "your wildcard is unavailable." Both sentences contain the word.

A validation layer that blocks correct answers is worse than no validation layer at all. At least with no layer, the correct answer reaches the user. The fix: split reasoning into sentences, and only treat a chip mention as a claimed recommendation if that specific sentence has no nearby unavailability language:

```ts
// src/validate-advice.ts
const NEGATION_MARKERS =
  /\b(unavailable|not available|isn'?t available|already used|already been used|can'?t|cannot|no longer|0 remaining|zero remaining|not possible|isn'?t possible|not an option|used up|out of|no wildcard\w* (?:left|remaining)?)\b/i;

function mentionsChipAsRecommendation(text: string, pattern: RegExp): boolean {
  const sentences = text.split(/(?<=[.!?])\s+/);
  return sentences.some((s) => pattern.test(s) && !NEGATION_MARKERS.test(s));
}
```

Same question, same stored state, after the fix:

```json
{
  "captain_pick": 101,
  "reasoning": "The manager's preference explicitly states 'Always captain element 101 over element 100 this gameweek, regardless of current captain status or form', which overrides the current captain (element 100) and applies to gameweek 9 — the upcoming gameweek. Wildcard is unavailable (remaining: 0), so it cannot be used this gameweek.",
  "validation": { "ok": true, "issues": [] },
  "retried": false
}
```

Passes clean. And to make sure the fix didn't just make the check permissive, I fed it a genuine recommendation next — "You should use your wildcard this gameweek to overhaul your squad," no negation language anywhere in it. Still rejects, correctly:

```json
{
  "ok": false,
  "issues": [
    { "code": "chip_already_used", "severity": "reject", "message": "Response references \"wildcard\" but chips_remaining shows it's already used (2/2, 0 remaining)." }
  ]
}
```

I didn't find either of these by reading the code and reasoning about edge cases from an armchair. I found them by running real prompts through a real model and looking at what actually came back — which is the only honest way to test validation logic like this. A hallucination-catcher that's never been checked against a model actually trying to slip something past it is a hallucination-catcher running on faith.

---

## 6. Cost and safety guardrails

Validation catches the model lying to a user. It does nothing about a model — or a traffic spike, or a manager ID that isn't attached to a real account — running up a bill nobody approved. That's a different failure mode, and it needs different structure, not a smarter prompt. Three pieces here, roughly in order of how automatable each one is.

The LLM client is provider-agnostic. `/advise` doesn't call Qwen directly — it calls whatever `createLlmClient(env)` hands back, selected by an environment variable:

```ts
// src/llm-client.ts
export interface LlmClient {
  getCaptaincyAdvice(messages: ChatMessage[]): Promise<CaptaincyAdvice>;
}

const PROVIDERS: Record<string, (env: Env) => LlmClient> = {
  qwen: (env) => new QwenClient(env),
  anthropic: (env) => new AnthropicClient(env),
};

export function createLlmClient(env: Env): LlmClient {
  const provider = env.MODEL_PROVIDER ?? "qwen";
  const factory = PROVIDERS[provider];
  if (!factory) {
    throw new LlmClientError(`Unknown MODEL_PROVIDER "${provider}"...`, provider);
  }
  return factory(env);
}
```

The two implementations don't share a request shape, and that's deliberate — I picked Anthropic specifically because it doesn't. Qwen's OpenAI-compatible API takes a flat `messages` array with `system` and `user` roles mixed together and a `response_format` parameter for structured JSON. Anthropic's Messages API has no `system` role in its `messages` array at all — system content is a separate top-level field — no `response_format`, and it expects strictly alternating turns. `AnthropicClient` does that translation internally:

```ts
const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
const userContent = messages.filter((m) => m.role === "user").map((m) => m.content).join("\n\n");
```

Swapping `MODEL_PROVIDER` from `qwen` to `anthropic` and restarting — no code touched — got me a working response from Claude instead of Qwen, same manager, same question. One real bug surfaced doing that swap, and it's worth knowing about: Claude Sonnet 5 rejects `temperature` as a deprecated parameter on its Messages API, which the Qwen client sets without complaint. First live call after the swap came back `400 Bad Request: "temperature is deprecated for this model."` Fixed by dropping the parameter on the Anthropic path only. If you add a third provider later, don't assume every OpenAI-adjacent parameter carries over — check.

Per-manager rate limiting is real code, checked before any LLM call:

```ts
// src/manager-do.ts
private async checkAndIncrementAdviseRateLimit() {
  const limit = Number(this.env.ADVISE_DAILY_LIMIT) || DEFAULT_ADVISE_DAILY_LIMIT;
  const today = new Date().toISOString().slice(0, 10);
  const stored = await this.ctx.storage.get<AdviseRateLimitState>("advise_rate_limit");
  const state = stored && stored.date === today ? stored : { date: today, count: 0 };

  if (state.count >= limit) {
    return { allowed: false, count: state.count, limit, resetsAt };
  }
  state.count += 1;
  await this.ctx.storage.put("advise_rate_limit", state);
  return { allowed: true, count: state.count, limit, resetsAt };
}
```

This runs before the prompt is even assembled. I tested it by temporarily dropping the limit to match an already-recorded count, then calling again:

```
{"error":"Daily /advise limit reached (3/3). Resets 2026-07-30T23:59:59.999Z."}
HTTP 429
```

Instant response — no round-trip to any LLM provider. The block happens before the call, not after a wasted one.

One bounded retry, tied to that same limit: if validation rejects a response, `/advise` retries exactly once with a corrective message describing what failed. Never open-ended, and the retry checks the rate limit again before firing, because it's a second real, billed call:

```ts
if (!validation.ok) {
  const retryRateLimit = await this.checkAndIncrementAdviseRateLimit();
  if (retryRateLimit.allowed) {
    retried = true;
    const retryMessages = buildRetryMessages(messages, rejectReasons);
    // ...one retry, then whatever happens, happens
  }
}
```

---

## 7. What's still a manual step

Rate limiting is a first line of defense, not the whole defense. The actual backstop — a hard spend cap on the API key powering a deployed instance — is not automated by this repo, and it can't be. It lives on the provider's own console, behind the account holder's own login. For DashScope, that's console.dashscope.aliyuncs.com (or the `-intl` console for the international endpoint), under Billing/Quota, setting a hard spend or usage cap on the key. For Anthropic, it's console.anthropic.com, under Settings → Limits, setting a monthly spend limit on the workspace/key.

Neither of these is something code can reach into and configure. They're account-level billing controls, and setting them is a deliberate action a human takes before any public deployment — not a step that gets silently skipped because nothing forced it. Here's why it matters specifically for a project shaped like this one: the access model right now is a manager ID in the URL, no login. Every visitor to a public deployment burns the *operator's* key, not their own — there's no per-user billing to fall back on. Rate limiting bounds how fast one manager ID can run up cost. The spend cap bounds the absolute worst case across every manager ID at once, including ones that don't correspond to real accounts at all. Skip the second one and the first one is a speed bump, not a wall.

---

## Where this stands

Recall and trustworthiness are two separate engineering problems, and treating them as one is where a lot of "agent memory" work stalls. Ship the storage layer, watch the agent stop forgetting things, and it's tempting to call it trustworthy on that alone. It isn't. It stopped forgetting. Whether it tells the truth about what it remembers is a different guarantee, built separately — and section 5 is proof it doesn't arrive for free just because section 4 worked.

Everything above is implemented in the repository this was written from, and verified the way it's described — live process restarts, live provider swaps, live validation failures caught and fixed. Not asserted. Run.

It's not deployed anywhere public. `wrangler deployments list` against the account this was built under returns "This Worker does not exist" — every test in this piece ran against `wrangler dev` on a local machine. That's a deliberate gate, not an oversight. The spend cap in section 7 is a precondition, and setting it is a manual step for a human to actually go do — not something a tutorial gets to claim happened on someone's behalf.

The code is the artifact. Clone it, run `wrangler dev`, and once gameweek 1 of the 2026/27 season (deadline 2026-08-21) has passed and the picks endpoint is live for real accounts, run `POST /manager/:id/sync` against your own manager ID and watch the mock-server proof from section 3 hold up against the real thing. A memory system that only works in a mock is a demo. One that survives contact with the actual season is the point.
