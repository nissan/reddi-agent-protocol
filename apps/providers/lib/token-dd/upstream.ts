/**
 * RAP Token Due Diligence: one paid call takes a Solana mint and answers with a
 * checked, cited brief. Ported from Reddi-REDD's Researcher (the orchestrator of
 * github.com/nissan/reddi-redd), with its paid market-data key replaced by the
 * keyless sources in ./sources.ts.
 *
 * It is an `Upstream` for the provider kit, so the kit's payment, metering and
 * receipts are unchanged: this gathers the evidence, asks the model once per
 * specialist role (market, liquidity, safety) and once to compose a summary,
 * withholds every sentence whose numbers do not match the evidence it cites,
 * and reports the tokens of all the model calls together as the call's usage.
 *
 * Nothing is charged when the request names no mint, the mint does not exist,
 * no source answers, or no model call returns: those are refusals or errors,
 * raised before any usage is reported.
 */
import { UpstreamError, UpstreamRefusal, type Upstream, type UpstreamRequest } from "@redditech/provider-kit";
import { checkFindings, checkSummary, citedIds, sanitizeUpstreamText, type CheckedFinding, type CheckedSummary, type Finding } from "./claims.ts";
import { gatherEvidence, type Evidence } from "./packs.ts";
import type { TokenSources } from "./sources.ts";
import { SOURCE_LABEL, type Asset, type EvidencePack, type Observation, type Role } from "./types.ts";

export const ROLES = ["market", "liquidity", "safety"] as const satisfies readonly Role[];
export type PromptName = Role | "composer";
export type Prompts = Record<PromptName, string>;

/**
 * Share of the call's output limit each model call may use. They sum to 1. The composer runs last and also gets
 * whatever the three specialists left unused (sixth devnet run, 14 Dec 2026: the composer was cut off at its
 * 3,840 share of 24,000 while the whole call had used 14,780).
 */
const OUTPUT_SHARE: Record<PromptName, number> = { market: 0.28, liquidity: 0.28, safety: 0.28, composer: 0.16 };
/** The least output a model call needs to return usable JSON. */
export const MIN_OUTPUT_TOKENS_PER_CALL = 300;
/** The smallest `max_tokens` this provider can work within. */
export const MIN_MAX_TOKENS = Math.ceil(MIN_OUTPUT_TOKENS_PER_CALL / OUTPUT_SHARE.composer);

const SPECIALIST_DEADLINE_SHARE = 0.6;

const BASE58 = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;
const SECTION_TITLE: Record<Role, string> = { market: "Market", liquidity: "Liquidity", safety: "Safety" };

export interface TokenDueDiligenceOptions {
  /** The model: every role is one chat completion on it. */
  model: Upstream;
  prompts: Prompts;
  sources: TokenSources;
  /** How long the whole call may take, evidence and model calls together (default 270 s). */
  deadlineMs?: number;
  /**
   * The least `max_tokens` a call may ask for; a smaller ask is refused before any work or charge. Default
   * MIN_MAX_TOKENS. Set it for a model that reasons before it writes, which needs far more room than its answer.
   */
  minMaxTokens?: number;
  now?: () => number;
}

/** The mint a request names, and the answer format it asks for. A name never starts a run: names collide. */
export function readRequest(text: string): { mint: string; format: "markdown" | "json" } | { problem: string } {
  let format: "markdown" | "json" = "markdown";
  let subject = text;
  try {
    const parsed = JSON.parse(text) as { mint?: unknown; format?: unknown } | null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (parsed.format === "json") format = "json";
      subject = typeof parsed.mint === "string" ? parsed.mint : "";
    }
  } catch {
    // Plain text: look for the address in it.
  }
  const found = [...new Set(subject.match(BASE58) ?? [])];
  if (found.length === 0) return { problem: 'Send the Solana mint address of one token, as text or as {"mint": "<address>"}. A name or ticker is not enough: names collide.' };
  if (found.length > 1) return { problem: "Send one mint address per call. This request names more than one." };
  return { mint: found[0]!, format };
}

