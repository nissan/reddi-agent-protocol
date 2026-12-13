/**
 * Decision mode: a provider that runs a small, fast model answering from a
 * fixed set (a yes or no, a label, a score) and sells each answer at one
 * price, whatever the input's length.
 *
 * The provider declares the answers it can give. The kit asks the model for
 * exactly that shape (constrained output where the model server supports
 * it), checks every answer, asks once more when an answer does not fit, and
 * charges one decision only for an answer that fits. A decision is counted
 * as `DECISION_TOKENS_PER_UNIT` output tokens with input free, so it is
 * metered, receipted and paid from a Budget like any other call.
 *
 * The kit promises the shape of an answer. It never says an answer is right.
 */
import type { UpstreamMessage } from "./upstream.js";

/** Output tokens one decision is counted as. The price per million output tokens is the price of 1,000 decisions. */
export const DECISION_TOKENS_PER_UNIT = 1_000;
export const DEFAULT_DECISION_MAX_INPUT_CHARS = 2_000;
export const DEFAULT_DECISION_MODEL_TOKENS = 64;
const MAX_LABELS = 32;
/** A System One choice question takes at most this many options. */
const MAX_SYSTEM_ONE_LABELS = 26;
const MAX_QUESTION_CHARS = 500;
const MAX_DESCRIPTION_CHARS = 300;
export const DEFAULT_DECISION_THRESHOLD = 0.5;
const MAX_SCHEMA_BYTES = 4_096;
const MAX_SCHEMA_DEPTH = 8;

export type DecisionAnswers =
  | { kind: "labels"; labels: string[] }
  | { kind: "boolean" }
  | { kind: "number"; min: number; max: number }
  | { kind: "schema" };

export interface DecisionConfig {
  answers: DecisionAnswers;
  /** The JSON Schema every paid answer meets. The provider's ADL and public metadata state it. */
  answerSchema: Record<string, unknown>;
  /** The longest input (all message text together) a decision takes. Longer is refused before anything is charged. */
  maxInputChars: number;
  /** Ask the model server for constrained output (`response_format`). Off for a server that refuses it. */
  constrained: boolean;
  /** The output limit sent to the model. Not what the buyer is charged for. */
  maxModelTokens: number;
  /** What the provider says a decision usually takes, in milliseconds. Stated, not measured by the kit. */
  typicalLatencyMs?: number;
  /**
   * Set when the model is a System One decision model (`upstream.provider:
   * "systemone"`): the question it is asked about every input, what each
   * answer means, and for a yes or no the probability from which the answer
   * is `true`. Such a model returns probabilities, and every paid answer
   * carries them.
   */
  systemOne?: SystemOneDecision;
}

export interface SystemOneDecision {
  question: string;
  /** What each label means (labels), or what `true` and `false` mean (yes or no). A label with none is described by its own name. */
  descriptions: Record<string, string>;
  /** Yes or no only: the answer is `true` when the model's probability of true is at or above this. */
  threshold?: number;
}

/** One typed question, as a `/v1/systemone` server takes it. */
export interface SystemOneQuestion {
  type: "choice" | "noul";
  instructions: string;
  criteria: Record<string, string>;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

const SCHEMA_KEYWORDS = new Set(["type", "enum", "const", "properties", "required", "additionalProperties", "items", "minimum", "maximum", "minItems", "maxItems", "minLength", "maxLength", "description", "title"]);
const SCHEMA_TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);

