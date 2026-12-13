/**
 * The deterministic claim checker, ported from Reddi-REDD (github.com/nissan/reddi-redd,
 * MIT, src/claims.ts): no number reaches a brief unless it matches the value, unit
 * and mint of the observation it cites.
 */
import type { EvidencePack, Observation } from "./types.ts";

/** One numeric statement a specialist makes, bound to the observation it cites. */
export interface Claim {
  observationId: string;
  value: number;
  unit: string;
}

export interface Finding {
  text: string;
  claims: Claim[];
  /** Set when the specialist produced no usable findings (call failed, output not parseable); always withheld. */
  failure?: string;
}

export interface CheckedFinding extends Finding {
  status: "ok" | "withheld";
  reasons: string[];
  /**
   * The Researcher's confidence after the independent cross-check (#99): the worst agreement
   * among the figures the finding cites. Set only on passed findings; never changes status.
   */
  confidence?: FindingConfidence;
}

export interface FindingConfidence {
  level: "high" | "medium" | "low" | "unchecked";
  /** Each drifting or conflicting figure behind the level, in plain words. */
  reasons: string[];
}

/**
 * Numbers as written in prose: 1,234.5  -12%  $0.0042  3.1e-5  $684.9M  1.2 billion.
 * Other tokens glued to letters (24h, x402, addresses) are not figures.
 */
export const NUMBER = /(?<![\w.$-])-?\$?(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?(?:\s?(?:thousand|million|billion|trillion)\b|bn\b|[kKMBT](?![\w]))?(?![\w])/g;

const SCALE: Record<string, number> = { k: 1e3, K: 1e3, thousand: 1e3, M: 1e6, million: 1e6, B: 1e9, bn: 1e9, billion: 1e9, T: 1e12, trillion: 1e12 };

/** The scale word or letter a written figure ends with ("$684.9M" is 1e6), or 1. */
function multiplierOf(s: string): number {
  const m = /(thousand|million|billion|trillion|bn|[kKMBT])$/.exec(s.trim());
  return m ? SCALE[m[1]!]! : 1;
}

export function parseWritten(s: string): number {
  const bare = s.trim().replace(/\s?(thousand|million|billion|trillion|bn|[kKMBT])$/, "");
  const digits = bare.replace(/[$,]/g, "");
  const value = Number(digits) * multiplierOf(s);
  // A nonzero mantissa that underflows to zero is not evidence of a zero.
  return value === 0 && /[1-9]/.test(digits.split(/[eE]/)[0]!) ? NaN : value;
}

/**
 * Equal within the rounding a reader would accept: within 0.5% relative, or equal to
 * the source rounded to as many decimals as were written (0.07 for 0.07128).
 */
export function closeEnough(written: number, source: number, writtenText?: string): boolean {
  if (!Number.isFinite(written) || !Number.isFinite(source)) return false;
  if (written === source) return true;
  if (written === 0 && writtenText && /[eE][+-]?\d+/.test(writtenText)) return false;
  if (Math.abs(written - source) <= Math.abs(source) * 0.005) return true;
  if (writtenText !== undefined) {
    const bare = writtenText.trim().replace(/\s?(thousand|million|billion|trillion|bn|[kKMBT])$/, "");
    const [mantissa, exponent = "0"] = bare.replace(/[$,%]/g, "").split(/[eE]/);
    const decimals = mantissa!.split(".")[1]?.length ?? 0;
    // A written 9e-2 has a half-step of 0.005, not 0.5. Avoid overflow.
    const step = 10 ** (Number(exponent) - decimals) * multiplierOf(writtenText);
    if (Number.isFinite(step) && Math.abs(written - source) <= 0.5 * step + Math.abs(source) * Number.EPSILON) return true;
  }
  return false;
}

/** The denominator of a scaled unit: 100 for "score/100", undefined otherwise. */
export function scaleOf(unit: string): number | undefined {
  const m = /\/(\d+)$/.exec(unit);
  return m ? Number(m[1]) : undefined;
}

/** Evidence IDs cited in text: [M3], and each ID in a group like [L1, L24]. */
const CITATION = /\[([A-Z]\d+(?:\s*,\s*[A-Z]?\d+)*)\]/g;

/**
 * The figures written in prose. Citation groups like [L1, L24] and time windows
 * like "24-hour" or "7 days" are not figures, nor rank labels like "top 10".
 */
export function proseNumbers(text: string): string[] {
  return figuresIn(text).map((figure) => figure.written);
}

export function figuresIn(text: string) {
  // Models write non-breaking hyphens, en dashes and narrow spaces ("24‑hour"); fold them first.
  const prose = text
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u00a0\u2007\u202f]/g, " ")
    .replace(CITATION, "").replace(/\b\d+(?:[\s-]?(?:h|hr|hrs|hours?|d|days?|weeks?))\b/gi, "")
    // A rank label ("top 10 holders", "top-20") names a bucket, not a figure; the share it holds is still checked.
    .replace(/\btop[\s-]?\d{1,3}\b/gi, "top");
  return Array.from(prose.matchAll(NUMBER), (m) => figureAt(prose, m));
}

