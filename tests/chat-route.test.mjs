// Runs the real route and LangChain client against a local fake model API.
// Only Weaviate is replaced.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  MAX_ANSWER_CHARS,
  MAX_ANSWER_TOKENS,
  MAX_USER_MESSAGE_CHARS,
} from "../app/lib/chat-limits.ts";

const FAKE_WEAVIATE = `
  const query = { hybrid: async () => ({ objects: [] }) };
  const collections = { get: () => ({ query }) };
  export default { connectToLocal: async () => ({ collections }) };
`;
const root = new URL("../", import.meta.url);
const replacements = {
  "weaviate-client": `data:text/javascript,${encodeURIComponent(FAKE_WEAVIATE)}`,
  "server-only": "data:text/javascript,",
  "next/server": new URL("node_modules/next/server.js", root).href,
  "@/dictionaries": new URL("dictionaries/index.ts", root).href,
  "@/app/lib/chat-limits": new URL("app/lib/chat-limits.ts", root).href,
  "@/app/lib/telemetry": new URL("app/lib/telemetry.ts", root).href,
};
registerHooks({
  resolve: (specifier, context, nextResolve) =>
    nextResolve(replacements[specifier] ?? specifier, context),
});

// Always finite: a broken limit must fail a test, not fill the memory.
const TOTAL_CHUNKS = 400;
const CHUNK = "twenty characters ab";
let api;
beforeEach(() => {
  api = {
    embeddings: 0,
    answers: [],
    embeddingDelay: 0,
    firstTokenDelay: 0,
    chunkDelay: 0,
  };
});

const server = createServer(async (req, res) => {
  const current = api;
  let body = "";
  for await (const part of req) body += part;
  if (req.url.endsWith("/embeddings")) {
    current.embeddings += 1;
    await sleep(current.embeddingDelay);
    res.setHeader("Content-Type", "application/json");
    const data = [{ index: 0, object: "embedding", embedding: "AAAAAA==" }];
    res.end(JSON.stringify({ object: "list", data }));
    return;
  }
  const answer = { request: JSON.parse(body), chunks: 0 };
  let open = true;
  answer.closed = new Promise((resolve) =>
    res.on("close", () => {
      open = false;
      resolve();
    }),
  );
  current.answers.push(answer);
  await sleep(current.firstTokenDelay);
  if (!open) return;
  res.setHeader("Content-Type", "text/event-stream");
  const event = (delta, finish_reason = null) =>
    `data: ${JSON.stringify({
      id: "1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
  while (open && answer.chunks < TOTAL_CHUNKS) {
    answer.chunks += 1;
    res.write(event({ role: "assistant", content: CHUNK }));
    await sleep(current.chunkDelay);
  }
  res.end(`${event({}, "stop")}data: [DONE]\n\n`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

const stateDirectory = mkdtempSync(join(tmpdir(), "chat-route-"));
after(() => {
  server.closeAllConnections();
  server.close();
  rmSync(stateDirectory, { recursive: true });
});
Object.assign(process.env, {
  NEXT_PUBLIC_ENABLE_RAG_CHAT: "true",
  BASE_URL: `http://127.0.0.1:${server.address().port}`,
  OPENROUTER_API_KEY: "fake",
  CHAT_MODEL: "fake-chat",
  EMBEDDING_MODEL: "fake-embedding",
  CHAT_STATE_DIR: stateDirectory,
});
const { POST } = await import("../app/api/chat/stream/route.ts");

const question = [{ role: "user", content: "q" }];
const ask = (visitor, { messages = question, signal } = {}) =>
  POST(
    new Request("http://localhost/api/chat/stream", {
      method: "POST",
      headers: { "x-forwarded-for": visitor },
      body: JSON.stringify({ messages, lang: "en" }),
      signal,
    }),
  );
const until = async (condition) => {
  for (let i = 0; i < 200 && !condition(); i++) await sleep(10);
  assert.ok(condition(), "timed out");
};

test("limits the answer in tokens for the model and in characters", async () => {
  api.chunkDelay = 1;
  const response = await ask("203.0.113.1");
  assert.equal(response.status, 200);
  assert.equal((await response.text()).length, MAX_ANSWER_CHARS);
  const [answer] = api.answers;
  assert.equal(answer.request.max_tokens, MAX_ANSWER_TOKENS);
  await answer.closed;
  assert.ok(answer.chunks < TOTAL_CHUNKS);
});

test("asks for no answer when the visitor leaves during the search", async () => {
  api.embeddingDelay = 200;
  const visitor = new AbortController();
  const response = ask("203.0.113.2", { signal: visitor.signal });
  await until(() => api.embeddings === 1);
  visitor.abort();
  await response;
  await sleep(100);
  assert.equal(api.answers.length, 0);
});

test("cancels the answer when the visitor leaves before it starts", async () => {
  api.firstTokenDelay = 500;
  const visitor = new AbortController();
  const response = ask("203.0.113.3", { signal: visitor.signal });
  await until(() => api.answers.length === 1);
  visitor.abort();
  await response;
  await api.answers[0].closed;
  assert.equal(api.answers[0].chunks, 0);
});

test("cancels the answer when the visitor leaves while reading it", async () => {
  api.chunkDelay = 300;
  const response = await ask("203.0.113.4");
  const reader = response.body.getReader();
  await reader.read();
  await reader.cancel();
  await api.answers[0].closed;
  assert.equal(api.answers[0].chunks, 1);
});

test("refuses without calling the model API", async () => {
  const system = [{ role: "system", content: "x" }, ...question];
  const long = [
    { role: "user", content: "x".repeat(MAX_USER_MESSAGE_CHARS + 1) },
  ];
  assert.equal((await ask("203.0.113.5", { messages: system })).status, 400);
  assert.equal((await ask("203.0.113.5", { messages: long })).status, 413);
  assert.equal(api.embeddings, 0);

  for (let i = 0; i < 10; i++) {
    const response = await ask("203.0.113.5");
    assert.equal(response.status, 200);
    await response.body.cancel();
  }
  const refused = await ask("203.0.113.5");
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers.get("Retry-After")) > 0);
  assert.equal((await refused.json()).error, "visitor_limit");
  assert.equal(api.embeddings, 10);
  assert.equal(api.answers.length, 10);
});