/** Why the kit cannot enforce this schema, or nothing when it can. The kit checks a plain subset of JSON Schema. */
export function decisionSchemaProblems(schema: unknown, path = "schema", depth = 0): string[] {
  if (!isRecord(schema)) return [`${path}: must be an object`];
  if (depth > MAX_SCHEMA_DEPTH) return [`${path}: nested too deep`];
  const problems: string[] = [];
  for (const key of Object.keys(schema)) if (!SCHEMA_KEYWORDS.has(key)) problems.push(`${path}.${key}: not supported (use ${[...SCHEMA_KEYWORDS].slice(0, 13).join(", ")})`);
  if (schema.type !== undefined && (typeof schema.type !== "string" || !SCHEMA_TYPES.has(schema.type))) problems.push(`${path}.type: must be one of ${[...SCHEMA_TYPES].join(", ")}`);
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) problems.push(`${path}.enum: must be a list with at least one value`);
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some((k) => typeof k !== "string"))) problems.push(`${path}.required: must be a list of property names`);
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") problems.push(`${path}.additionalProperties: must be true or false`);
  for (const bound of ["minimum", "maximum", "minItems", "maxItems", "minLength", "maxLength"]) if (schema[bound] !== undefined && (typeof schema[bound] !== "number" || !Number.isFinite(schema[bound]))) problems.push(`${path}.${bound}: must be a number`);
  if (schema.properties !== undefined) {
    if (!isRecord(schema.properties)) problems.push(`${path}.properties: must be an object`);
    else for (const [key, child] of Object.entries(schema.properties)) problems.push(...decisionSchemaProblems(child, `${path}.properties.${key}`, depth + 1));
  }
  if (schema.items !== undefined) problems.push(...decisionSchemaProblems(schema.items, `${path}.items`, depth + 1));
  return problems;
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** True when `value` meets `schema` (the subset `decisionSchemaProblems` accepts). */
export function meetsDecisionSchema(schema: Record<string, unknown>, value: unknown): boolean {
  const type = schema.type;
  if (type === "string" && typeof value !== "string") return false;
  if (type === "number" && (typeof value !== "number" || !Number.isFinite(value))) return false;
  if (type === "integer" && (typeof value !== "number" || !Number.isSafeInteger(value))) return false;
  if (type === "boolean" && typeof value !== "boolean") return false;
  if (type === "null" && value !== null) return false;
  if (type === "object" && !isRecord(value)) return false;
  if (type === "array" && !Array.isArray(value)) return false;
  if (Array.isArray(schema.enum) && !schema.enum.some((allowed) => sameJson(allowed, value))) return false;
  if ("const" in schema && !sameJson(schema.const, value)) return false;
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return false;
    if (typeof schema.maximum === "number" && value > schema.maximum) return false;
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return false;
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return false;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false;
    if (isRecord(schema.items) && !value.every((item) => meetsDecisionSchema(schema.items as Record<string, unknown>, item))) return false;
  }
  if (isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required) && !schema.required.every((key) => Object.hasOwn(value, key as string))) return false;
    for (const [key, child] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        if (!meetsDecisionSchema(properties[key] as Record<string, unknown>, child)) return false;
      } else if (schema.additionalProperties === false) return false;
    }
  }
  return true;
}

const answerObject = (answer: Record<string, unknown>): Record<string, unknown> => ({ type: "object", additionalProperties: false, required: ["answer"], properties: { answer } });

/**
 * Reads the `decision` block of a provider config. `answers` is a list of
 * labels (`["spam", "not_spam"]`), `"boolean"`, a number range
 * (`{ "min": 0, "max": 1 }`) or `{ "schema": <JSON Schema of an object> }`.
 */