// Only constrain explicit labels. Unlabelled prose still uses the numeric check.
export function figureAt(text: string, m: RegExpMatchArray) {
  const written = m[0];
  const before = text.slice(0, m.index);
  const after = text.slice(m.index! + written.length);
  const percent = /^\s*(?:%|per\s?cent\b)/i.test(after);
  const dollars = written.includes("$") || /\bUSD\s*$/i.test(before) || /^\s*(?:USD|(?:US )?dollars?)\b/i.test(after);
  const label = /\b(price|market cap(?:italization)?|volume)\s*(?:(?:is|was|of|at|:|=)\s*)?$/i.exec(before)?.[1]?.toLowerCase();
  return {
    written,
    labelled: percent || dollars || !!label,
    accepts(unit: string, metric?: string) {
      if (percent && unit !== "percent") return false;
      if (dollars && unit !== "USD" && unit !== "USDC") return false;
      if (!label || !metric) return true;
      if (label === "volume") return /(^|_)volume(_|$)/.test(metric);
      if (label === "price") return /(^|_)price(_|$)/.test(metric);
      return metric.includes("market_cap");
    },
  };
}

/** The rank bounds a holder-bucket metric names: holders_11_20_share -> [11, 20]; others -> []. */
export function rankBounds(metric: string | undefined): number[] {
  const m = metric ? /(?:^|_)(\d+)_(\d+)(?:_|$)/.exec(metric) : null;
  return m ? [Number(m[1]), Number(m[2])] : [];
}