function packMessage(asset: Asset, pack: EvidencePack): string {
  return JSON.stringify({
    role: pack.role,
    asset: { mint: asset.mint, name: sanitizeUpstreamText(asset.name).text, symbol: sanitizeUpstreamText(asset.symbol).text },
    observations: pack.observations.map((o) => ({ id: o.id, metric: o.metric, unit: o.unit, value: o.value, coverage: o.coverage, ...(o.note ? { note: o.note } : {}) })),
  });
}

/** The JSON object in model text. Tolerates a code fence, a <think> block and words around it; nothing is repaired. */
function jsonIn(text: string): unknown {
  const unthought = text.replace(/<think>[\s\S]*?<\/think>/gi, "");
  const start = unthought.indexOf("{");
  const end = unthought.lastIndexOf("}");
  if (start < 0 || end < start) return undefined;
  try {
    return JSON.parse(unthought.slice(start, end + 1)) as unknown;
  } catch {
    return undefined;
  }
}

export function parseFindings(text: string): Finding[] | undefined {
  const obj = jsonIn(text) as { findings?: unknown } | undefined;
  if (!obj || !Array.isArray(obj.findings)) return undefined;
  const out: Finding[] = [];
  for (const f of obj.findings) {
    const t = (f as { text?: unknown } | null)?.text;
    const claims = (f as { claims?: unknown } | null)?.claims;
    if (typeof t !== "string" || !Array.isArray(claims)) return undefined;
    out.push({
      text: t,
      claims: claims.map((c) => ({
        observationId: String((c as { observationId?: unknown } | null)?.observationId ?? ""),
        value: Number((c as { value?: unknown } | null)?.value),
        unit: String((c as { unit?: unknown } | null)?.unit ?? ""),
      })),
    });
  }
  return out;
}

export function parseSummary(text: string): { text: string; openQuestions: string[] } | undefined {
  const obj = jsonIn(text) as { summary?: unknown; open_questions?: unknown } | undefined;
  if (!obj || typeof obj.summary !== "string") return undefined;
  const qs = obj.open_questions ?? [];
  if (!Array.isArray(qs) || !qs.every((q) => typeof q === "string")) return undefined;
  return { text: obj.summary.trim(), openQuestions: (qs as string[]).slice(0, 3) };
}

interface ModelCall {
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** The model stopped at its output limit, so the text is cut short. */
  cutOff: boolean;
}

/** Said when a role's answer stopped at its output limit. A model that reasons before it writes spends that limit on the reasoning too. */
const CUT_OFF = "the answer was cut off at its output limit: allow more output tokens (max_tokens) and send the mint again";

/** The text and usage of one completion. A missing usage report is estimated from the text, so work is never free by omission. */
function readCompletion(body: Record<string, unknown>, sent: string): ModelCall {
  const choices = body.choices as Array<{ message?: { content?: unknown }; finish_reason?: unknown }> | undefined;
  const content = choices?.[0]?.message?.content;
  const text = typeof content === "string" ? content : "";
  const usage = body.usage as { prompt_tokens?: unknown; completion_tokens?: unknown } | undefined;
  const count = (v: unknown, fallback: number) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : fallback);
  return { text, inputTokens: count(usage?.prompt_tokens, Math.ceil(sent.length / 4)), outputTokens: count(usage?.completion_tokens, Math.ceil(text.length / 4)), cutOff: choices?.[0]?.finish_reason === "length" };
}

export interface Section {
  role: Role;
  findings: CheckedFinding[];
  /** Why this section has no findings, when the model call failed or its output could not be used. */
  unavailable?: string;
}

export interface Brief {
  asset: Asset;
  generatedAt: string;
  sections: Section[];
  summary: CheckedSummary | { status: "unavailable"; reason: string };
  evidence: Observation[];
  sources: string[];
  notes: string[];
}

const obsLine = (o: Observation) => {
  const value = o.value === null ? `not available${o.note ? ` (${o.note})` : ""}` : `${o.value}${o.unit === "text" || o.unit === "address" ? "" : ` ${o.unit}`}`;
  const pool = o.poolAddress ? `, pool ${o.poolAddress}` : "";
  return `- [${o.id}] ${o.metric.replace(/_/g, " ")}: ${value}. ${SOURCE_LABEL[o.source.name]} ${o.source.endpoint}${pool}, ${o.source.retrievedAt}`;
};

