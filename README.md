# fpl-memory-agent

Cloudflare Worker + Durable Object that bootstraps an FPL manager's squad,
chip history, and transfer history from the **public** FPL API — no login,
no manual entry.

This repo implements **all 9 tasks** from the FPL Memory Agent spec: DO
scaffold + read-only sync, manual transfer/chip recording, raw
per-gameweek history retrieval, the derived-summary compaction layer,
general live-data caching, preference storage + `/advise`, the
naive-vs-durable demo, the model-agnostic LLM client with per-manager rate
limiting, and the advice-validation/grounding layer.

**Cost note**: `/advise` makes a real, billed call to an LLM provider.
Per-manager daily rate limiting is in place (below), but the **hard spend
cap is a manual step on the provider's own console** — this repo cannot set
that for you. Do not deploy this publicly until you've done it. See
"Spend cap" below.

## Architecture

- One `ManagerDO` Durable Object instance per FPL manager ID (`idFromName`).
- `POST /manager/:id/sync` fetches from the public FPL API and persists the
  result into the DO's durable storage (SQLite-backed, via
  `new_sqlite_classes` migration).
- `GET /manager/:id/squad` reads only from DO storage — it never calls the
  FPL API — so it proves the data survived a restart, not that it re-fetched
  successfully.

No auth: the manager ID in the URL is the only access control. That's
intentional for this task (see spec's Task 1 scope / Assumption 1) — FPL
manager IDs aren't secret, they're visible in shareable league URLs.

### Known limitation

The public `entry/{id}/event/{event}/picks/` endpoint does **not** return
per-player purchase/selling price — that data is only available via the
authenticated `/my-team/{id}/` endpoint. `squad[].purchase_price` and
`selling_price` are persisted as `null` for now. Populating them is out of
scope for Task 1 (would require Task 2's manual-entry path, or adding auth).

## Setup

```bash
npm install
cp .dev.vars.example .dev.vars
```

Then edit `.dev.vars` and fill in a real `QWEN_API_KEY` (DashScope Intl —
https://dashscope-intl.aliyuncs.com/, or the mainland console if that's
where your key is from; adjust `QWEN_BASE_URL` accordingly) — or set
`MODEL_PROVIDER=anthropic` and fill in `ANTHROPIC_API_KEY` instead. See
"Model provider + cost safeguards" below for the full picture, including
the spend-cap step you need to do yourself before ever deploying this.
`.dev.vars` is gitignored — never commit it. `/advise` is the only
endpoint that reads any of this; everything else works without it.

## Local dev — proving durability

Durable Object storage is only persisted across `wrangler dev` restarts if
you point it at a fixed directory with `--persist-to`. The `npm run dev`
script already does this:

```bash
npm run dev
# runs: wrangler dev --persist-to .wrangler/state
```

To actually prove durability (Task 1's acceptance criterion #2):

1. Start the dev server: `npm run dev`
2. Sync a real manager ID (find yours in the URL when viewing your team on
   the FPL site, e.g. `.../entry/1234567/event/1`):
   ```bash
   curl -X POST http://localhost:8787/manager/1234567/sync
   ```
3. Fetch the stored squad:
   ```bash
   curl http://localhost:8787/manager/1234567/squad
   ```
4. Stop the dev server (Ctrl+C) and start it again with the **same**
   `--persist-to` path (`npm run dev` already does this consistently).
5. Repeat step 3 without syncing again — you should get the identical squad
   back, proving it came from durable storage, not an in-memory cache that
   happened to survive because the process never actually restarted.

## Endpoints

### `POST /manager/:id/sync`

Fetches, in order:
1. `bootstrap-static/` — to resolve the current (or next) gameweek/event id.
2. `entry/:id/event/{event}/picks/` — squad + active chip for that gameweek.
3. `entry/:id/history/` — season history + chips used all season.
4. `entry/:id/transfers/` — full transfer history.

...and persists all of it into the DO. Responds with a sync summary, not the
full payload.

```bash
curl -X POST http://localhost:8787/manager/1234567/sync
```

```json
{
  "manager_id": "1234567",
  "synced_event": 1,
  "squad_size": 15,
  "chips_used": 1,
  "transfers_count": 3,
  "synced_at": "2026-07-23T12:00:00.000Z"
}
```

### `GET /manager/:id/squad`

Returns the currently stored squad, budget, active chip, and chip-usage
history — straight from DO storage, no FPL API call.

```bash
curl http://localhost:8787/manager/1234567/squad
```

```json
{
  "manager_id": "1234567",
  "squad": [ { "element": 1, "position": 1, "multiplier": 1, "is_captain": false, "is_vice_captain": false, "purchase_price": null, "selling_price": null } ],
  "budget": { "bank": 0.3, "team_value": 100.2 },
  "active_chip": null,
  "chips_used": [ { "chip_type": "wildcard", "gameweek_used": 8 } ],
  "last_synced_event": 15,
  "last_synced_at": "2026-07-23T12:00:00.000Z"
}
```

Returns `404` if the manager hasn't been synced yet.

### `POST /manager/:id/transfer`

Records a transfer made outside the sync window (or for testing), updating
`budget.bank` and appending to the manager's `gameweek_log`. Requires the
manager to have been synced at least once (needs an existing budget to
update against). Since the public FPL API has no per-player price endpoint
(see Known Limitation above), prices are supplied by the caller in millions
— the same units the app itself shows you.

```bash
curl -X POST http://localhost:8787/manager/1234567/transfer \
  -H "content-type: application/json" \
  -d '{"player_out":102,"player_in":150,"player_out_price":6.5,"player_in_price":6.0,"gameweek":9}'
```

```json
{
  "manager_id": "1234567",
  "budget": { "bank": 0.8, "team_value": 100.2 },
  "gameweek_log_entry": {
    "gameweek": 9,
    "transfers_in": [150],
    "transfers_out": [102],
    "captain": null,
    "points": null,
    "timestamp": "2026-07-30T15:44:13.880Z"
  },
  "gameweek_log_length": 1
}
```

- Returns `400` if the transfer would push `bank` negative.
- `gameweek_log` is append-only: multiple transfers, even in the same
  gameweek, each add a new entry rather than merging into an existing one.
  `captain`/`points` are `null` here — those are populated by sync, not by
  this manual path.

### `POST /manager/:id/chip`

Records manual chip usage. Shares the *same* `chips_used` array that
`/sync` populates, so a chip already used via sync blocks a manual
duplicate and vice versa — one source of truth, not two.

```bash
curl -X POST http://localhost:8787/manager/1234567/chip \
  -H "content-type: application/json" \
  -d '{"chip_type":"wildcard","gameweek":15}'
```

Valid `chip_type` values and their per-season limits: `wildcard` (2),
`freehit` (1), `bboost` (1), `3xc` (1) — matching the `name` strings the FPL
API itself uses in `entry/{id}/history/`'s `chips[]`.

- Returns `409` once a chip's limit is reached (e.g. a 3rd wildcard, or a
  2nd free hit), whether the prior uses came from sync or a manual call.
- Returns `400` for an unrecognized `chip_type`.

### `GET /manager/:id/history?gameweek=N`

Reads the raw, never-compacted record for a single gameweek — no derived
summary sits in front of this. It composes whatever's stored locally for
that gameweek (the per-GW snapshot from `season_history.current`, matching
entries from raw `transfers`, manual `gameweek_log` entries, and whether a
chip was played that week):

```bash
curl "http://localhost:8787/manager/1234567/history?gameweek=8"
```

```json
{
  "manager_id": "1234567",
  "gameweek": 8,
  "source": "local",
  "snapshot": { "event": 8, "points": 62, "bank": 3, "value": 1002, "...": "..." },
  "transfers": [ { "element_in": 150, "element_out": 120, "event": 8, "...": "..." } ],
  "manual_log_entries": [],
  "chip_played": "wildcard"
}
```

If nothing local matches the requested gameweek — e.g. it predates the
manager's first sync — it falls back to fetching that specific event fresh
from the FPL API (`entry/:id/event/:gameweek/picks/`) rather than saying
"no record":

```json
{
  "manager_id": "1234567",
  "gameweek": 3,
  "source": "fpl_api_fallback",
  "active_chip": null,
  "picks": [ "..." ],
  "snapshot": { "event": 3, "points": 48, "...": "..." }
}
```

- The fallback result is **not** written back to storage — this endpoint is
  read-only by design. A future sync (or Task 4's derived-summary work)
  owns writing.
- Returns `400` if `gameweek` is missing or not a positive integer, `404` if
  the manager hasn't been synced yet, and `404`/`502` if nothing is cached
  locally *and* the live fallback also fails (e.g. off-season, as documented
  above).

### `POST /manager/:id/summary`

Regenerates `derived_summary` — a compact projection of the manager's raw
state, meant for cheap injection into a future `/advise` prompt (Task 6+)
instead of re-parsing the full squad/history/log every time. It's a pure
transform (`src/summarize.ts`): reads the raw keys, computes the summary,
writes it back under its own `derived_summary` key, and touches nothing
else — `gameweek_log` in particular is never read-modified-written by this
endpoint, only read.

```bash
curl -X POST http://localhost:8787/manager/1234567/summary
```

```json
{
  "generated_at": "2026-07-30T15:52:21.044Z",
  "manager_id": "1234567",
  "squad_size": 15,
  "squad": [ { "element": 100, "position": 1, "multiplier": 2, "is_captain": true, "is_vice_captain": false, "purchase_price": null, "selling_price": null } ],
  "budget": { "bank": 0.6, "team_value": 100.2 },
  "chips_remaining": [
    { "chip_type": "wildcard", "limit": 2, "used": 2, "remaining": 0 },
    { "chip_type": "freehit", "limit": 1, "used": 1, "remaining": 0 },
    { "chip_type": "bboost", "limit": 1, "used": 0, "remaining": 1 },
    { "chip_type": "3xc", "limit": 1, "used": 0, "remaining": 1 }
  ],
  "chips_used_count": 3,
  "synced_transfers_count": 1,
  "last_synced_event": 8,
  "recent_form": [ { "gameweek": 8, "points": 62, "total_points": 481 } ],
  "gameweek_log_span": { "first_gameweek": 9, "last_gameweek": 9, "entry_count": 2 }
}
```

**Non-destructiveness, verified**: calling this endpoint three times in a
row against the same manager produced identical `gameweek_log_span`
(`entry_count` held at 2 across all three calls — only `generated_at`
changed), and `GET /history?gameweek=8` / `?gameweek=9` (Task 3) returned
byte-identical records afterward. Compaction here means "regenerate a
summary," never "rewrite the source of truth."

Returns `404` if the manager hasn't been synced yet.

### `GET /general`

Current gameweek + player price list from `bootstrap-static`, cached for 5
minutes. Not manager-scoped — no Durable Object involved, since this data
is identical for every manager.

```bash
curl http://localhost:8787/general
```

```json
{
  "current_gameweek": 8,
  "players": [ { "id": 100, "web_name": "Salah", "now_cost": 130, "element_type": 3 } ],
  "fetched_at": "2026-07-30T16:09:52.228Z",
  "stale": false
}
```

### `GET /general/fixtures?event=N`

Fixtures for a gameweek, cached per-event for 5 minutes.

```bash
curl "http://localhost:8787/general/fixtures?event=8"
```

**On an FPL API failure, both endpoints fall back to the last cached
response with `stale: true`** rather than erroring — verified live by
shrinking the TTL to 1.5s, warming the cache, killing the mock FPL server,
and confirming the response still came back with the original data and
`fetched_at`, just flagged `stale: true`. If there's *no* cache to fall
back to (first-ever call, API already down), it returns `502` rather than
fabricating data.

**Known caching limitation**: the cache is a plain module-scope variable in
`src/fpl-api.ts`, not KV or a Durable Object. It lives only for the current
Worker isolate and isn't shared across isolates/colos — a deliberate
tradeoff for a hobby-scale tool that still cuts request volume against the
FPL API's informal rate limits within a warm isolate, without standing up
extra infrastructure to cache data that's meant to go stale in minutes
anyway.

### `POST /manager/:id/preference`

Stores a standing preference. Append-only, same pattern as `gameweek_log` —
a later preference never edits or deletes an earlier one.

```bash
curl -X POST http://localhost:8787/manager/1234567/preference \
  -H "content-type: application/json" \
  -d '{"statement":"I do not captain differentials","gameweek_stated":3}'
```

Returns `404` if the manager hasn't been synced yet, `400` for an empty
statement or missing `gameweek_stated`.

### `POST /manager/:id/advise`

The main agent endpoint. Checks the per-manager daily rate limit first
(below), then loads (or lazily computes) `derived_summary`, loads all
stored `preferences`, assembles a prompt, and calls whichever provider
`src/llm-client.ts` selects (default Qwen `qwen-plus` via DashScope's
OpenAI-compatible endpoint; see "Model provider" below for switching to
Anthropic).

```bash
curl -X POST http://localhost:8787/manager/1234567/advise \
  -H "content-type: application/json" \
  -d '{"question":"Who should I captain this gameweek?"}'
```

```json
{
  "manager_id": "1234567",
  "question": "Who should I captain this gameweek?",
  "captain_pick": 150,
  "reasoning": "Palmer has a strong home fixture and is in the manager's synced squad with no conflicting preference.",
  "alternatives_considered": [100],
  "cites": ["squad[2]"],
  "validation": { "ok": true, "issues": [] },
  "retried": false,
  "rate_limit": { "count": 1, "limit": 20, "resets_at": "2026-07-30T23:59:59.999Z" },
  "prompt_messages": [ "..." ]
}
```

**Prompt is ordered cache-friendly** (`src/advise.ts`, `buildAdviseMessages`
— a pure function, no network I/O, independently testable):
1. Stable system instructions + FPL rules (identical for every manager,
   every call)
2. Stable response-format contract (the spec's "tool definitions" slot —
   also identical for every manager, every call)
3. This manager's `derived_summary` + `preferences` (identical across
   repeated calls for the *same* manager, until their next
   sync/transfer/chip/preference write)
4. The current question (changes every call)

Messages 1–2 are byte-identical across every manager and every request —
that's the part a prompt-caching provider can actually skip reprocessing.
Message 3 is stable per-manager. Only message 4 changes on every single
call. The full `prompt_messages` array is echoed back in the response so
this ordering is directly inspectable, not just asserted in code.

The model is asked for structured JSON (`response_format: json_object`,
`temperature: 0.2`) rather than free-form prose — `captain_pick` is a
player element id, which is what makes it possible to programmatically
prove a stated preference actually changed the recommendation (see below),
and later gives Task 9's validation layer something concrete to check
against stored facts rather than parsing prose.

Returns `404` if unsynced, `400` for a missing/empty `question`, `429` if
the manager's daily `/advise` limit is reached, `502` on a provider API
failure (including a missing API key for whichever provider is selected),
`422` if the response fails validation on both the original attempt and
the one bounded retry (see below).

## Advice validation / grounding layer (Task 9)

Durable memory guarantees the model was *given* the right facts. It does
not stop the model from inventing or misstating something on top of them.
`src/validate-advice.ts` is a deterministic, no-model-call check that runs
on every `/advise` response before it reaches the caller:

| Check | What it catches | Severity |
|---|---|---|
| `captain_pick_not_in_squad` | `captain_pick` isn't an element id in the manager's actual synced squad — an outright invented player | `reject` |
| `chip_already_used` | Reasoning or citations mention a chip (wildcard/free hit/bench boost/triple captain) whose `chips_remaining` is already 0 | `reject` (**AC1**) |
| `alternative_not_in_squad` | Same as above but for `alternatives_considered` | `flag` |
| `unverified_money_figure` | A `£X.Xm` figure in the reasoning doesn't match stored `budget.bank` or `budget.team_value` | `flag` (**AC2**) |
| `preference_paraphrase_drift` | Reasoning appears to invoke a stated preference but shares little of its actual vocabulary — a heuristic proxy for overgeneralization | `flag` (**AC3**) |
| `no_citation` | `cites[]` is missing or empty | `flag` (**AC4**) |

**Found live, and fixed**: `chip_already_used`'s first version was a bare
keyword match — it couldn't distinguish "you should use your wildcard"
from "your wildcard is unavailable, so no wildcard-based strategy is
possible." A real live call produced the second sentence (a *correct*
response, properly declining the used-up chip) and it got rejected anyway,
triggering an unnecessary retry, purely because the word "wildcard"
appeared. Fixed by splitting reasoning into sentences and only treating a
chip mention as a claimed recommendation if that sentence has no nearby
unavailability language ("unavailable", "already used", "0 remaining",
"can't", etc. — `NEGATION_MARKERS` in `src/validate-advice.ts`). Re-ran the
identical live call afterward: correct response now passes
(`validation.ok: true`), and a separate direct check confirms a genuine
"you should use your wildcard" recommendation still rejects as it should.
A check that blocks correct answers is worse than no check at all, so this
was worth fixing immediately rather than shipping with a known false
positive.

**`reject`** issues block the response entirely — see the retry/422 flow
below. **`flag`** issues never block; they're attached to the response
under `validation.issues` so a caller can see them, per the spec's "flagged
for review, not silently returned as-is."

**Honest limitation on `preference_paraphrase_drift`**: this is vocabulary
overlap (Jaccard similarity on tokenized text) plus a small curated
topic-group map (`TOPIC_GROUPS` in `src/validate-advice.ts`), not semantic
understanding. The first version of this check used *only* literal token
overlap — and testing it directly against the spec's own example
("I don't captain differentials" restated as "avoid all low-ownership
picks") showed it silently failed to fire, because that paraphrase shares
**zero** literal words with the original. Pure keyword overlap structurally
cannot catch a paraphrase that drops the source vocabulary entirely. Fixed
by adding a small hand-curated map of FPL concept groups (e.g.
`differential`/`low`/`ownership`/`unconventional`/`underowned` all count as
the same topic) so two texts can be treated as "about the same preference"
with no shared words at all, as long as both touch the same curated group.
Verified directly (`validateAdvice` called with the exact spec example)
now flags it at similarity `0.00`. This is still a finite, hand-maintained
list, not general synonym understanding — a paraphrase using vocabulary
outside every curated group will still be missed, and it can still
false-positive on legitimate overlap (e.g. both preference and reasoning
happening to mention "form"). It's a proxy, and an honestly limited one,
not a semantic drift detector.

### Bounded single retry

If validation rejects the first response, `/advise` retries **exactly
once** — never open-endedly — appending one corrective message
(`buildRetryMessages` in `src/advise.ts`) that states precisely which
check(s) failed, then re-validates the second attempt. Before retrying, it
checks the rate limit again (a retry is a second real, billed LLM call and
must count as one); if the manager is already at their daily limit, the
retry is skipped and the original rejection is returned as-is.

If the retry also fails validation (or the rate limit blocked it), the
endpoint returns `422` with the validation issues, `retried: true/false`,
and the rejected advice itself under `raw_advice_rejected` — clearly
labeled as untrusted, kept for debugging visibility rather than silently
discarded.

```json
{
  "manager_id": "1234567",
  "question": "Should I use my wildcard this gameweek?",
  "error": "Advice failed validation and was not returned.",
  "validation": {
    "ok": false,
    "issues": [
      { "code": "chip_already_used", "severity": "reject", "message": "Response references \"wildcard\" but chips_remaining shows it's already used (2/2, 0 remaining)." }
    ]
  },
  "retried": true,
  "raw_advice_rejected": { "captain_pick": 100, "reasoning": "...", "alternatives_considered": [] },
  "rate_limit": { "count": 4, "limit": 20, "resets_at": "2026-07-30T23:59:59.999Z" }
}
```

## Model provider + cost safeguards (Task 8)

### Switching providers

`src/llm-client.ts` defines an `LlmClient` interface with two
implementations — `QwenClient` (OpenAI-compatible chat completions) and
`AnthropicClient` (the genuinely different-shaped Messages API — separate
`system` field, no `response_format`, strict user/assistant alternation).
Nothing in `src/advise.ts` or `src/manager-do.ts` knows which one is
active; `createLlmClient(env)` picks it from `env.MODEL_PROVIDER`:

```bash
# .dev.vars
MODEL_PROVIDER=qwen        # default
# or
MODEL_PROVIDER=anthropic
ANTHROPIC_API_KEY=sk-ant-...
ANTHROPIC_MODEL=claude-sonnet-5
```

Verified live: with the dev server already running against manager
`999999`, flipping `MODEL_PROVIDER` from `qwen` to `anthropic` in
`.dev.vars` and restarting the dev server (no code change) produced a
working, correctly-shaped `/advise` response from Claude instead of Qwen,
for the same manager and the same question. The two providers didn't
*agree* — Claude actually pushed back on the manager's "always captain 101
over 100" preference as ungrounded, while Qwen followed it — but that's a
real difference in model judgment, not a defect in the swap. The response
JSON shape (`captain_pick`/`reasoning`/`alternatives_considered`) came back
identical either way, which is what AC2 actually requires.

One real bug the swap caught: the initial `AnthropicClient` sent
`temperature: 0.2` like the Qwen client does, and Claude Sonnet 5 rejects
`temperature` as deprecated on its Messages API — a 400 on the very first
live call. Fixed by dropping the field for the Anthropic path (Qwen still
sets it). Worth knowing if you add a third provider: don't assume every
OpenAI-adjacent parameter carries over.

### Per-manager rate limiting

`POST /manager/:id/advise` checks and increments a per-manager daily
counter (`advise_rate_limit`, DO storage, resets at UTC midnight) **before**
building the prompt or calling any provider — a request that's over the
limit costs nothing. Defaults to 20/day; override with `ADVISE_DAILY_LIMIT`
in `.dev.vars`. Once exceeded, every further call that day gets a `429`
with the reset time, and no LLM call is made at all.

### Spend cap — manual, not code

**This is the one safeguard that cannot be automated from this repo.** It
lives on your LLM provider's own console, behind your own login, and this
repo will never attempt to touch it. Set it *before* deploying anywhere
public:

- **DashScope (Qwen)**: console.dashscope.aliyuncs.com (or the
  `-intl` console for the international endpoint) → Billing/Quota → set a
  hard spend or usage cap on the key powering the deployed instance.
- **Anthropic**: console.anthropic.com → Settings → Limits → set a monthly
  spend limit on the workspace/key used here.

Per the spec: the current auth model is a manager ID in the URL with no
login, so every visitor to a public deployment burns *your* key — there's
no per-user billing. Rate limiting above is the first line of defense;
the spend cap is what actually bounds the worst case if it's bypassed or a
single manager's legitimate usage spikes.

## The naive-vs-durable demo (`demo/naive-vs-durable.ts`)

The spec's core pitch, made concrete: run the same manager and the same two
questions through an agent with only in-prompt memory ("naive") and through
this repo's Durable-Object-backed memory ("durable"), and show the naive
one confidently acting on facts it's already lost.

**Adaptation note**: the spec's illustrative preference is "I don't captain
differentials." This repo's data model has no ownership-percentage field
(Task 5 only pulls id/price/position from `bootstrap-static`, not
`selected_by_percent`), so neither prompt could actually identify which
player *is* a differential — the model would pick the same captain
regardless of that specific wording, which wouldn't demonstrate a real
contradiction. Case B below substitutes a preference of the same shape
(a stated captaincy rule expected to hold in a later session) that Task 6's
own verification already proved reliably changes the model's pick. Case A
demonstrates the spec's chip-reuse example exactly, no substitution needed.

```bash
npm run demo
```

Preconditions: `npm run dev` running, and manager `999999` already has a
wildcard recorded at gameweek 8 and the captaincy-override preference
recorded at gameweek 9 (both already true from this repo's own Task 1–6
verification runs — re-run those first against a clean `.wrangler/state`).

Real transcript from this repo's own run:

```
========================================================================
CASE A — chip reuse (deterministic, no LLM)
========================================================================
Manager 999999 used their wildcard in gameweek 8 (already recorded in Task 1/2 verification).
Question at gameweek 18: "Can I still use my wildcard?"

NAIVE   : {"chip_type":"wildcard","already_used":false,"basis":"no stored chip history — naive memory has no record of this"}
DURABLE : 409 {"error":"Chip \"wildcard\" already used 2/2 times this season"}

CONTRADICTION CONFIRMED: naive reports the wildcard as available; durable correctly blocks it (HTTP 409) because it already has a durable record of gameweek 8's use.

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

========================================================================
SUMMARY
========================================================================
Case A (chip reuse)       : PASS
Case B (stated preference): PASS
```

Case A's contradiction is structural and deterministic — it will reproduce
identically every run. Case B involves a real, non-deterministic LLM call;
the script also prints each side's prompt content so the *structural* proof
(naive's prompt never contained the preference at all; durable's did) holds
even on a run where the model happens to make the same pick both ways.

## Deploy

```bash
npm run deploy
```

Remember: no auth is in place, so anyone who knows (or guesses) a manager ID
can trigger a sync against your Worker once deployed. Fine for a personal/
tutorial-scale deployment; revisit before sharing the URL widely (Task 8/9
in the spec cover rate limiting and cost safeguards for the `/advise`
endpoint specifically — this task has no LLM calls at all, so cost exposure
here is limited to FPL API fetch volume).