/** The evidence IDs a text cites, in order, each once. */
export function citedIds(text: string): string[] {
  const ids: string[] = [];
  for (const m of text.matchAll(CITATION)) {
    let letter = "";
    for (const part of m[1]!.split(",")) {
      const t = part.trim();
      const id = /^[A-Z]/.test(t) ? t : `${letter}${t}`;
      letter = id[0]!;
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

/** The composer's written summary, after the checker has seen it. */
export interface CheckedSummary {
  status: "ok" | "withheld";
  text: string;
  openQuestions: string[];
  reasons: string[];
}

/** Split prose into sentences, keeping citations with the sentence they end. */
export function sentences(text: string): string[] {
  const out: string[] = [];
  for (const part of text.split(/(?<=[.!?])\s+/)) {
    const t = part.trim();
    if (!t) continue;
    // "…moved. [M2] Next…": a citation that opens a chunk belongs to the sentence before it.
    const lead = /^((?:\[[^\]]+\]\s*)+)(.*)$/s.exec(t);
    if (lead && out.length) {
      out[out.length - 1] += ` ${lead[1]!.trim()}`;
      if (lead[2]!.trim()) out.push(lead[2]!.trim());
    } else out.push(t);
  }
  return out;
}

/**
 * Text values a sentence cites (issue #80), such as a category "Layer 1 (L1)":
 * digits inside a quoted value are part of a name, not a figure. Only exact occurrences of a
 * cited text observation's own parts are removed; any other number is still checked.
 */
export function withoutCitedText(text: string, ids: string[], obs: (id: string) => Observation | undefined): string {
  let out = text;
  for (const id of ids) {
    const o = obs(id);
    if (!o || o.unit !== "text" || typeof o.value !== "string") continue;
    for (const part of o.value.split("; ").filter((p) => /\d/.test(p)).sort((a, b) => b.length - a.length)) {
      out = out.split(part).join(" ");
    }
  }
  return out;
}

/**
 * The composer may only restate findings that passed the checker. It cites only
 * evidence IDs those findings cite. It may state a number only when that number
 * equals, after the rounding written, the value of an observation cited in the
 * same sentence (#58, SC-027-03); any other number withholds the whole summary,
 * with the reasons (SC-027-04).
 */
export function checkSummary(summary: { text: string; openQuestions: string[] }, passed: CheckedFinding[], packs: EvidencePack[] = []): CheckedSummary {
  const ok = passed.filter((f) => f.status === "ok");
  const allowed = new Set(ok.flatMap((f) => [...f.claims.map((c) => c.observationId), ...citedIds(f.text)]));
  // The value each allowed ID stands for: the observation itself when we have it, else the checked claim.
  const values = new Map<string, number[]>();
  const units = new Map(ok.flatMap((f) => f.claims.map((c) => [c.observationId, c.unit] as const)));
  const add = (id: string, v: unknown) => {
    if (typeof v === "number" && Number.isFinite(v)) values.set(id, [...(values.get(id) ?? []), v]);
  };
  for (const p of packs) for (const o of p.observations) if (allowed.has(o.id)) add(o.id, o.value);
  for (const f of ok) for (const c of f.claims) if (!values.has(c.observationId)) add(c.observationId, c.value);
  const textObs = new Map(packs.flatMap((p) => p.observations).map((o) => [o.id, o] as const));
  const reasons: string[] = [];
  if (!summary.text.trim()) reasons.push("summary is empty");
  for (const t of [summary.text, ...summary.openQuestions]) {
    for (const id of citedIds(t)) if (!allowed.has(id)) reasons.push(`cites ${id}, which no passed finding cites`);
    for (const sentence of sentences(t)) {
      const cited = citedIds(sentence).filter((id) => allowed.has(id));
      for (const figure of figuresIn(withoutCitedText(sentence, cited, (id) => textObs.get(id)))) {
        const m = figure.written;
        const n = parseWritten(m);
        // "fell 3.2%" may restate -3.2; a written "-3.2%" must match the sign.
        const match = cited.some((id) => {
          const obs = textObs.get(id);
          const unit = obs?.unit ?? units.get(id);
          return unit && figure.accepts(unit, obs?.metric) && (values.get(id) ?? []).some((v) =>
            closeEnough(n, v, m) || (n >= 0 && closeEnough(n, Math.abs(v), m)));
        });
        if (!match) reasons.push(`number ${m} matches no observation cited in its sentence`);
      }
    }
  }
  return { ...summary, status: reasons.length ? "withheld" : "ok", reasons: [...new Set(reasons)] };
}

/**
 * The deterministic claim checker (no number without evidence).
 * A finding is withheld when a claim cites an unknown observation, a different unit,
 * a value that doesn't match, or when its text contains a number no claim accounts for.
 */
export function checkFindings(findings: Finding[], packs: EvidencePack[], mint: string): CheckedFinding[] {
  const obs = new Map<string, Observation>();
  for (const p of packs) for (const o of p.observations) obs.set(o.id, o);
  return findings.map((f) => {
    const reasons: string[] = [];
    if (f.failure) return { ...f, status: "withheld" as const, reasons: [f.failure] };
    for (const c of f.claims) {
      const o = obs.get(c.observationId);
      if (!o) {
        reasons.push(`cites unknown evidence ${c.observationId}`);
        continue;
      }
      if (o.mint !== mint) reasons.push(`${c.observationId} is about another mint`);
      if (o.unit !== c.unit) reasons.push(`${c.observationId} unit is ${o.unit}, claim says ${c.unit}`);
      if (typeof o.value !== "number") reasons.push(`${c.observationId} has no numeric value (${o.coverage})`);
      else if (!closeEnough(c.value, o.value)) reasons.push(`${c.observationId} is ${o.value}, claim says ${c.value}`);
    }
    // Every number in the prose must be one of the claimed values, or an evidence ID like [M3].
    const cited = [...new Set([...f.claims.map((c) => c.observationId), ...citedIds(f.text)])];
    for (const figure of figuresIn(withoutCitedText(f.text, cited, (id) => obs.get(id)))) {
      const m = figure.written;
      const n = parseWritten(m);
      if (f.claims.some((c) => figure.accepts(c.unit, obs.get(c.observationId)?.metric) && closeEnough(n, c.value, m))) continue;
      // The scale of a cited score ("89.6 out of 100" for a score/100 observation) is part of its unit, not a new figure.
      if (!figure.labelled && f.claims.some((c) => scaleOf(c.unit) === n)) continue;
      // So are the rank bounds of a cited holder bucket ("addresses ranked 11 to 20" for holders_11_20_share).
      if (!figure.labelled && cited.some((id) => rankBounds(obs.get(id)?.metric).includes(n))) continue;
      reasons.push(`number ${m} in text has no cited evidence`);
    }
    return { ...f, status: reasons.length ? "withheld" : "ok", reasons };
  });
}

/**
 * Upstream text (token names, descriptions) is data. Strip anything that reads like an
 * instruction before it can reach a model prompt, and flag that it happened.
 */
export function sanitizeUpstreamText(s: string): { text: string; flagged: boolean } {
  const pattern = /(ignore (all |any )?(previous|prior) instructions|system prompt|you are now|disregard .*instructions)/i;
  const flagged = pattern.test(s);
  const text = s.replace(/[\u0000-\u001f]/g, " ").slice(0, 200);
  return { text: flagged ? "[upstream text withheld: looked like an instruction]" : text, flagged };
}
