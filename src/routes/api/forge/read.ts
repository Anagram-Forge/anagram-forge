import { createFileRoute } from "@tanstack/react-router";
import { fillEtymology } from "@/lib/anagram/define";
import {
  followMessages,
  parseFollow,
  parseReading,
  readMessages,
  type ReadNote,
} from "@/lib/anagram/read-why";
import { isAdminHandle, userFromToken } from "@/lib/forge-db";
import {
  FAIL_NOTE,
  LIMIT_LINE,
  cachedFollow,
  cachedReading,
  claimFailureNote,
  markRead,
  noteCall,
  noteFailure,
  readsLeft,
  storeFollow,
  storeReading,
  type TokenUse,
} from "@/lib/read-store";
import { envGet } from "@/lib/turnstile";

const MODEL = "grok-4.3";

function cookieOf(request: Request): string | null {
  const raw = request.headers.get("cookie") || "";
  const m = raw.match(/(?:^|;\s*)af_session=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

function cleanWord(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z]/g, "").slice(0, 21);
}

function cleanLine(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, 80);
}

function cleanAbout(raw: unknown): string {
  return String(raw || "").replace(/\s+/g, " ").trim().slice(0, 400);
}

async function digest(value: unknown): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function complete(
  key: string,
  model: string,
  system: string,
  user: string,
  max: number,
  effort: "none" | "low" = "none",
): Promise<{ text: string; usage: TokenUse }> {
  const res = await fetch("https://api.x.ai/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      reasoning_effort: effort,
      max_tokens: max,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
    signal: AbortSignal.timeout(50_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(detail.slice(0, 180) || `xAI ${res.status}`);
  }
  const data = (await res.json()) as {
    choices?: { message?: { content?: string | null; reasoning_content?: string | null } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };
  const message = data.choices?.[0]?.message;
  let text = message?.content || "";
  if (!text.trim()) {
    const thought = message?.reasoning_content || "";
    const start = thought.indexOf("{");
    const end = thought.lastIndexOf("}");
    if (start >= 0 && end > start) text = thought.slice(start, end + 1);
  }
  const prompt = Number(data.usage?.prompt_tokens) || 0;
  const completion = Number(data.usage?.completion_tokens) || 0;
  return {
    text,
    usage: {
      prompt,
      completion,
      total: Number(data.usage?.total_tokens) || prompt + completion,
    },
  };
}

function temperReason(err: unknown): string {
  const msg = err instanceof Error ? err.message : "";
  if (/aborted|timeout/i.test(msg)) return "Temper took too long.";
  const start = msg.indexOf("{");
  if (start >= 0) {
    try {
      const parsed = JSON.parse(msg.slice(start)) as { error?: { message?: string } | string };
      const text = typeof parsed.error === "string" ? parsed.error : parsed.error?.message || "";
      if (text) return text.replace(/\s+/g, " ").trim().slice(0, 180);
    } catch {
      /* keep the plain line */
    }
  }
  return "Temper didn’t come back.";
}

async function mailFailures(n: number) {
  try {
    const url = await envGet("MAIL_WORKER_URL");
    const key = await envGet("MAIL_KEY");
    if (!url || !key) return;
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mail-key": key },
      body: JSON.stringify({
        kind: "note",
        subject: "Temper failing",
        message: `${n} times today, Temper failed. The model refused or did not answer.`,
      }),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    /* the reader's answer still stands or fails on its own */
  }
}

async function failRead() {
  const n = await noteFailure();
  if (n === FAIL_NOTE && (await claimFailureNote())) await mailFailures(n);
}

async function roomFor(handle: string): Promise<{ unlimited: true } | { left: number } | null> {
  if (await isAdminHandle(handle)) return { unlimited: true };
  const left = await readsLeft(handle);
  if (left <= 0) return null;
  return { left };
}

async function charge(handle: string): Promise<{ unlimited: true } | { left: number }> {
  if (await isAdminHandle(handle)) return { unlimited: true };
  return { left: await markRead(handle) };
}

export const Route = createFileRoute("/api/forge/read")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const user = await userFromToken(cookieOf(request));
        if (!user) return Response.json({ ok: false, signedIn: false });
        if (await isAdminHandle(user.handle)) return Response.json({ ok: true, signedIn: true, unlimited: true });
        return Response.json({ ok: true, signedIn: true, left: await readsLeft(user.handle) });
      },
      POST: async ({ request }) => {
        const user = await userFromToken(cookieOf(request));
        if (!user) return Response.json({ ok: false, reason: "Sign in first." }, { status: 401 });

        let body: {
          source?: string;
          kept?: unknown;
          lines?: unknown;
          about?: unknown;
          question?: unknown;
          notes?: unknown;
          earlier?: unknown;
          deeper?: unknown;
        };
        try {
          body = (await request.json()) as typeof body;
        } catch {
          return Response.json({ ok: false, reason: "Bad request." }, { status: 400 });
        }

        const source = String(body.source || "").replace(/\s+/g, " ").trim().slice(0, 80);
        const about = cleanAbout(body.about);
        const kept = Array.isArray(body.kept)
          ? [...new Set(body.kept.map((w) => cleanWord(String(w))).filter((w) => w.length >= 2))].slice(0, 5)
          : [];
        const lines = Array.isArray(body.lines)
          ? [...new Set(body.lines.map((w) => cleanLine(String(w))).filter(Boolean))].slice(0, 240)
          : [];
        if (!source) return Response.json({ ok: false, reason: "Nothing to read yet." }, { status: 400 });

        const apiKey = await envGet("XAI_API_KEY");
        if (!apiKey) {
          return Response.json({ ok: false, reason: "Temper isn’t connected yet." }, { status: 503 });
        }
        const model = MODEL;
        const question = String(body.question || "").replace(/\s+/g, " ").trim().slice(0, 240);
        const deeper = body.deeper === true && !question;

        if (question) {
          const notes = Array.isArray(body.notes)
            ? body.notes
                .map((item) => {
                  if (!item || typeof item !== "object") return null;
                  const line = cleanLine(String((item as { line?: unknown }).line || ""));
                  const why = String((item as { why?: unknown }).why || "").replace(/\s+/g, " ").trim().slice(0, 280);
                  const kind = String((item as { kind?: unknown }).kind || "").toLowerCase();
                  const take = kind === "evidence" || kind === "theory" || kind === "wildcard" ? kind : undefined;
                  return line && why ? { line, why, ...(take ? { kind: take } : {}) } : null;
                })
                .filter((item): item is ReadNote => !!item)
                .slice(0, 3)
            : [];
          const earlier = Array.isArray(body.earlier)
            ? body.earlier
                .map((item) => {
                  if (!item || typeof item !== "object") return null;
                  const q = String((item as { q?: unknown }).q || "").replace(/\s+/g, " ").trim().slice(0, 240);
                  const a = String((item as { a?: unknown }).a || "").replace(/\s+/g, " ").trim().slice(0, 400);
                  return q && a ? { q, a } : null;
                })
                .filter((item): item is { q: string; a: string } => !!item)
                .slice(-4)
            : [];
          const cacheKey = await digest({ source: source.toLowerCase(), about, notes, lines, earlier, question, model });
          const cached = await cachedFollow(cacheKey);
          if (cached) {
            const room = (await isAdminHandle(user.handle)) ? { unlimited: true as const } : { left: await readsLeft(user.handle) };
            return Response.json({ ok: true, reply: cached, cached: true, ...room });
          }
          if (!(await roomFor(user.handle))) return Response.json({ ok: false, reason: LIMIT_LINE, left: 0 }, { status: 429 });
          try {
            const messages = followMessages({ source, about, notes, lines, question, earlier });
            const done = await complete(apiKey, model, messages.system, messages.user, 400);
            await noteCall(user.handle, done.usage);
            const reply = parseFollow(done.text);
            if (!reply) {
              await failRead();
              return Response.json({ ok: false, reason: "Temper didn’t come back." }, { status: 502 });
            }
            await storeFollow(cacheKey, reply);
            const room = await charge(user.handle);
            return Response.json({ ok: true, reply, cached: false, ...room });
          } catch (err) {
            await failRead();
            return Response.json({ ok: false, reason: temperReason(err) }, { status: 502 });
          }
        }

        if (lines.length === 0) {
          return Response.json({ ok: false, reason: "Nothing to read yet." }, { status: 400 });
        }

        const cacheKey = await digest({ source: source.toLowerCase(), kept, lines, about, model, effort: deeper ? "low" : "none" });
        const cached = await cachedReading(cacheKey);
        if (cached) {
          return Response.json({
            ok: true,
            context: about ? cached.context : "",
            notes: cached.notes,
            order: about ? cached.order || [] : [],
            cached: true,
            ...((await isAdminHandle(user.handle)) ? { unlimited: true } : { left: await readsLeft(user.handle) }),
          });
        }
        if (!(await roomFor(user.handle))) return Response.json({ ok: false, reason: LIMIT_LINE, left: 0 }, { status: 429 });

        const words = [...kept, ...source.split(/\s+/).map(cleanWord)]
          .filter((w, i, all) => w.length >= 2 && all.indexOf(w) === i)
          .slice(0, 8);
        const origins = (
          await Promise.all(
            words.map(async (word) => {
              try {
                const origin = await Promise.race([
                  fillEtymology(word),
                  new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2500)),
                ]);
                return origin ? { word, origin: origin.slice(0, 280) } : null;
              } catch {
                return null;
              }
            }),
          )
        ).filter((row): row is { word: string; origin: string } => !!row);

        try {
          const messages = readMessages({ source, kept, lines, origins, about });
          const done = await complete(apiKey, model, messages.system, messages.user, deeper ? 4000 : 1400, deeper ? "low" : "none");
          await noteCall(user.handle, done.usage);
          if (!done.text.trim()) {
            await failRead();
            return Response.json({ ok: false, reason: "Temper didn’t come back." }, { status: 502 });
          }
          const reading = parseReading(done.text, lines);
          if (!about) {
            reading.context = "";
            reading.order = [];
          }
          await storeReading(cacheKey, reading);
          const room = await charge(user.handle);
          return Response.json({ ok: true, ...reading, cached: false, ...room });
        } catch (err) {
          await failRead();
          return Response.json({ ok: false, reason: temperReason(err) }, { status: 502 });
        }
      },
    },
  },
});
