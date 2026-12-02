import { randomBytes } from "node:crypto";
import { computeRequestFingerprint } from "./matcher.js";
import { extractTokenUsage } from "./pricing.js";
import { scrubHeaders, scrubText, scrubUrl, type ScrubOptions } from "./scrubber.js";
import { CassetteStore } from "./store.js";
import type { CassetteEntry, MatchStrategy, StreamChunk, TapeMode } from "./types.js";

export interface TapeFetchOptions {
  readonly cassettePath: string;
  readonly mode?: TapeMode;
  readonly strategy?: MatchStrategy;
  readonly streamSpeed?: "instant" | number;
  readonly scrub?: ScrubOptions;
  readonly upstreamFetch?: typeof fetch;
  readonly onEvent?: (event: { type: "hit" | "record" | "miss"; fingerprint: string; url: string }) => void;
}

function headersToRecord(init?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!init) return out;
  const h = new Headers(init);
  h.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function isStreamingResponse(headers: Record<string, string>): boolean {
  const ct = (headers["content-type"] ?? headers["Content-Type"] ?? "").toLowerCase();
  return ct.includes("text/event-stream") || ct.includes("application/x-ndjson");
}

function replayEntryAsResponse(entry: CassetteEntry, streamSpeed: "instant" | number): Response {
  const headers = new Headers(entry.response.headers);
  headers.set("x-tokentape-replay", "HIT");
  headers.set("x-tokentape-entry-id", entry.id);
  headers.delete("content-encoding");
  headers.delete("content-length");

  if (entry.response.streaming && entry.response.chunks) {
    const chunks = entry.response.chunks;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const chunk of chunks) {
          if (streamSpeed !== "instant" && streamSpeed > 0 && chunk.delayMs > 0) {
            const delay = Math.max(0, Math.round(chunk.delayMs / streamSpeed));
            if (delay > 0) {
              await new Promise((r) => setTimeout(r, delay));
            }
          }
          controller.enqueue(encoder.encode(chunk.data));
        }
        controller.close();
      },
    });
    return new Response(stream, {
      status: entry.response.status,
      statusText: entry.response.statusText,
      headers,
    });
  }

  return new Response(entry.response.body ?? "", {
    status: entry.response.status,
    statusText: entry.response.statusText,
    headers,
  });
}

export function createTapeFetch(options: TapeFetchOptions): {
  fetch: typeof fetch;
  store: CassetteStore;
} {
  const store = new CassetteStore(options.cassettePath);
  const mode: TapeMode = options.mode ?? "auto";
  const strategy: MatchStrategy = options.strategy ?? "canonical";
  const streamSpeed = options.streamSpeed ?? "instant";
  const baseFetch = options.upstreamFetch ?? globalThis.fetch;

  const tapeFetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const method = req.method;
    const url = req.url;
    const bodyText =
      method === "GET" || method === "HEAD" ? undefined : await req.clone().text();
    const reqHeaders = headersToRecord(req.headers);

    if (mode === "passthrough") {
      return baseFetch(input, init);
    }

    const fingerprint = computeRequestFingerprint({
      method,
      url,
      body: bodyText,
      strategy,
    });

    if (mode === "replay" || mode === "auto") {
      const existing = store.findNextHttp(fingerprint);
      if (existing) {
        options.onEvent?.({ type: "hit", fingerprint, url });
        return replayEntryAsResponse(existing, streamSpeed);
      }
      if (mode === "replay") {
        options.onEvent?.({ type: "miss", fingerprint, url });
        throw new Error(
          `[tokentape] Cassette miss in replay mode for ${method} ${scrubUrl(url)} (fingerprint=${fingerprint}). Run in record or auto mode to capture it.`,
        );
      }
    }

    const startedAt = performance.now();
    const upstreamRes = await baseFetch(req);
    const resHeaders = headersToRecord(upstreamRes.headers);
    const streaming = isStreamingResponse(resHeaders);
    const entryId = `tt_${randomBytes(6).toString("hex")}`;

    if (streaming && upstreamRes.body) {
      const chunks: StreamChunk[] = [];
      let lastChunkAt = performance.now();
      const decoder = new TextDecoder();
      const reader = upstreamRes.body.getReader();

      const passthroughStream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            const flushed = decoder.decode();
            if (flushed) {
              chunks.push({ delayMs: 0, data: scrubText(flushed, options.scrub) });
            }
            const latencyMs = Math.round(performance.now() - startedAt);
            const entry: CassetteEntry = {
              id: entryId,
              fingerprint,
              strategy,
              recordedAt: new Date().toISOString(),
              latencyMs,
              request: {
                method,
                url: scrubUrl(url),
                headers: scrubHeaders(reqHeaders, options.scrub),
                body: bodyText !== undefined ? scrubText(bodyText, options.scrub) : undefined,
              },
              response: {
                status: upstreamRes.status,
                statusText: upstreamRes.statusText,
                headers: scrubHeaders(resHeaders, options.scrub),
                streaming: true,
                chunks,
              },
              usage: extractTokenUsage(bodyText, undefined, chunks),
            };
            store.addHttp(entry);
            options.onEvent?.({ type: "record", fingerprint, url });
            controller.close();
            return;
          }
          const now = performance.now();
          const text = decoder.decode(value, { stream: true });
          chunks.push({
            delayMs: Math.round(now - lastChunkAt),
            data: scrubText(text, options.scrub),
          });
          lastChunkAt = now;
          controller.enqueue(value);
        },
        cancel() {
          reader.cancel().catch(() => {});
        },
      });

      const outHeaders = new Headers(upstreamRes.headers);
      outHeaders.set("x-tokentape-replay", "RECORD");
      outHeaders.set("x-tokentape-entry-id", entryId);
      return new Response(passthroughStream, {
        status: upstreamRes.status,
        statusText: upstreamRes.statusText,
        headers: outHeaders,
      });
    }

    const resBody = await upstreamRes.text();
    const latencyMs = Math.round(performance.now() - startedAt);
    const entry: CassetteEntry = {
      id: entryId,
      fingerprint,
      strategy,
      recordedAt: new Date().toISOString(),
      latencyMs,
      request: {
        method,
        url: scrubUrl(url),
        headers: scrubHeaders(reqHeaders, options.scrub),
        body: bodyText !== undefined ? scrubText(bodyText, options.scrub) : undefined,
      },
      response: {
        status: upstreamRes.status,
        statusText: upstreamRes.statusText,
        headers: scrubHeaders(resHeaders, options.scrub),
        streaming: false,
        body: scrubText(resBody, options.scrub),
      },
      usage: extractTokenUsage(bodyText, resBody),
    };
    store.addHttp(entry);
    options.onEvent?.({ type: "record", fingerprint, url });

    const outHeaders = new Headers(upstreamRes.headers);
    outHeaders.set("x-tokentape-replay", "RECORD");
    outHeaders.set("x-tokentape-entry-id", entryId);
    outHeaders.delete("content-encoding");
    outHeaders.delete("content-length");
    return new Response(resBody, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: outHeaders,
    });
  };

  return { fetch: tapeFetch, store };
}
