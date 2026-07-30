import type { CaptaincyAdvice } from "./llm-client";
import type { DerivedSummary } from "./summarize";
import type { Preference } from "./types";

export type ValidationSeverity = "reject" | "flag";

export interface ValidationIssue {
  code: string;
  severity: ValidationSeverity;
  message: string;
}

export interface ValidationResult {
  ok: boolean; // false iff at least one "reject"-severity issue exists
  issues: ValidationIssue[];
}

export interface ValidationContext {
  summary: DerivedSummary;
  preferences: Preference[];
}

// Chip name -> keyword pattern, matching the same chip_type strings used
// throughout this repo (src/chips.ts) so a hallucinated chip mention lines
// up exactly with chips_remaining.
const CHIP_KEYWORDS: Record<string, RegExp> = {
  wildcard: /\bwildcard\b/i,
  freehit: /\bfree\s*hit\b/i,
  bboost: /\bbench\s*boost\b/i,
  "3xc": /\btriple\s*captain\b/i,
};

function claimText(advice: CaptaincyAdvice): string {
  return [advice.reasoning, ...(advice.cites ?? [])].join(" ");
}

// A bare keyword match can't tell "you should use your wildcard" apart
// from "your wildcard is unavailable, so no wildcard strategy is
// possible" — found live: a response that correctly explained the
// wildcard was already used still got rejected for merely mentioning the
// word. Split into sentences and only treat a chip mention as a claimed
// recommendation if that sentence has no nearby unavailability/negation
// language — a response correctly declining a used-up chip should never
// be rejected for saying so.
const NEGATION_MARKERS =
  /\b(unavailable|not available|isn'?t available|already used|already been used|can'?t|cannot|no longer|0 remaining|zero remaining|not possible|isn'?t possible|not an option|used up|out of|no wildcard\w* (?:left|remaining)?)\b/i;

function mentionsChipAsRecommendation(text: string, pattern: RegExp): boolean {
  const sentences = text.split(/(?<=[.!?])\s+/);
  return sentences.some((s) => pattern.test(s) && !NEGATION_MARKERS.test(s));
}

// AC1: a response recommending an already-used chip is caught and
// rejected. Scans both reasoning and cites, since a citation naming a chip
// is as much a claim as prose mentioning it.
function checkChipHallucination(
  advice: CaptaincyAdvice,
  summary: DerivedSummary,
): ValidationIssue[] {
  const text = claimText(advice);
  const issues: ValidationIssue[] = [];
  for (const chip of summary.chips_remaining) {
    const pattern = CHIP_KEYWORDS[chip.chip_type];
    if (pattern && chip.remaining === 0 && mentionsChipAsRecommendation(text, pattern)) {
      issues.push({
        code: "chip_already_used",
        severity: "reject",
        message: `Response references "${chip.chip_type}" but chips_remaining shows it's already used (${chip.used}/${chip.limit}, 0 remaining).`,
      });
    }
  }
  return issues;
}

// Not explicitly named in the spec's AC list, but squarely "the model
// inventing something on top of stored facts": a captain_pick that isn't
// even in the manager's actual squad is an unambiguous, cheaply-checkable
// hallucination — exact id lookup, no fuzziness.
function checkCaptainPickExists(
  advice: CaptaincyAdvice,
  summary: DerivedSummary,
): ValidationIssue[] {
  const known = new Set(summary.squad.map((p) => p.element));
  const issues: ValidationIssue[] = [];

  if (!known.has(advice.captain_pick)) {
    issues.push({
      code: "captain_pick_not_in_squad",
      severity: "reject",
      message: `captain_pick ${advice.captain_pick} is not an element id in the manager's synced squad.`,
    });
  }
  for (const alt of advice.alternatives_considered ?? []) {
    if (!known.has(alt)) {
      issues.push({
        code: "alternative_not_in_squad",
        severity: "flag",
        message: `alternatives_considered includes ${alt}, which is not in the manager's synced squad.`,
      });
    }
  }
  return issues;
}

// AC2: a response citing a budget figure that doesn't match stored data is
// flagged (not rejected -- prose-parsing a money figure is inherently
// fuzzy, so this errs toward visibility over blocking).
const MONEY_PATTERN = /£\s?(\d+(?:\.\d+)?)\s?m(?:illion)?\b/gi;
const MONEY_TOLERANCE = 0.05;

function checkBudgetFigures(
  advice: CaptaincyAdvice,
  summary: DerivedSummary,
): ValidationIssue[] {
  const knownValues = summary.budget
    ? [summary.budget.bank, summary.budget.team_value]
    : [];
  const issues: ValidationIssue[] = [];
  for (const match of advice.reasoning.matchAll(MONEY_PATTERN)) {
    const value = Number(match[1]);
    if (!Number.isFinite(value)) continue;
    const matchesKnown = knownValues.some((k) => Math.abs(k - value) < MONEY_TOLERANCE);
    if (!matchesKnown) {
      issues.push({
        code: "unverified_money_figure",
        severity: "flag",
        message: `Reasoning cites £${value}m, which doesn't match stored budget (bank ${summary.budget?.bank ?? "unknown"}, team_value ${summary.budget?.team_value ?? "unknown"}).`,
      });
    }
  }
  return issues;
}

const STOPWORDS = new Set([
  "i", "a", "the", "to", "and", "or", "of", "in", "on", "for", "my", "don",
  "do", "not", "never", "always", "this", "that", "it", "is", "are", "you",
  "your", "me", "with", "as", "be", "if", "than", "so",
]);

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOPWORDS.has(w)),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  const intersection = [...a].filter((t) => b.has(t)).length;
  const union = new Set([...a, ...b]).size;
  return union === 0 ? 1 : intersection / union;
}