export function parseDecisionConfig(raw: unknown, errors: string[], options: { systemOne?: boolean } = {}): DecisionConfig | undefined {
  const systemOne = options.systemOne === true;
  if (!isRecord(raw)) {
    errors.push("decision: must be an object");
    return undefined;
  }
  const before = errors.length;
  let answers: DecisionAnswers | undefined;
  let answerSchema: Record<string, unknown> | undefined;
  const a = raw.answers;
  if (Array.isArray(a)) {
    const labels = a.map((label) => (typeof label === "string" ? label.trim() : ""));
    if (labels.length < 2 || labels.length > MAX_LABELS) errors.push(`decision.answers: list 2 to ${MAX_LABELS} labels`);
    else if (labels.some((label) => !/^[A-Za-z0-9][A-Za-z0-9 _.:/-]{0,63}$/.test(label))) errors.push("decision.answers: a label is 1 to 64 letters, digits, spaces or _ . : / - and starts with a letter or digit");
    else if (new Set(labels.map((label) => label.toLowerCase())).size !== labels.length) errors.push("decision.answers: labels must differ (capital letters do not count)");
    else {
      answers = { kind: "labels", labels };
      answerSchema = answerObject({ enum: labels });
    }
  } else if (a === "boolean") {
    answers = { kind: "boolean" };
    answerSchema = answerObject({ type: "boolean" });
  } else if (isRecord(a) && a.schema !== undefined) {
    const problems = decisionSchemaProblems(a.schema);
    if (isRecord(a.schema) && a.schema.type !== "object") problems.push("schema.type: must be object");
    if (problems.length === 0 && JSON.stringify(a.schema).length > MAX_SCHEMA_BYTES) problems.push(`schema: at most ${MAX_SCHEMA_BYTES} bytes as JSON`);
    if (problems.length > 0) errors.push(...problems.map((p) => `decision.answers.${p}`));
    else {
      answers = { kind: "schema" };
      answerSchema = a.schema as Record<string, unknown>;
    }
  } else if (isRecord(a) && (a.min !== undefined || a.max !== undefined)) {
    const { min, max } = a;
    if (typeof min !== "number" || typeof max !== "number" || !Number.isFinite(min) || !Number.isFinite(max) || min >= max) errors.push("decision.answers: a number range needs min and max, with min below max");
    else {
      answers = { kind: "number", min, max };
      answerSchema = answerObject({ type: "number", minimum: min, maximum: max });
    }
  } else errors.push('decision.answers: give a list of labels, "boolean", a number range { "min", "max" } or { "schema": ... }');

  const whole = (name: string, value: unknown, fallback: number | undefined, min: number, max: number): number | undefined => {
    if (value === undefined) return fallback;
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < min || n > max) {
      errors.push(`decision.${name}: must be a whole number from ${min} to ${max}`);
      return undefined;
    }
    return n;
  };
  const maxInputChars = whole("maxInputChars", raw.maxInputChars, DEFAULT_DECISION_MAX_INPUT_CHARS, 1, 200_000);
  const maxModelTokens = whole("maxModelTokens", raw.maxModelTokens, DEFAULT_DECISION_MODEL_TOKENS, 1, 4_096);
  const typicalLatencyMs = whole("typicalLatencyMs", raw.typicalLatencyMs, undefined, 1, 600_000);
  if (raw.constrained !== undefined && typeof raw.constrained !== "boolean") errors.push("decision.constrained: must be true or false");
  for (const key of Object.keys(raw)) if (!["answers", "maxInputChars", "maxModelTokens", "typicalLatencyMs", "constrained", "question", "descriptions", "threshold"].includes(key)) errors.push(`decision.${key}: not a setting`);
  let asked: SystemOneDecision | undefined;
  if (!systemOne) {
    for (const key of ["question", "descriptions", "threshold"]) if (raw[key] !== undefined) errors.push(`decision.${key}: only for a System One model (upstream.provider "systemone"); put a chat model's instructions in systemPrompt`);
  } else {
    // A System One model is asked a typed question and answers in one pass: there is no text to constrain or cut short.
    for (const key of ["constrained", "maxModelTokens"]) if (raw[key] !== undefined) errors.push(`decision.${key}: not for a System One model, which has no text output to limit`);
    if (answers && answers.kind !== "labels" && answers.kind !== "boolean") errors.push('decision.answers: a System One model answers with one of a list of labels, or "boolean"');
    if (answers?.kind === "labels" && answers.labels.length > MAX_SYSTEM_ONE_LABELS) errors.push(`decision.answers: a System One model chooses from at most ${MAX_SYSTEM_ONE_LABELS} labels`);
    const question = typeof raw.question === "string" ? raw.question.trim() : "";
    if (!question || question.length > MAX_QUESTION_CHARS) errors.push(`decision.question: say what the model is asked about every input, in at most ${MAX_QUESTION_CHARS} characters (for example "Which specialist should take this request?")`);
    const names = answers?.kind === "labels" ? answers.labels : ["true", "false"];
    const descriptions: Record<string, string> = {};
    if (raw.descriptions !== undefined && !isRecord(raw.descriptions)) errors.push("decision.descriptions: must be an object of answer to what it means");
    else for (const [key, value] of Object.entries(raw.descriptions ?? {})) {
      if (!names.includes(key)) errors.push(`decision.descriptions.${key}: not one of this provider's answers (${names.join(", ")})`);
      else if (typeof value !== "string" || !value.trim() || value.trim().length > MAX_DESCRIPTION_CHARS) errors.push(`decision.descriptions.${key}: say what the answer means, in at most ${MAX_DESCRIPTION_CHARS} characters`);
      else descriptions[key] = value.trim();
    }
    let threshold: number | undefined;
    if (answers?.kind === "boolean") {
      threshold = raw.threshold === undefined ? DEFAULT_DECISION_THRESHOLD : typeof raw.threshold === "number" ? raw.threshold : NaN;
      if (!(threshold > 0 && threshold <= 1)) errors.push("decision.threshold: the probability from which the answer is true, above 0 and at most 1 (default 0.5)");
    } else if (raw.threshold !== undefined) errors.push('decision.threshold: only for "boolean" answers; a choice is the label the model picks');
    if (errors.length === before && answers) {
      asked = { question, descriptions, ...(threshold !== undefined ? { threshold } : {}) };
      answerSchema = systemOneAnswerSchema(answers, asked);
    }
  }
  if (errors.length > before || !answers || !answerSchema || maxInputChars === undefined || maxModelTokens === undefined) return undefined;
  return { answers, answerSchema, maxInputChars, constrained: !systemOne && raw.constrained !== false, maxModelTokens, ...(typicalLatencyMs !== undefined ? { typicalLatencyMs } : {}), ...(asked ? { systemOne: asked } : {}) };
}

