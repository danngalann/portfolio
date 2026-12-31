import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isIPv4, isIPv6 } from "node:net";
import { dirname } from "node:path";

export const MAX_BODY_BYTES = 128 * 1024;
export const MAX_USER_MESSAGE_CHARS = 1_000;
// Answers come back as conversation history, so the same number caps both the
// answers we stream and the assistant messages we accept.
export const MAX_ANSWER_CHARS = 4_000;
// Sent to the model, because hidden reasoning is billed but never reaches the
// character count above. Visible text needs far fewer tokens than this; the
// rest leaves room for a model that reasons first.
export const MAX_ANSWER_TOKENS = 4_000;
// Ten questions and the nine answers between them.
export const MAX_CONVERSATION_MESSAGES = 19;
export const MAX_CONVERSATION_CHARS = 30_000;

const BURST_WINDOW_MS = 10 * 60_000;
const BURST_LIMIT = 10;
const VISITOR_WINDOW_MS = 24 * 60 * 60_000;
const VISITOR_LIMIT = 30;
const DEFAULT_DAILY_LIMIT = 200;

export type ChatMessage = { role: "user" | "assistant"; content: string };

export type RequestError =
  "invalid_request" | "message_too_long" | "conversation_too_long";

export type LimitError = "visitor_limit" | "daily_limit";

/** Reads the body, giving up as soon as it exceeds `maxBytes`. */
export async function readLimitedBody(
  req: Request,
  maxBytes = MAX_BODY_BYTES,
): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Accepts only plain user and assistant turns, so nobody can add a system message. */
export function parseConversation(
  raw: string,
): { messages: ChatMessage[]; lang: unknown } | { error: RequestError } {
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return { error: "invalid_request" };
  }
  if (!Array.isArray(body?.messages) || body.messages.length === 0) {
    return { error: "invalid_request" };
  }
  if (body.messages.length > MAX_CONVERSATION_MESSAGES) {
    return { error: "conversation_too_long" };
  }

  const messages: ChatMessage[] = [];
  let total = 0;
  for (const message of body.messages) {
    const role = message?.role;
    const content = message?.content;
    if (
      (role !== "user" && role !== "assistant") ||
      typeof content !== "string"
    ) {
      return { error: "invalid_request" };
    }
    if (role === "user" && content.length > MAX_USER_MESSAGE_CHARS) {
      return { error: "message_too_long" };
    }
    total += content.length;
    if (content.length > MAX_ANSWER_CHARS || total > MAX_CONVERSATION_CHARS) {
      return { error: "conversation_too_long" };
    }
    messages.push({ role, content });
  }

  const last = messages[messages.length - 1];
  if (last.role !== "user" || !last.content.trim()) {
    return { error: "invalid_request" };
  }
  return { messages, lang: body.lang };
}

/**
 * One IPv6 customer usually controls a whole /64, so counting single addresses
 * would let one visitor start afresh at will.
 */
export function visitorKey(ip: string): string {
  const address = ip.replace(/^::ffff:(?=\d+\.)/i, "").split("%")[0];
  if (isIPv4(address)) return address;
  if (!isIPv6(address)) return "unknown";
  const [head, tail = ""] = address.toLowerCase().split("::");
  const groups = head ? head.split(":") : [];
  if (address.includes("::")) {
    const end = tail ? tail.split(":") : [];
    while (groups.length + end.length < 8) groups.push("0");
    groups.push(...end);
  }
  return groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":");
}

/**
 * Counts accepted questions. The daily total is saved to a file, so restarts
 * and deployments do not reset it. Visitor counts are only kept in memory: a
 * restart clears them, and no visitor address is ever written to disk.
 *
 * `take` is synchronous on purpose: checking and counting cannot interleave
 * with another request. This assumes one server process, as in production.
 */
export class ChatLimiter {
  private visitors = new Map<string, number[]>();
  private day = "";
  private total = 0;
  private stateFile: string;
  private dailyLimit: number;

  constructor(stateFile: string, dailyLimit = DEFAULT_DAILY_LIMIT) {
    this.stateFile = stateFile;
    this.dailyLimit = dailyLimit;
    try {
      const state = JSON.parse(readFileSync(stateFile, "utf8"));
      if (
        typeof state?.day !== "string" ||
        !Number.isSafeInteger(state.total) ||
        state.total < 0
      ) {
        throw new Error("Unexpected content");
      }
      this.day = state.day;
      this.total = state.total;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error("Chat limits: could not read the daily total", error);
      }
    }
  }

  take(
    visitor: string,
    now = Date.now(),
  ): { error: LimitError; retryAfter: number } | null {
    const day = new Date(now).toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.total = 0;
      for (const [key, times] of this.visitors) {
        if (times[times.length - 1] <= now - VISITOR_WINDOW_MS) {
          this.visitors.delete(key);
        }
      }
    }

    const times = (this.visitors.get(visitor) ?? []).filter(
      (time) => time > now - VISITOR_WINDOW_MS,
    );
    const waits = [
      [times[times.length - VISITOR_LIMIT], VISITOR_WINDOW_MS],
      [times[times.length - BURST_LIMIT], BURST_WINDOW_MS],
    ].map(([oldest, window]) =>
      oldest === undefined ? 0 : oldest + window - now,
    );
    const wait = Math.max(...waits);
    if (wait > 0) {
      return { error: "visitor_limit", retryAfter: Math.ceil(wait / 1000) };
    }

    if (this.total >= this.dailyLimit) {
      const midnight = Date.parse(`${day}T00:00:00Z`) + 24 * 60 * 60_000;
      return {
        error: "daily_limit",
        retryAfter: Math.ceil((midnight - now) / 1000),
      };
    }

    this.visitors.set(visitor, [...times, now]);
    this.total += 1;
    this.save();
    return null;
  }

  private save() {
    try {
      mkdirSync(dirname(this.stateFile), { recursive: true });
      const temporary = `${this.stateFile}.tmp`;
      writeFileSync(
        temporary,
        JSON.stringify({ day: this.day, total: this.total }),
      );
      renameSync(temporary, this.stateFile);
    } catch (error) {
      // The limit still applies in memory, but a restart would reset it.
      console.error("Chat limits: could not save the daily total", error);
    }
  }
}

/** `CHAT_DAILY_LIMIT=0` closes the chat; anything invalid uses the default. */
export function dailyLimitFrom(value: string | undefined): number {
  return value && /^\d+$/.test(value) ? Number(value) : DEFAULT_DAILY_LIMIT;
}
