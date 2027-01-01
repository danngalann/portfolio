import { NextResponse } from "next/server";
import weaviate from "weaviate-client";
import { ChatOpenAI, OpenAIEmbeddings } from "@langchain/openai";
import type { Document } from "@langchain/core/documents";
import {
  ChatLimiter,
  type LimitError,
  MAX_ANSWER_CHARS,
  MAX_ANSWER_TOKENS,
  type RequestError,
  dailyLimitFrom,
  parseConversation,
  readLimitedBody,
  visitorKey,
} from "@/app/lib/chat-limits";
import { clientIp, emitTelemetry, requestContext } from "@/app/lib/telemetry";
import { defaultLocale, locales } from "@/dictionaries";

const MAX_LOGGED_QUERY_LENGTH = 1000;
const RETRIEVED_DOCUMENTS = 5;

// Created on first use, not on import, because `next build` imports this file.
let limiter: ChatLimiter | undefined;

function getLimiter(): ChatLimiter {
  limiter ??= new ChatLimiter(
    `${process.env.CHAT_STATE_DIR || ".chat-state"}/daily-total.json`,
    dailyLimitFrom(process.env.CHAT_DAILY_LIMIT),
  );
  return limiter;
}

function logChatQuery(
  req: Request,
  body: unknown,
  status: "accepted" | "disabled" | RequestError | LimitError,
) {
  try {
    const { messages, lang } = (body ?? {}) as {
      messages?: { role?: string; content?: unknown }[];
      lang?: unknown;
    };
    const last = Array.isArray(messages) ? messages[messages.length - 1] : null;
    emitTelemetry({
      event: "chat_query",
      status,
      ...requestContext(req.headers),
      lang: typeof lang === "string" ? lang.slice(0, 16) : undefined,
      turns: Array.isArray(messages)
        ? messages.filter((message) => message?.role === "user").length
        : undefined,
      query:
        typeof last?.content === "string"
          ? last.content.slice(0, MAX_LOGGED_QUERY_LENGTH)
          : undefined,
    });
  } catch {
    // Logging must never break the chat.
  }
}

function parseJson(raw: string | null): unknown {
  try {
    return JSON.parse(raw ?? "");
  } catch {
    return null;
  }
}

export async function POST(req: Request) {
  const raw = await readLimitedBody(req);

  if (process.env.NEXT_PUBLIC_ENABLE_RAG_CHAT !== "true") {
    logChatQuery(req, parseJson(raw), "disabled");
    return NextResponse.json(
      { error: "RAG chat is disabled." },
      { status: 403 },
    );
  }

  const conversation =
    raw === null
      ? { error: "conversation_too_long" as const }
      : parseConversation(raw);
  if ("error" in conversation) {
    logChatQuery(req, null, conversation.error);
    return NextResponse.json(
      { error: conversation.error },
      { status: conversation.error === "invalid_request" ? 400 : 413 },
    );
  }

  const { messages } = conversation;
  const lang =
    locales.find((locale) => locale === conversation.lang) ?? defaultLocale;

  const refusal = getLimiter().take(visitorKey(clientIp(req.headers)));
  logChatQuery(req, { messages, lang }, refusal?.error ?? "accepted");
  if (refusal) {
    return NextResponse.json(
      { error: refusal.error },
      { status: 429, headers: { "Retry-After": String(refusal.retryAfter) } },
    );
  }

  // Extract latest user message
  let userQuery = messages[messages.length - 1].content;

  // In a multi-message conversation, extract the first query as well for better context
  if (messages.length > 2) {
    const firstUserMessage = messages.find(
      (msg) => msg.role === "user",
    )?.content;
    if (firstUserMessage) {
      // Prepend first user message to current query for context
      // This helps in cases where the conversation builds on the initial question
      // without needing to re-ask it each time.
      userQuery = `${firstUserMessage}\n\nFollow-up: ${userQuery}`;
    }
  }

  // Setup vector store and embeddings
  const client = await weaviate.connectToLocal({
    host: process.env.WEAVIATE_HOST,
    port: process.env.WEAVIATE_PORT
      ? parseInt(process.env.WEAVIATE_PORT)
      : 1564,
  });

  const embeddings = new OpenAIEmbeddings({
    model: process.env.EMBEDDING_MODEL,
    configuration: {
      baseURL: process.env.BASE_URL,
      apiKey: process.env.OPENROUTER_API_KEY,
    },
  });

  const collectionName = `Corpus_${lang}`;

  // Get the collection
  const collection = client.collections.get(collectionName);

  // Embed the query for vector search
  const queryVector = await embeddings.embedQuery(userQuery);

  // Perform hybrid search (BM25 + vector search)
  // alpha: 0 = pure BM25, 1 = pure vector, 0.5 = balanced, 0.75 = favor vector
  const response = await collection.query.hybrid(userQuery, {
    limit: RETRIEVED_DOCUMENTS,
    returnMetadata: ["score"],
    vector: queryVector,
    alpha: 0.75, // Favors semantic search while still considering keyword matching
  });

  // Convert Weaviate results to LangChain Document format
  const ragResults: Document[] = response.objects.map((obj: any) => ({
    pageContent: obj.properties.text || "",
    metadata: {
      type: obj.properties.type,
      key: obj.properties.key,
      company: obj.properties.company,
      section: obj.properties.section,
      lang: obj.properties.lang,
      score: obj.metadata?.score,
    },
  }));

  // Build RAG context
  const contextText = ragResults
    .map((doc, i) => `(${i + 1}) ${doc.pageContent}`)
    .join("\n");

  // LLM model
  const model = new ChatOpenAI({
    model: process.env.CHAT_MODEL,
    configuration: {
      baseURL: process.env.BASE_URL,
      apiKey: process.env.OPENROUTER_API_KEY,
    },
    streaming: true,
    maxTokens: MAX_ANSWER_TOKENS,
  });

  // RAG-augmented system message
  const systemMessage = {
    role: "system",
    content: `
      You are a chatbot that leverages retrieved documents to provide accurate answers.
      You answer user queries using the retrieved context provided below.
      The provided context related to the professional and life experience of a human named Daniel.
      If the context does not contain relevant information, answer normally.
      Answer in plain-text only. No markdown. Your answers are professional and informative, containing at least a few sentences.
      Never mention the context directly in your answers; act as if you know this information already.
      Politely decline to answer if the question is not related to Daniel's experience, and prompt the user to ask relevant questions.

      Context:
      ${contextText}
    `.trim(),
  };

  const chat_history = [systemMessage, ...messages];

  // Stops the paid request when the visitor leaves or the answer is too long.
  // Cancelling the response only works once it has started, so req.signal
  // covers a visitor who leaves before that.
  const upstream = new AbortController();
  const signal = AbortSignal.any([req.signal, upstream.signal]);
  let stream: Awaited<ReturnType<typeof model.stream>>;
  try {
    stream = await model.stream(chat_history, { signal });
  } catch (error) {
    if (!req.signal.aborted) throw error;
    return new NextResponse(null, { status: 499 }); // Nobody is left to read it.
  }

  const encoder = new TextEncoder();

  const readable = new ReadableStream({
    async pull(controller) {
      let remaining = MAX_ANSWER_CHARS;
      try {
        for await (const chunk of stream) {
          const text = chunk.text.slice(0, remaining);
          controller.enqueue(encoder.encode(text));
          remaining -= text.length;
          if (remaining === 0) break;
        }
        controller.close();
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        upstream.abort();
      }
    },
    cancel() {
      upstream.abort();
    },
  });

  return new NextResponse(readable, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Transfer-Encoding": "chunked",
    },
  });
}