const probability = (description: string): Record<string, unknown> => ({ type: "number", minimum: 0, maximum: 1, description });

/**
 * The shape of a System One provider's paid answer: the answer and the
 * probabilities it came from. The question and the threshold rule are written
 * into the schema, so the ADL that carries it states them.
 */
function systemOneAnswerSchema(answers: DecisionAnswers, asked: SystemOneDecision): Record<string, unknown> {
  if (answers.kind === "labels") {
    return {
      type: "object",
      additionalProperties: false,
      required: ["answer", "confidence", "probabilities"],
      properties: {
        answer: { enum: answers.labels, description: `The model's choice. Question: ${asked.question}` },
        confidence: probability("The model's own confidence in its choice, from 0 to 1. Some models report the chosen label's probability here, others a separate measure. Not checked."),
        probabilities: {
          type: "object",
          additionalProperties: false,
          required: answers.labels,
          description: "The model's probability for each answer.",
          properties: Object.fromEntries(answers.labels.map((label) => [label, probability(asked.descriptions[label] ?? label)])),
        },
      },
    };
  }
  return {
    type: "object",
    additionalProperties: false,
    required: ["answer", "probability"],
    properties: {
      answer: { type: "boolean", description: `true when probability is at or above ${asked.threshold}, otherwise false. Question: ${asked.question}` },
      probability: probability("The model's probability that the answer is true. Reported by the model, not checked."),
    },
  };
}

/** The question a System One model is asked about every input. */
export function systemOneQuestion(decision: DecisionConfig): SystemOneQuestion {
  const asked = decision.systemOne!;
  const a = decision.answers;
  if (a.kind === "labels") return { type: "choice", instructions: asked.question, criteria: Object.fromEntries(a.labels.map((label) => [label, asked.descriptions[label] ?? label])) };
  return { type: "noul", instructions: asked.question, criteria: { false: asked.descriptions.false ?? "No", true: asked.descriptions.true ?? "Yes" } };
}

/** The buyer's input as one text: what a System One model decides on. */
export function decisionState(messages: readonly UpstreamMessage[]): string {
  return messages.map((m) => m.content).join("\n\n");
}

const isProbability = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 1;

/**
 * Reads a System One model's answer to the provider's question. A choice
 * must be a declared label with a probability from 0 to 1 for every label; a
 * yes or no must be a probability from 0 to 1, and the answer is `true` from
 * the provider's threshold up. Anything else is not an answer.
 */
