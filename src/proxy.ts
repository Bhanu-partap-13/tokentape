import { createServer, type IncomingMessage, type Server } from "node:http";
import { createTapeFetch } from "./fetch.js";
import type { ScrubOptions } from "./scrubber.js";
import type { CassetteStore } from "./store.js";
import type { MatchStrategy, TapeMode } from "./types.js";

export interface TapeProxyOptions {
  readonly cassettePath: string;
  readonly port?: number;
  readonly host?: string;
  readonly target?: string;
  readonly mode?: TapeMode;
  readonly strategy?: MatchStrategy;
  readonly streamSpeed?: "instant" | number;
  readonly scrub?: ScrubOptions;
  readonly routes?: Record<string, string>;
  readonly onEvent?: (event: { type: "hit" | "record" | "miss"; fingerprint: string; url: string }) => void;
}

export interface TapeProxyHandle {
  readonly server: Server;
  readonly port: number;
  readonly url: string;
  readonly store: CassetteStore;
  close(): Promise<void>;
}

const DEFAULT_ROUTES: Record<string, string> = {
  "/openai": "https://api.openai.com",
  "/anthropic": "https://api.anthropic.com",
  "/gemini": "https://generativelanguage.googleapis.com",
};

function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function resolveUpstreamUrl(
  reqPath: string,
  target: string | undefined,
  routes: Record<string, string>,
): string | undefined {
  for (const [prefix, base] of Object.entries(routes)) {
    if (reqPath === prefix || reqPath.startsWith(`${prefix}/`)) {
      const remainder = reqPath.slice(prefix.length) || "/";
      return `${base.replace(/\/$/, "")}${remainder}`;
    }
  }
  if (target) {
    return `${target.replace(/\/$/, "")}${reqPath}`;
  }
  return undefined;
}

export async function startTapeProxy(options: TapeProxyOptions): Promise<TapeProxyHandle> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 4141;
  const routes = { ...DEFAULT_ROUTES, ...(options.routes ?? {}) };
  const { fetch: tapeFetch, store } = createTapeFetch({
    cassettePath: options.cassettePath,
    mode: options.mode,
    strategy: options.strategy,
    streamSpeed: options.streamSpeed,
    scrub: options.scrub,
    onEvent: options.onEvent,
  });

  const server = createServer(async (req, res) => {
    const reqPath = req.url ?? "/";
    if (reqPath === "/_tokentape/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          mode: options.mode ?? "auto",
          entries: store.getDocument().entries.length,
        }),
      );
      return;
    }

    const upstreamUrl = resolveUpstreamUrl(reqPath, options.target, routes);
    if (!upstreamUrl) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "No upstream route matched. Use /openai/*, /anthropic/*, /gemini/* or pass --target <url>.",
        }),
      );
      return;
    }

    try {
      const bodyBuf =
        req.method === "GET" || req.method === "HEAD" ? undefined : await readRawBody(req);
      const fwdHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (lower === "host" || lower === "connection" || lower === "content-length") continue;
        if (typeof v === "string") fwdHeaders.set(k, v);
        else if (Array.isArray(v)) fwdHeaders.set(k, v.join(", "));
      }

      const upstreamRes = await tapeFetch(upstreamUrl, {
        method: req.method,
        headers: fwdHeaders,
        body: bodyBuf && bodyBuf.length > 0 ? new Uint8Array(bodyBuf) : undefined,
      });

      const outHeaders: Record<string, string> = {};
      upstreamRes.headers.forEach((val, key) => {
        const lower = key.toLowerCase();
        if (lower === "transfer-encoding" || lower === "content-encoding" || lower === "content-length") {
          return;
        }
        outHeaders[key] = val;
      });
      res.writeHead(upstreamRes.status, outHeaders);

      if (upstreamRes.body) {
        const reader = upstreamRes.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
      }
      res.end();
    } catch (err) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;

  return {
    server,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    store,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