export function renderBrief(b: Brief): string {
  const lines: string[] = [`# Due diligence brief: ${b.asset.name} (${b.asset.symbol})`, "", `Mint: ${b.asset.mint}`, `Checked: ${b.generatedAt}`, ""];
  lines.push("## In short", "");
  if ("reason" in b.summary) lines.push(`No summary: ${b.summary.reason}. The checked findings are below.`, "");
  else if (b.summary.status === "ok") {
    lines.push(b.summary.text, "");
    if (b.summary.openQuestions.length) lines.push("Open questions:", ...b.summary.openQuestions.map((q) => `- ${q}`), "");
  } else lines.push("The summary was withheld because it did not pass the number check. The checked findings are below.", "");
  for (const s of b.sections) {
    lines.push(`## ${SECTION_TITLE[s.role]}`, "");
    const passed = s.findings.filter((f) => f.status === "ok");
    const withheld = s.findings.filter((f) => f.status === "withheld");
    if (s.unavailable) lines.push(`Not available: ${s.unavailable}.`, "");
    for (const f of passed) lines.push(`- ${f.text}`);
    if (passed.length) lines.push("");
    if (withheld.length) {
      // The reasons quote the rejected figures, so they stay out of the readable brief; the JSON answer has them.
      lines.push(`Withheld (${withheld.length}): ${withheld.length === 1 ? "one statement" : "these statements"} did not match the evidence cited, so ${withheld.length === 1 ? "it is" : "they are"} not shown.`, "");
    }
    if (!s.unavailable && !s.findings.length) lines.push("No findings.", "");
  }
  lines.push("## Evidence", "", ...b.evidence.map(obsLine), "");
  if (b.notes.length) lines.push("## Notes", "", ...b.notes.map((n) => `- ${n}`), "");
  lines.push(`Sources: ${b.sources.join(", ")}. Figures are as each source reported them at the time shown. Not investment advice.`);
  return lines.join("\n");
}