const DRIFT_SIMILARITY_THRESHOLD = 0.15;

// Words too generic to this domain to count as evidence that reasoning is
// specifically "invoking" a given preference — almost every captaincy
// response says "captain", "pick", "squad" etc. regardless of topic. Found
// by running this check live: a preference containing only "captain" and
// "differentials" (after stopword removal) triggered on essentially every
// call, since "captain" appears in nearly all reasoning text. Still
// counted in the similarity ratio itself — only excluded from the
// "does this reasoning even invoke this preference" trigger.
const DOMAIN_COMMON_WORDS = new Set([
  "captain", "captaincy", "vice", "pick", "picks", "squad", "team",
  "player", "players", "gameweek", "week", "transfer", "transfers",
  "chip", "chips", "fpl",
]);

// Small, explicitly curated groups of tokens (post-tokenize() form —
// hyphens become spaces) that this repo has seen used interchangeably for
// the same FPL concept. This exists specifically because pure token
// overlap CANNOT catch the spec's own headline example: "I don't captain
// differentials" restated as "avoid all low-ownership picks" shares zero
// literal words with the original — found by testing this check against
// exactly that case and watching it fail to fire. A topic group lets two
// texts count as "about the same thing" even with no shared vocabulary at
// all, as long as both touch a word from the same curated group. This is
// still a finite, hand-maintained list, not general synonym understanding
// — a paraphrase using words outside every group here will still be
// missed.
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

/**
 * AC3: flags responses that paraphrase a stated preference in a way that
 * may have drifted from what the manager actually said.
 *
 * Honest limitation: this is NOT semantic understanding — it's two
 * deterministic, no-model-call proxies stacked together (required by the
 * spec, which explicitly asks for a non-model check): literal distinctive
 * vocabulary overlap, plus a small curated topic-group map for the known
 * case where a paraphrase drops the original words entirely (the spec's
 * own "differentials" → "low-ownership picks" example). Either is enough
 * to treat the reasoning as "invoking" a preference; low overall Jaccard
 * similarity then flags it as possible drift. This still can't catch
 * paraphrase drift that falls outside every curated group and shares no
 * literal vocabulary — that would need actual semantic understanding,
 * which a deterministic check by definition doesn't have.
 */
function checkPreferenceDrift(
  advice: CaptaincyAdvice,
  preferences: Preference[],
): ValidationIssue[] {
  const reasoningTokens = tokenize(advice.reasoning);
  const issues: ValidationIssue[] = [];
  for (const pref of preferences) {
    const prefTokens = tokenize(pref.statement);
    const sharesDistinctiveTerm = [...prefTokens].some(
      (t) => !DOMAIN_COMMON_WORDS.has(t) && reasoningTokens.has(t),
    );
    const invokesViaTopic = sharesTopicGroup(prefTokens, reasoningTokens);
    if (!sharesDistinctiveTerm && !invokesViaTopic) continue; // doesn't appear to invoke this one at all

    const similarity = jaccard(prefTokens, reasoningTokens);
    if (similarity < DRIFT_SIMILARITY_THRESHOLD) {
      issues.push({
        code: "preference_paraphrase_drift",
        severity: "flag",
        message: `Reasoning appears to invoke the preference "${pref.statement}" but shares little of its vocabulary (similarity ${similarity.toFixed(2)}) — verify it wasn't overgeneralized.`,
      });
    }
  }
  return issues;
}

// AC4: responses should cite the specific stored record backing a claim.
// This only checks presence, not correctness of the citation -- deep
// verification of an arbitrary free-text citation against arbitrary
// stored records is out of scope for a deterministic check.
function checkCitations(advice: CaptaincyAdvice): ValidationIssue[] {
  if (!advice.cites || advice.cites.length === 0) {
    return [
      {
        code: "no_citation",
        severity: "flag",
        message: "No cites[] provided — recommendation isn't traceable to a specific stored record.",
      },
    ];
  }
  return [];
}

/**
 * Deterministic, no-model-call validation of a CaptaincyAdvice response
 * against the manager's actual stored state. This is the mitigation for
 * model hallucination on top of correctly-recalled facts -- durable memory
 * guarantees the model was GIVEN the right facts, not that it didn't
 * invent or misstate something anyway.
 */
export function validateAdvice(
  advice: CaptaincyAdvice,
  ctx: ValidationContext,
): ValidationResult {
  const issues = [
    ...checkCaptainPickExists(advice, ctx.summary),
    ...checkChipHallucination(advice, ctx.summary),
    ...checkBudgetFigures(advice, ctx.summary),
    ...checkPreferenceDrift(advice, ctx.preferences),
    ...checkCitations(advice),
  ];
  return { ok: !issues.some((i) => i.severity === "reject"), issues };
}
