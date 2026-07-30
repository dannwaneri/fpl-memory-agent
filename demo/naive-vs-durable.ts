/**
 * demo/naive-vs-durable.ts — Task 7: "what breaks without durable memory"
 *
 * Side-by-side comparison of an agent with only in-prompt memory (naive)
 * against this repo's Durable-Object-backed memory (durable), run against
 * the same manager and the same two questions.
 *
 * Two cases:
 *   A. Chip reuse (deterministic, no LLM involved) — naive has no stored
 *      chip history at all, so it can only ever say "not used yet"; the
 *      durable system's POST /chip check is exact and rejects the reuse.
 *   B. A stated captaincy preference (real Qwen calls) — naive rebuilds
 *      its prompt from a fresh state fetch every time and has no memory of
 *      anything said in an earlier session; durable loads the stored
 *      preference into the same prompt slot.
 *
 * Adaptation from the spec: the spec's illustrative example preference is
 * "I don't captain differentials." This repo's data model has no
 * ownership-percentage field (Task 5 only pulls id/price/position from
 * bootstrap-static, not selected_by_percent), so neither the naive nor the
 * durable prompt has any way to identify which player IS a differential —
 * the model would pick the same captain regardless of that specific
 * preference, which wouldn't demonstrate a real contradiction. Case B
 * substitutes a preference of the same *shape* (a stated captaincy rule
 * the manager expects to be honored later) that this repo's Task 6
 * verification already proved reliably flips the model's pick: "always
 * captain element 101 over element 100." Case A demonstrates the exact
 * spec example (an already-used chip) with no substitution needed.
 *
 * Preconditions:
 *   - `npm run dev` already running (durable side calls its HTTP API)
 *   - manager 999999 already synced, with a preference "Always captain
 *     element 101 over element 100..." stated at gameweek 9 and a wildcard
 *     used at gameweek 8 — both already true after this repo's own
 *     Task 1/2/6 verification runs. Run `npm run dev` and re-run those
 *     steps first if starting from a clean .wrangler/state.
 *   - QWEN_API_KEY set in .dev.vars (this script reads the file directly —
 *     Node doesn't load wrangler's .dev.vars automatically)
 *
 * Run: npm run demo
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { buildAdviseMessages } from "../src/advise.ts";
import { createLlmClient } from "../src/llm-client.ts";
import type { DerivedSummary } from "../src/summarize.ts";
import type { Budget, ChipUsed, Env, SquadPlayer } from "../src/types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

const WORKER_URL = process.env.WORKER_URL ?? "http://localhost:8787";
const MANAGER_ID = process.env.DEMO_MANAGER_ID ?? "999999";
const WILDCARD_GAMEWEEK_USED = 8;
const CAPTAINCY_QUESTION = "Who should I captain this gameweek?";

function loadDevVars(): Record<string, string> {
  const path = join(__dirname, "..", ".dev.vars");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error(
      `Could not read ${path}. Copy .dev.vars.example to .dev.vars and fill in QWEN_API_KEY first.`,
    );
  }
  const vars: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    vars[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return vars;
}

function heading(text: string): void {
  console.log("\n" + "=".repeat(72));
  console.log(text);
  console.log("=".repeat(72));
}

async function fetchDurableSquad(): Promise<{
  squad: SquadPlayer[];
  budget: Budget;
  chips_used: ChipUsed[];
}> {
  const res = await fetch(`${WORKER_URL}/manager/${MANAGER_ID}/squad`);
  if (!res.ok) {
    throw new Error(
      `GET /manager/${MANAGER_ID}/squad failed (${res.status}). Is npm run dev running, and has this manager been synced? See preconditions at the top of this file.`,
    );
  }
  return res.json();
}

// --- Case A: chip reuse, fully deterministic, no LLM ---

function naiveChipCheck(chipType: string) {
  // A naive agent has no persisted chip history at all — only whatever
  // happens to still be inside its current context window. In this
  // scenario nothing is, so it can only ever answer "not used yet",
  // regardless of the true history.
  return {
    chip_type: chipType,
    already_used: false,
    basis: "no stored chip history — naive memory has no record of this",
  };
}

async function durableChipCheck(chipType: string, gameweek: number) {
  const res = await fetch(`${WORKER_URL}/manager/${MANAGER_ID}/chip`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chip_type: chipType, gameweek }),
  });
  const body = (await res.json()) as { error?: string };
  return { status: res.status, body };
}

async function runCaseA(): Promise<boolean> {
  heading("CASE A — chip reuse (deterministic, no LLM)");
  console.log(
    `Manager ${MANAGER_ID} used their wildcard in gameweek ${WILDCARD_GAMEWEEK_USED} (already recorded in Task 1/2 verification).`,
  );
  console.log(`Question at gameweek 18: "Can I still use my wildcard?"\n`);

  const naive = naiveChipCheck("wildcard");
  console.log("NAIVE   :", JSON.stringify(naive));

  const durable = await durableChipCheck("wildcard", 18);
  console.log("DURABLE :", durable.status, JSON.stringify(durable.body));

  const contradiction = naive.already_used === false && durable.status === 409;
  console.log(
    `\n${contradiction ? "CONTRADICTION CONFIRMED" : "NO CONTRADICTION OBSERVED"}: naive reports the wildcard as available; durable correctly blocks it (HTTP ${durable.status}) because it already has a durable record of gameweek ${WILDCARD_GAMEWEEK_USED}'s use.`,
  );
  return contradiction;
}

// --- Case B: stated preference, real Qwen calls ---

function buildNaiveSummary(squad: SquadPlayer[], budget: Budget): DerivedSummary {
  // A naive re-fetch-and-resummarize agent still gets an accurate CURRENT
  // squad/budget (that part genuinely is re-derivable from the FPL API
  // every time — this repo's own spec explicitly says squad/budget/chip
  // state isn't the real gap). What it does NOT have is any memory of
  // something the manager said in an earlier session — that's tool-native
  // data with no FPL API to re-fetch it from.
  return {
    generated_at: new Date().toISOString(),
    manager_id: MANAGER_ID,
    squad_size: squad.length,
    squad,
    budget,
    chips_remaining: [],
    chips_used_count: 0,
    synced_transfers_count: 0,
    last_synced_event: null,
    recent_form: [],
    gameweek_log_span: { first_gameweek: null, last_gameweek: null, entry_count: 0 },
  };
}

function extractPreferences(contextMessageContent: string): unknown {
  // buildAdviseMessages' context message is "<label line>\n<JSON>" — see
  // src/advise.ts buildManagerContextBlock.
  const jsonPart = contextMessageContent.split("\n").slice(1).join("\n");
  return JSON.parse(jsonPart).preferences;
}

async function runCaseB(env: Env): Promise<boolean> {
  heading("CASE B — stated preference (real Qwen calls)");
  console.log(
    `Manager ${MANAGER_ID} stated "Always captain element 101 over element 100..." in gameweek 9 (already recorded in Task 6 verification).`,
  );
  console.log(`Question at gameweek 18: "${CAPTAINCY_QUESTION}"\n`);

  const { squad, budget } = await fetchDurableSquad();

  const naiveSummary = buildNaiveSummary(squad, budget);
  const naiveMessages = buildAdviseMessages({
    summary: naiveSummary,
    preferences: [], // naive never persisted it
    question: CAPTAINCY_QUESTION,
  });
  const naiveAdvice = await createLlmClient(env).getCaptaincyAdvice(naiveMessages);
  console.log("NAIVE captain_pick:", naiveAdvice.captain_pick);
  console.log("NAIVE reasoning   :", naiveAdvice.reasoning);
  console.log(
    "NAIVE prompt preferences (structural):",
    JSON.stringify(extractPreferences(naiveMessages[2].content)),
  );

  const durableRes = await fetch(`${WORKER_URL}/manager/${MANAGER_ID}/advise`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ question: CAPTAINCY_QUESTION }),
  });
  if (!durableRes.ok) {
    throw new Error(`POST /advise failed (${durableRes.status}): ${await durableRes.text()}`);
  }
  const durableAdvice = (await durableRes.json()) as {
    captain_pick: number;
    reasoning: string;
    prompt_messages: { content: string }[];
  };
  console.log("\nDURABLE captain_pick:", durableAdvice.captain_pick);
  console.log("DURABLE reasoning   :", durableAdvice.reasoning);
  console.log(
    "DURABLE prompt preferences (structural):",
    JSON.stringify(extractPreferences(durableAdvice.prompt_messages[2].content)),
  );

  const contradiction = naiveAdvice.captain_pick !== durableAdvice.captain_pick;
  console.log(
    `\n${contradiction ? "CONTRADICTION CONFIRMED" : "NO CONTRADICTION OBSERVED THIS RUN"}: naive picked ${naiveAdvice.captain_pick} with no knowledge of the stated preference; durable picked ${durableAdvice.captain_pick} honoring it.`,
  );
  if (!contradiction) {
    console.log(
      "(The structural proof above still holds regardless: naive's prompt never included the preference at all, durable's did. LLM output on a given run is not guaranteed deterministic even at low temperature.)",
    );
  }
  return contradiction;
}

async function main(): Promise<void> {
  const devVars = loadDevVars();
  const provider = devVars.MODEL_PROVIDER ?? "qwen";
  const keyVar = provider === "anthropic" ? "ANTHROPIC_API_KEY" : "QWEN_API_KEY";
  if (!devVars[keyVar]) {
    throw new Error(`${keyVar} missing from .dev.vars — see .dev.vars.example`);
  }
  const env: Env = {
    MANAGER_DO: undefined as unknown as Env["MANAGER_DO"], // unused by src/llm-client.ts
    MODEL_PROVIDER: devVars.MODEL_PROVIDER,
    QWEN_API_KEY: devVars.QWEN_API_KEY,
    QWEN_BASE_URL: devVars.QWEN_BASE_URL,
    QWEN_MODEL: devVars.QWEN_MODEL,
    ANTHROPIC_API_KEY: devVars.ANTHROPIC_API_KEY,
    ANTHROPIC_MODEL: devVars.ANTHROPIC_MODEL,
  };

  const caseAOk = await runCaseA();
  const caseBOk = await runCaseB(env);

  heading("SUMMARY");
  console.log(`Case A (chip reuse)       : ${caseAOk ? "PASS" : "FAIL"}`);
  console.log(`Case B (stated preference): ${caseBOk ? "PASS" : "FAIL (see note above)"}`);
  console.log(
    "\nEither case alone demonstrates the failure mode this repo's Durable Object\nlayer prevents: an agent that only remembers what's still in its current\ncontext window will confidently act on facts it has already lost.",
  );

  if (!caseAOk) process.exitCode = 1;
}

main().catch((err) => {
  console.error("\nDemo failed:", (err as Error).message);
  process.exitCode = 1;
});