export function readSystemOneAnswer(decision: DecisionConfig, answer: unknown): { ok: true; answer: Json; text: string; detail: Record<string, Json> } | { ok: false } {
  const a = decision.answers;
  if (!isRecord(answer) || !decision.systemOne) return { ok: false };
  let body: Record<string, Json>;
  if (a.kind === "labels") {
    const choice = answer.choice;
    const given = answer.probabilities;
    if (typeof choice !== "string" || !a.labels.includes(choice) || !isRecord(given)) return { ok: false };
    const probabilities: Record<string, number> = {};
    for (const label of a.labels) {
      const p = given[label];
      if (!isProbability(p)) return { ok: false };
      probabilities[label] = p;
    }
    const confidence = answer.confidence === undefined ? probabilities[choice] : answer.confidence;
    if (!isProbability(confidence)) return { ok: false };
    body = { answer: choice, confidence, probabilities };
  } else if (a.kind === "boolean") {
    const p = answer.noul;
    if (!isProbability(p)) return { ok: false };
    body = { answer: p >= decision.systemOne.threshold!, probability: p };
  } else return { ok: false };
  const { answer: decided, ...detail } = body;
  return { ok: true, answer: decided, text: JSON.stringify(body), detail };
}

/** A System One answer for trying the payment flow without a model: the first label for certain, or a probability of 0. */
export function mockSystemOneAnswer(question: SystemOneQuestion): Record<string, unknown> {
  if (question.type === "noul") return { type: "noul", noul: 0 };
  const labels = Object.keys(question.criteria);
  return { type: "choice", choice: labels[0], probabilities: Object.fromEntries(labels.map((label, i) => [label, i === 0 ? 1 : 0])), confidence: 1 };
}

/**
 * The per-million output price that makes one decision
 * (`DECISION_TOKENS_PER_UNIT` output tokens) cost exactly `perDecision`: the
 * same digits with the point moved three places.
 */
export function perDecisionToOutputPerMillion(perDecision: string): string | undefined {
  const m = /^(\d{1,9})(?:\.(\d{1,9}))?$/.exec(perDecision);
  if (!m) return undefined;
  const fraction = (m[2] ?? "").padEnd(3, "0");
  const whole = (m[1] + fraction.slice(0, 3)).replace(/^0+(?=\d)/, "");
  const rest = fraction.slice(3).replace(/0+$/, "");
  return rest ? `${whole}.${rest}` : whole;
}

/** What the model is told, placed after the provider's own system prompt. */
export function decisionInstruction(decision: DecisionConfig): string {
  const a = decision.answers;
  const shape =
    a.kind === "labels" ? `"answer" must be exactly one of: ${a.labels.map((label) => JSON.stringify(label)).join(", ")}.`
    : a.kind === "boolean" ? `"answer" must be true or false.`
    : a.kind === "number" ? `"answer" must be a number from ${a.min} to ${a.max}.`
    : `The object must meet this JSON Schema: ${JSON.stringify(decision.answerSchema)}`;
  return `Reply with one JSON object and nothing else.${a.kind === "schema" ? "" : ' It has one key, "answer".'} ${shape} No explanation, no other text.`;
}

/** The `response_format` an OpenAI-compatible server (Ollama, LM Studio, vLLM, OpenAI) takes for constrained output. */
export function decisionResponseFormat(decision: DecisionConfig): Record<string, unknown> {
  return { type: "json_schema", json_schema: { name: "decision", strict: true, schema: decision.answerSchema } };
}

/** The messages a decision call sends: the provider's prompt and the answer rule as the system message, then the buyer's. */
export function decisionMessages(decision: DecisionConfig, messages: readonly UpstreamMessage[], retry: boolean): UpstreamMessage[] {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content);
  const rule = decisionInstruction(decision);
  return [
    { role: "system", content: [...system, rule].join("\n\n") },
    ...messages.filter((m) => m.role !== "system"),
    ...(retry ? [{ role: "user", content: `Your last reply did not fit. ${rule}` }] : []),
  ];
}

/** Characters of input a decision call carries: every message the buyer sent, whatever its role. */
export function decisionInputChars(messages: readonly UpstreamMessage[]): number {
  return messages.reduce((total, m) => total + m.content.length, 0);
}

function parseJson(text: string): { ok: true; value: Json } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as Json };
  } catch {
    return { ok: false };
  }
}

/**
 * Reads a model's reply as a decision. A reply that is the JSON object is
 * taken as it is. For labels, yes/no and numbers a bare value is taken too
 * (`spam`, `"spam"`, `true`, `0.7`), since small models often drop the
 * wrapper; a label matches whatever its capital letters. Anything else is
 * not an answer. Thinking a model wrote before its answer is ignored.
 */
