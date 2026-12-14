export type TakeKind = "evidence" | "theory" | "wildcard";
export type ReadNote = { line: string; why: string; kind?: TakeKind };
export type Reading = { context: string; notes: ReadNote[]; order: string[] };

const MAX_NOTES = 3;
const MAX_WHY = 280;
const MAX_CONTEXT = 240;
const MAX_ORDER = 80;
const KINDS: TakeKind[] = ["evidence", "theory", "wildcard"];

export function readMessages(input: {
  source: string;
  kept: string[];
  lines: string[];
  origins: { word: string; origin: string }[];
  about: string;
}): { system: string; user: string } {
  const origins =
    input.origins.length === 0
      ? "No etymology notes were supplied."
      : input.origins.map((o) => `${o.word}: ${o.origin}`).join("\n");
  return {
    system: [
      "You sort perfect anagrams into three takes on the subject: a reported fact, a contested theory, and a wildcard.",
      "Reply with JSON only: {\"context\":\"...\",\"notes\":[{\"line\":\"...\",\"kind\":\"evidence|theory|wildcard\",\"why\":\"...\"}],\"order\":[\"...\"]}",
      "Rules:",
      "- At most one note of each kind. Omit a kind rather than force it.",
      "- evidence: a fact a careful reader could check in reporting. Name the fact and why this line bears on it. If you are not confident it was reported, omit evidence. Never put a rumor, a theory, or a guess here.",
      "- theory: a contested or conspiratorial claim people actually argue. The sentence must say it is contested.",
      "- wildcard: a third connection that is clever or eerie. The sentence must say it is a stretch. Not offered as fact.",
      "- The why names that connection. Do not say the line rearranges the source, uses the same letters, or matches the note. Every candidate already does.",
      "- Copy each line exactly from the candidate list.",
      "- order starts with the notes you kept, evidence then theory then wildcard, then other candidates with a real tie to the subject, most relevant first. At most 80. If the reader wrote no note, order is an empty array.",
      "- context is one sentence naming what this is about. No new factual claim in context. The claims live in the notes.",
      "- One sentence each. Plain words.",
    ].join("\n"),
    user: [
      `Source: ${input.source}`,
      input.kept.length ? `Kept words: ${input.kept.join(", ")}` : "Kept words: none",
      input.about ? `Reader note: ${input.about}` : "Reader note: none. Judge the source phrase itself.",
      "",
      "Origins:",
      origins,
      "",
      "Candidates:",
      input.lines.map((line) => `- ${line}`).join("\n"),
    ].join("\n"),
  };
}

export function followMessages(input: {
  source: string;
  about: string;
  notes: ReadNote[];
  lines: string[];
  question: string;
  earlier: { q: string; a: string }[];
}): { system: string; user: string } {
  const chosen =
    input.notes.length === 0
      ? "No lines were marked."
      : input.notes.map((n) => `${n.kind ? `${n.kind}: ` : ""}${n.line} — ${n.why}`).join("\n");
  const earlier =
    input.earlier.length === 0
      ? ""
      : input.earlier.map((t) => `Q: ${t.q}\nA: ${t.a}`).join("\n");
  return {
    system: [
      "You are answering a follow-up about one anagram reading.",
      "Reply with JSON only: {\"reply\":\"...\"}",
      "Any candidate line is in bounds, including ones you did not mark.",
      "If you state a fact, say it is reported. If you state a contested claim, say it is contested. If you are guessing, say it is a stretch. Do not present a theory as reported fact.",
      "One or two sentences. If the question is not about this phrase, the note, or these candidates, reply is exactly: That sits outside this phrase.",
    ].join("\n"),
    user: [
      `Source: ${input.source}`,
      input.about ? `Reader note: ${input.about}` : "Reader note: none",
      "",
      "Marked:",
      chosen,
      "",
      "Candidates:",
      input.lines.length ? input.lines.map((line) => `- ${line}`).join("\n") : "none",
      earlier ? `\nEarlier:\n${earlier}\n` : "",
      `Question: ${input.question}`,
    ].join("\n"),
  };
}

export function parseReading(raw: string, allowed: string[]): Reading {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return { context: "", notes: [], order: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return { context: "", notes: [], order: [] };
  }
  const body = parsed as { context?: unknown; notes?: unknown; order?: unknown };
  const context = String(body.context || "").replace(/\s+/g, " ").trim().slice(0, MAX_CONTEXT);
  const notes = Array.isArray(body.notes) ? body.notes : [];
  const ok = new Set(allowed.map((line) => line.toLowerCase()));
  const out: ReadNote[] = [];
  const seen = new Set<string>();
  for (const item of notes) {
    if (!item || typeof item !== "object") continue;
    const line = String((item as { line?: unknown }).line || "").replace(/\s+/g, " ").trim();
    const why = String((item as { why?: unknown }).why || "").replace(/\s+/g, " ").trim();
    const kind = String((item as { kind?: unknown }).kind || "").toLowerCase();
    const key = line.toLowerCase();
    if (!ok.has(key) || !why || seen.has(key)) continue;
    if (!KINDS.includes(kind as TakeKind)) continue;
    if (out.some((note) => note.kind === kind)) continue;
    seen.add(key);
    out.push({ line, why: why.slice(0, MAX_WHY), kind: kind as TakeKind });
    if (out.length >= MAX_NOTES) break;
  }
  out.sort((a, b) => KINDS.indexOf(a.kind!) - KINDS.indexOf(b.kind!));
  const order: string[] = [];
  const ordered = new Set<string>();
  const push = (line: string) => {
    const key = line.toLowerCase();
    if (!ok.has(key) || ordered.has(key)) return;
    ordered.add(key);
    order.push(allowed.find((row) => row.toLowerCase() === key) || line);
  };
  for (const note of out) push(note.line);
  const rawOrder = Array.isArray(body.order) ? body.order : [];
  for (const item of rawOrder) {
    push(String(item || "").replace(/\s+/g, " ").trim());
    if (order.length >= MAX_ORDER) break;
  }
  return { context, notes: out, order };
}

export function parseFollow(raw: string): string {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(raw.slice(start, end + 1)) as { reply?: unknown };
      const reply = String(parsed.reply || "").replace(/\s+/g, " ").trim();
      if (reply) return reply.slice(0, 400);
    } catch {
      /* fall through */
    }
  }
  return raw.replace(/\s+/g, " ").trim().slice(0, 400);
}