export function createTokenDueDiligenceUpstream(options: TokenDueDiligenceOptions): Upstream {
  const now = options.now ?? Date.now;
  const deadlineMs = options.deadlineMs ?? 270_000;
  const minMaxTokens = Math.max(MIN_MAX_TOKENS, options.minMaxTokens ?? MIN_MAX_TOKENS);

  return {
    async createChatCompletion(request: UpstreamRequest): Promise<Record<string, unknown>> {
      const started = now();
      const asked = [...request.messages].reverse().find((m) => m.role === "user")?.content ?? "";
      const read = readRequest(asked);
      if ("problem" in read) throw new UpstreamRefusal(400, "mint_required", read.problem);
      if (request.max_tokens < minMaxTokens) throw new UpstreamRefusal(400, "max_tokens_too_low", `This brief makes four model calls: allow at least ${minMaxTokens} output tokens (max_tokens).`);

      const evidence: Evidence = await gatherEvidence(read.mint, options.sources);
      if (evidence.mint.state === "not_found") throw new UpstreamRefusal(404, "mint_not_found", "No account with this address exists on Solana mainnet.");
      if (evidence.mint.state === "not_a_mint") throw new UpstreamRefusal(400, "not_a_mint", "This address is not a token mint. Send the mint address, not a wallet, pool or token account.");
      if (evidence.empty) throw new UpstreamRefusal(503, "evidence_unavailable", "None of the data sources answered for this mint. Try again shortly.", 30);

      const calls: ModelCall[] = [];
      /** One model call, bounded by what is left of the deadline. Rejects when the model gave no answer. */
      const ask = async (name: PromptName, content: string): Promise<ModelCall> => {
        // The specialists run together in the first 60% of the deadline, so the composer always has time left.
        const left = (name === "composer" ? deadlineMs : deadlineMs * SPECIALIST_DEADLINE_SHARE) - (now() - started);
        if (left <= 1_000) throw new UpstreamError("no time left for this call");
        const messages = [{ role: "system", content: options.prompts[name] }, { role: "user", content }];
        const share = Math.floor(request.max_tokens * OUTPUT_SHARE[name]);
        const outputLimit = (n: PromptName) => (n === "composer" ? Math.max(share, request.max_tokens - calls.reduce((t, c) => t + c.outputTokens, 0)) : share);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new UpstreamError("the model did not answer in time")), left);
        });
        try {
          const body = await Promise.race([
            options.model.createChatCompletion({ model: request.model, messages, temperature: 0, max_tokens: outputLimit(name), ...(request.caller ? { caller: request.caller } : {}) }),
            expired,
          ]);
          const call = readCompletion(body, messages.map((m) => m.content).join(""));
          calls.push(call);
          return call;
        } finally {
          clearTimeout(timer);
        }
      };

      const sections: Section[] = await Promise.all(
        ROLES.map(async (role): Promise<Section> => {
          const pack = evidence.packs[role];
          try {
            const call = await ask(role, packMessage(evidence.asset, pack));
            const findings = parseFindings(call.text);
            if (!findings) return { role, findings: [], unavailable: call.cutOff ? CUT_OFF : "the specialist's answer was not valid findings" };
            return { role, findings: checkFindings(findings, [pack], read.mint) };
          } catch (error) {
            return { role, findings: [], unavailable: error instanceof UpstreamError ? error.message : "the specialist could not be reached" };
          }
        }),
      );
      // No model call returned at all: there is no work to charge for.
      if (calls.length === 0) throw new UpstreamError("the model could not be reached", 502);

      const packs = ROLES.map((role) => evidence.packs[role]);
      const passed = sections.flatMap((s) => s.findings.filter((f) => f.status === "ok"));
      let summary: Brief["summary"];
      if (!passed.length) summary = { status: "unavailable", reason: "no finding passed the check, so there is nothing to summarise" };
      else {
        try {
          const call = await ask(
            "composer",
            JSON.stringify({
              asset: { mint: evidence.asset.mint, name: sanitizeUpstreamText(evidence.asset.name).text, symbol: sanitizeUpstreamText(evidence.asset.symbol).text },
              plan: { decisions: [] },
              sections: sections.map((s) => ({ role: s.role, findings: s.findings.filter((f) => f.status === "ok").map((f) => ({ text: f.text, claims: f.claims })) })),
            }),
          );
          const parsed = parseSummary(call.text);
          summary = parsed ? checkSummary(parsed, passed, packs) : { status: "unavailable", reason: call.cutOff ? CUT_OFF : "the composer's answer was not a valid summary" };
        } catch (error) {
          summary = { status: "unavailable", reason: error instanceof UpstreamError ? error.message : "the composer could not be reached" };
        }
      }

      const observations = packs.flatMap((p) => p.observations);
      const used = new Set(observations.map((o) => o.source.name));
      const cited = new Set(passed.flatMap((f) => [...f.claims.map((c) => c.observationId), ...citedIds(f.text)]));
      const notes: string[] = [];
      if (evidence.mint.state === "unknown") notes.push(`The mint account could not be read (${evidence.mint.reason}), so its authorities are not confirmed.`);
      const brief: Brief = {
        asset: evidence.asset,
        generatedAt: new Date(started).toISOString(),
        sections,
        summary,
        // Markdown lists what the findings cite; the JSON answer carries every observation.
        evidence: read.format === "json" ? observations : observations.filter((o) => cited.has(o.id)),
        sources: [...used].map((name) => SOURCE_LABEL[name]),
        notes,
      };

      // The buyer's quote bounds input at one token per byte of what the kit sends (the four role
      // prompts, as the listing's system prompt, plus the request). The evidence packs normally fit
      // inside that; if they ever do not, the excess is not billed, so a charge never passes its quote.
      const inputBound = request.messages.reduce((n, m) => n + Buffer.byteLength(m.content, "utf8"), 0);
      const inputTokens = Math.min(calls.reduce((n, c) => n + c.inputTokens, 0), inputBound);
      const outputTokens = calls.reduce((n, c) => n + c.outputTokens, 0);
      return {
        id: "chatcmpl-token-due-diligence",
        object: "chat.completion",
        model: request.model,
        choices: [{ index: 0, message: { role: "assistant", content: read.format === "json" ? JSON.stringify(brief) : renderBrief(brief) }, finish_reason: "stop" }],
        usage: { prompt_tokens: inputTokens, completion_tokens: Math.min(outputTokens, request.max_tokens), total_tokens: inputTokens + Math.min(outputTokens, request.max_tokens) },
      };
    },
  };
}