export function readDecision(decision: DecisionConfig, content: string): { ok: true; answer: Json; text: string } | { ok: false } {
  let text = content.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fenced) text = fenced[1].trim();
  if (!text || text.length > 16_384) return { ok: false };
  const parsed = parseJson(text);
  const a = decision.answers;
  if (a.kind === "schema") {
    if (!parsed.ok || !meetsDecisionSchema(decision.answerSchema, parsed.value)) return { ok: false };
    return { ok: true, answer: parsed.value, text: JSON.stringify(parsed.value) };
  }
  // The wrapped form, or the bare value.
  let value: unknown;
  if (parsed.ok && isRecord(parsed.value)) {
    if (Object.keys(parsed.value).length !== 1 || !Object.hasOwn(parsed.value, "answer")) return { ok: false };
    value = parsed.value.answer;
  } else value = parsed.ok ? parsed.value : text.replace(/^["'`]+|["'`.]+$/g, "").trim();
  let answer: Json | undefined;
  if (a.kind === "labels") {
    // A label made of digits ("1", "2") parses as a number when the model sends it bare.
    const said = typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;
    if (said !== undefined) answer = a.labels.find((label) => label.toLowerCase() === said.trim().toLowerCase());
  } else if (a.kind === "boolean") {
    if (typeof value === "boolean") answer = value;
    else if (typeof value === "string" && /^(true|yes)$/i.test(value.trim())) answer = true;
    else if (typeof value === "string" && /^(false|no)$/i.test(value.trim())) answer = false;
  } else {
    const n = typeof value === "number" ? value : typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
    if (Number.isFinite(n) && n >= a.min && n <= a.max) answer = n;
  }
  if (answer === undefined) return { ok: false };
  return { ok: true, answer, text: JSON.stringify({ answer }) };
}

/** A valid answer for trying the payment flow without a model: the first label, `false`, the range's low end. */
export function mockDecision(schema: unknown): Json {
  if (!isRecord(schema)) return null;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0] as Json;
  if ("const" in schema) return schema.const as Json;
  switch (schema.type) {
    case "boolean": return false;
    case "number":
    case "integer": return typeof schema.minimum === "number" ? schema.minimum : 0;
    case "string": return "x".repeat(typeof schema.minLength === "number" ? schema.minLength : 0);
    case "array": return [];
    case "null": return null;
    case "object": {
      const properties = isRecord(schema.properties) ? schema.properties : {};
      const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
      return Object.fromEntries(required.map((key) => [key, mockDecision(properties[key])]));
    }
    default: return null;
  }
}

/** The model answered twice with something outside the declared answers. Nothing is charged. */
export class DecisionInvalidError extends Error {
  constructor() {
    super("the model's answer was not one of the declared answers");
    this.name = "DecisionInvalidError";
  }
}

/** What the provider's public metadata and test page read about its decisions. No secrets. */
export function decisionMetadata(decision: DecisionConfig, pricePerDecision: string, currency: string, decisionsPerMinute: number | undefined): Record<string, unknown> {
  const a = decision.answers;
  return {
    unit: "decision",
    pricePerDecision,
    currency,
    answers: a.kind === "labels" ? { type: "labels", labels: a.labels } : a.kind === "boolean" ? { type: "boolean" } : a.kind === "number" ? { type: "number", min: a.min, max: a.max } : { type: "schema" },
    answerSchema: decision.answerSchema,
    maxInputChars: decision.maxInputChars,
    settlement: "budget",
    ...(decision.typicalLatencyMs !== undefined ? { typicalLatencyMs: decision.typicalLatencyMs } : {}),
    ...(decisionsPerMinute !== undefined ? { decisionsPerMinute } : {}),
    ...(decision.systemOne
      ? {
          systemOne: {
            question: decision.systemOne.question,
            descriptions: decision.systemOne.descriptions,
            returns: a.kind === "labels" ? "a probability for each label, and the model's own confidence in its choice" : "the probability that the answer is true",
            ...(decision.systemOne.threshold !== undefined ? { threshold: decision.systemOne.threshold, rule: `answer is true when probability is at or above ${decision.systemOne.threshold}` } : {}),
            calibration: "Probabilities are the model's own. The provider does not promise they are calibrated.",
          },
        }
      : {}),
    note: "The provider promises the shape of an answer, not that an answer is correct.",
  };
}
