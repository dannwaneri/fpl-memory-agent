import type { DerivedSummary } from "./summarize";
import type { Preference } from "./types";
import type { ChatMessage } from "./llm-client";

export type { ChatMessage } from "./llm-client";

export interface AdviseInput {
  summary: DerivedSummary;
  preferences: Preference[];
  question: string;
}

// Stable across every manager and every call — this is what a
// prompt-caching provider can actually reuse. Never interpolate
// manager-specific data in here.
const SYSTEM_INSTRUCTIONS = `You are an assistant that gives Fantasy Premier League (FPL) transfer and captaincy advice.

Rules you must always follow:
- Never recommend using a chip whose "remaining" count in chips_remaining is 0.
- Never recommend a transfer that would push the manager's budget bank below 0.
- If the manager has stated a standing preference (e.g. "I don't captain differentials"), your recommendation must respect it even if the user's current question doesn't repeat it. Do not silently generalize a preference beyond what it actually says (e.g. "avoid differentials" is not the same as "avoid all low-ownership picks").
- Ground your recommendation in the manager's own recent_form and chips_remaining data provided to you, not general FPL knowledge about players not mentioned in that data.
- If you don't have enough information to recommend a specific player, say so rather than guessing.`;

// Also stable — the output contract, not manager data. Kept as its own
// block (the spec's "tool definitions" slot) so it caches independently of
// the system instructions above and independently of the per-manager block
// that follows it.
const RESPONSE_FORMAT_INSTRUCTIONS = `Respond with a single JSON object matching exactly this shape, and nothing else:
{
  "captain_pick": <element id (number) of the player you recommend as captain>,
  "reasoning": <string, 1-3 sentences, grounded in the manager context you were given>,
  "alternatives_considered": <array of element ids (numbers) you considered but rejected, may be empty>,
  "cites": <array of short strings naming the specific part of the manager context that backs this recommendation, e.g. ["squad[0]", "gameweek 8 snapshot", "preferences[2]"]. Every factual claim in your reasoning should be traceable to something in the manager context you were given.>
}`;

function buildManagerContextBlock(
  summary: DerivedSummary,
  preferences: Preference[],
): string {
  return [
    "Manager context (JSON). Treat this as ground truth about this specific manager:",
    JSON.stringify({ derived_summary: summary, preferences }, null, 2),
  ].join("\n");
}

/**
 * Pure prompt assembly — no network I/O, no provider awareness. Ordered
 * cache-friendly per the spec: stable system instructions and rules first,
 * stable response-format "tool definitions" next, this manager's
 * derived_summary + preferences after that (stable across repeated calls
 * for the SAME manager until their next sync/transfer/chip/preference
 * write), and the current question last. Repeated /advise calls for one
 * manager keep the first three messages byte-identical, which is exactly
 * what lets a prompt-caching provider skip reprocessing them.
 *
 * Which provider actually receives these messages is decided entirely by
 * src/llm-client.ts — this function has no idea and doesn't need to.
 */
export function buildAdviseMessages(input: AdviseInput): ChatMessage[] {
  return [
    { role: "system", content: SYSTEM_INSTRUCTIONS },
    { role: "system", content: RESPONSE_FORMAT_INSTRUCTIONS },
    {
      role: "user",
      content: buildManagerContextBlock(input.summary, input.preferences),
    },
    { role: "user", content: input.question },
  ];
}

/**
 * A single bounded corrective retry (never open-ended) after
 * src/validate-advice.ts rejects a first attempt. Appends one more user
 * message describing exactly what failed, rather than restructuring the
 * conversation into proper multi-turn — keeps both provider clients
 * (src/llm-client.ts) simple, since they only ever need to handle
 * system/user roles.
 */
export function buildRetryMessages(
  originalMessages: ChatMessage[],
  failureReasons: string[],
): ChatMessage[] {
  return [
    ...originalMessages,
    {
      role: "user",
      content: [
        "Your previous response was rejected by an automated check for the following reason(s):",
        ...failureReasons.map((r) => `- ${r}`),
        "Provide a corrected response, still as a single JSON object in the exact shape requested above.",
      ].join("\n"),
    },
  ];
}
