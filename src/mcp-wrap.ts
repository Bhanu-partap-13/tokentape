import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createMcpTape, type JsonRpcRequest, type JsonRpcResponse, type McpTransportHandler } from "./mcp.js";
import type { TapeMode } from "./types.js";

export interface McpWrapOptions {
  readonly cassettePath: string;
  readonly mode?: TapeMode;
  readonly command: string;
  readonly args?: readonly string[];
}

interface PendingResponse {
  readonly resolve: (response: JsonRpcResponse) => void;
  readonly reject: (error: Error) => void;
}

function responseKey(id: string | number | null): string {
  return `${typeof id}:${String(id)}`;
}

function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  if (!value || typeof value !== "object") return false;
  const request = value as Record<string, unknown>;
  return request.jsonrpc === "2.0" && typeof request.method === "string";
}

function isJsonRpcResponse(value: unknown): value is JsonRpcResponse {
  if (!value || typeof value !== "object") return false;
  const response = value as Record<string, unknown>;
  return response.jsonrpc === "2.0" && "id" in response && !("method" in response);
}

function writeResponse(response: JsonRpcResponse): void {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

function createChildTransport(
  command: string,
  args: readonly string[],
): {
  readonly send: McpTransportHandler;
  forward(message: unknown): void;
  close(): Promise<void>;
} {
  const child = spawn(command, [...args], {
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const pending = new Map<string, PendingResponse>();
  let terminalError: Error | undefined;
  let closing = false;
  const childClosed = new Promise<void>((resolve) => child.once("close", () => resolve()));

  const rejectPending = (error: Error): void => {
    terminalError = error;
    for (const item of pending.values()) item.reject(error);
    pending.clear();
  };

  child.once("error", (error) => {
    rejectPending(new Error(`[tokentape/mcp-wrap] Failed to start child process: ${error.message}`));
  });
  child.once("exit", (code, signal) => {
    if (!closing) {
      const reason = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
      rejectPending(new Error(`[tokentape/mcp-wrap] Child process exited with ${reason}.`));
    }
  });
  child.stdin.on("error", (error) => {
    rejectPending(new Error(`[tokentape/mcp-wrap] Child stdin failed: ${error.message}`));
  });

  const childLines = createInterface({ input: child.stdout, crlfDelay: Infinity, terminal: false });
  childLines.on("line", (line) => {
    if (!line.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      process.stderr.write("[tokentape/mcp-wrap] Ignoring non-JSON line from child stdout.\n");
      return;
    }

    if (isJsonRpcResponse(message)) {
      const key = responseKey(message.id);
      const waiter = pending.get(key);
      if (waiter) {
        pending.delete(key);
        waiter.resolve(message);
        return;
      }
    }

    // Forward server-initiated requests and notifications unchanged.
    process.stdout.write(`${line}\n`);
  });

  const writeMessage = (message: unknown): void => {
    if (terminalError) throw terminalError;
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };

  const send: McpTransportHandler = (request) => {
    const id = request.id ?? null;
    const key = responseKey(id);
    if (pending.has(key)) {
      return Promise.reject(
        new Error(`[tokentape/mcp-wrap] Duplicate in-flight JSON-RPC id ${String(id)}.`),
      );
    }
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      pending.set(key, { resolve, reject });
      try {
        writeMessage(request);
      } catch (error) {
        pending.delete(key);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  return {
    send,
    forward: writeMessage,
    async close(): Promise<void> {
      closing = true;
      if (!child.stdin.destroyed) child.stdin.end();
      await childClosed;
    },
  };
}

export async function runMcpWrap(options: McpWrapOptions): Promise<void> {
  const mode = options.mode ?? "auto";
  const needsChild = mode !== "replay";
  const transport = needsChild
    ? createChildTransport(options.command, options.args ?? [])
    : undefined;
  const tape = createMcpTape({
    cassettePath: options.cassettePath,
    mode,
    upstream: transport?.send,
  });

  const inputLines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  try {
    for await (const line of inputLines) {
      if (!line.trim()) continue;

      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        writeResponse({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        continue;
      }

      if (!isJsonRpcRequest(message)) {
        if (isJsonRpcResponse(message)) {
          // Responses to server-initiated requests pass back to the child.
          transport?.forward(message);
          continue;
        }
        writeResponse({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request" },
        });
        continue;
      }

      if (!("id" in message)) {
        // Notifications do not produce responses and are not cassette entries.
        transport?.forward(message);
        continue;
      }

      try {
        writeResponse(await tape.send(message));
      } catch (error) {
        writeResponse({
          jsonrpc: "2.0",
          id: message.id ?? null,
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    }
  } finally {
    await transport?.close();
  }
}
