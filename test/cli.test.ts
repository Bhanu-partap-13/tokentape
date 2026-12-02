import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { computeMcpFingerprint } from "../src/matcher.js";

const CLI_PATH = resolve("dist/cli.js");

function runCli(args: string[]): string {
  return execFileSync(process.execPath, [CLI_PATH, ...args], { encoding: "utf8" });
}

describe("tokentape CLI", () => {
  it("verifies clean cassettes and computes stats via CLI", () => {
    const dir = mkdtempSync(join(tmpdir(), "tokentape-cli-"));
    const file = join(dir, "sample.json");
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 1,
        name: "sample",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        entries: [
          {
            id: "tt_01",
            fingerprint: "abc",
            strategy: "canonical",
            recordedAt: "2026-01-01T00:00:00.000Z",
            latencyMs: 120,
            request: { method: "POST", url: "https://api.openai.com/v1/chat/completions", headers: {} },
            response: { status: 200, statusText: "OK", headers: {}, streaming: false, body: "{}" },
            usage: { model: "gpt-4o", inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
          },
        ],
      }),
      "utf8",
    );

    try {
      const verify = JSON.parse(runCli(["verify", dir, "--json"])) as { ok: boolean; checked: number };
      assert.equal(verify.ok, true);
      assert.equal(verify.checked, 1);

      const stats = JSON.parse(runCli(["stats", dir, "--json"])) as { totalTokens: number };
      assert.equal(stats.totalTokens, 1500);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records and replays a wrapped stdio MCP server without spawning it during replay", () => {
    const dir = mkdtempSync(join(tmpdir(), "tokentape-mcp-wrap-"));
    const cassette = join(dir, "mcp.json");
    const mockServer = join(dir, "mock-server.mjs");
    const recordMarker = join(dir, "record-started.txt");
    const replayMarker = join(dir, "replay-started.txt");
    writeFileSync(
      mockServer,
      [
        'import { writeFileSync } from "node:fs";',
        'import { createInterface } from "node:readline";',
        'writeFileSync(process.argv[2], "started", "utf8");',
        'const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'for await (const line of lines) {',
        '  const request = JSON.parse(line);',
        '  process.stdout.write(JSON.stringify({',
        '    jsonrpc: "2.0",',
        '    id: request.id,',
        '    result: { tools: [{ name: "wrapped_search" }] },',
        '  }) + "\\n");',
        '}',
      ].join("\n"),
      "utf8",
    );

    try {
      const secret = "sk-proj-THISISASECRETKEYVALUE1234567890";
      const recordRequest = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { token: secret },
      });
      const recorded = execFileSync(
        process.execPath,
        [
          CLI_PATH,
          "mcp-wrap",
          "--cassette",
          cassette,
          "--mode",
          "record",
          "--",
          process.execPath,
          mockServer,
          recordMarker,
        ],
        { encoding: "utf8", input: `${recordRequest}\n` },
      );
      assert.equal(existsSync(recordMarker), true);
      assert.deepEqual(JSON.parse(recorded.trim()), {
        jsonrpc: "2.0",
        id: 1,
        result: { tools: [{ name: "wrapped_search" }] },
      });
      const cassetteDocument = JSON.parse(readFileSync(cassette, "utf8")) as { mcpEntries: unknown[] };
      assert.equal(cassetteDocument.mcpEntries.length, 1);
      assert.equal(readFileSync(cassette, "utf8").includes(secret), false);

      const replayRequest = JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/list",
        params: { token: secret },
      });
      const replayed = execFileSync(
        process.execPath,
        [
          CLI_PATH,
          "mcp-wrap",
          "--cassette",
          cassette,
          "--",
          process.execPath,
          mockServer,
          replayMarker,
        ],
        { encoding: "utf8", input: `${replayRequest}\n` },
      );
      assert.equal(existsSync(replayMarker), false, "replay mode must not spawn the wrapped command");
      assert.deepEqual(JSON.parse(replayed.trim()), {
        jsonrpc: "2.0",
        id: 99,
        result: { tools: [{ name: "wrapped_search" }] },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps reading stdin while a server-initiated request is pending", () => {
    const dir = mkdtempSync(join(tmpdir(), "tokentape-mcp-duplex-"));
    const cassette = join(dir, "mcp.json");
    const mockServer = join(dir, "duplex-server.mjs");
    writeFileSync(
      mockServer,
      [
        'import { createInterface } from "node:readline";',
        'const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'let clientRequestId;',
        'for await (const line of lines) {',
        '  const message = JSON.parse(line);',
        '  if (message.method === "tools/call") {',
        '    clientRequestId = message.id;',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "server-1", method: "sampling/createMessage", params: {} }) + "\\n");',
        '  } else if (message.id === "server-1") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: clientRequestId, result: { completed: true } }) + "\\n");',
        '  }',
        '}',
      ].join("\n"),
      "utf8",
    );

    try {
      const input = [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }),
        JSON.stringify({ jsonrpc: "2.0", id: "server-1", result: { content: "approved" } }),
      ].join("\n");
      const output = execFileSync(
        process.execPath,
        [CLI_PATH, "mcp-wrap", "--cassette", cassette, "--mode", "record", "--", process.execPath, mockServer],
        { encoding: "utf8", input: `${input}\n`, timeout: 8_000 },
      );
      const messages = output.trim().split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.equal(messages.some((message) => message.id === "server-1" && "method" in message), true);
      assert.equal(messages.some((message) => message.id === 1 && "result" in message), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("initializes a live child before forwarding an auto-mode cassette miss", () => {
    const dir = mkdtempSync(join(tmpdir(), "tokentape-mcp-auto-init-"));
    const cassette = join(dir, "mcp.json");
    const mockServer = join(dir, "initialized-server.mjs");
    const initParams = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } };
    writeFileSync(
      cassette,
      JSON.stringify({
        schemaVersion: 1,
        name: "auto-init",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        entries: [],
        mcpEntries: [{
          id: "mcp_init",
          fingerprint: computeMcpFingerprint("initialize", initParams),
          recordedAt: "2026-01-01T00:00:00.000Z",
          method: "initialize",
          params: initParams,
          result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "mock", version: "1" } },
        }],
      }),
      "utf8",
    );
    writeFileSync(
      mockServer,
      [
        'import { createInterface } from "node:readline";',
        'const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'let ready = false;',
        'for await (const line of lines) {',
        '  const message = JSON.parse(line);',
        '  if (message.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }) + "\\n");',
        '  } else if (message.method === "notifications/initialized") {',
        '    ready = true;',
        '  } else if (message.method === "tools/list") {',
        '    const response = ready ? { result: { tools: [{ name: "live_tool" }] } } : { error: { code: -32002, message: "not initialized" } };',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...response }) + "\\n");',
        '  }',
        '}',
      ].join("\n"),
      "utf8",
    );

    try {
      const input = [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: initParams }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      ].join("\n");
      const output = execFileSync(
        process.execPath,
        [CLI_PATH, "mcp-wrap", "--cassette", cassette, "--mode", "auto", "--", process.execPath, mockServer],
        { encoding: "utf8", input: `${input}\n`, timeout: 8_000 },
      );
      const messages = output.trim().split(/\r?\n/).map((line) => JSON.parse(line) as JsonRpcLike);
      const toolsResponse = messages.find((message) => message.id === 2);
      assert.deepEqual(toolsResponse?.result, { tools: [{ name: "live_tool" }] });
      assert.equal(toolsResponse?.error, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not spawn the child when cassette initialization fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "tokentape-mcp-invalid-"));
    const cassette = join(dir, "invalid.json");
    const mockServer = join(dir, "marker-server.mjs");
    const marker = join(dir, "started.txt");
    writeFileSync(cassette, "{ invalid", "utf8");
    writeFileSync(mockServer, 'import { writeFileSync } from "node:fs"; writeFileSync(process.argv[2], "started");', "utf8");

    try {
      const result = spawnSync(
        process.execPath,
        [CLI_PATH, "mcp-wrap", "--cassette", cassette, "--mode", "record", "--", process.execPath, mockServer, marker],
        { encoding: "utf8", input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`, timeout: 5_000 },
      );
      assert.notEqual(result.status, 0);
      assert.equal(existsSync(marker), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drains a final child response and bounds shutdown of a child that stays alive", () => {
    const dir = mkdtempSync(join(tmpdir(), "tokentape-mcp-shutdown-"));
    const cassette = join(dir, "mcp.json");
    const mockServer = join(dir, "stubborn-server.mjs");
    writeFileSync(
      mockServer,
      [
        'import { createInterface } from "node:readline";',
        'const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'for await (const line of lines) {',
        '  const request = JSON.parse(line);',
        '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { final: true } }) + "\\n");',
        '}',
        'setInterval(() => {}, 1_000);',
      ].join("\n"),
      "utf8",
    );

    try {
      const request = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} });
      const output = execFileSync(
        process.execPath,
        [CLI_PATH, "mcp-wrap", "--cassette", cassette, "--mode", "record", "--", process.execPath, mockServer],
        { encoding: "utf8", input: `${request}\n`, timeout: 8_000 },
      );
      assert.deepEqual(JSON.parse(output.trim()), { jsonrpc: "2.0", id: 7, result: { final: true } });
      const recorded = JSON.parse(readFileSync(cassette, "utf8")) as { mcpEntries: unknown[] };
      assert.equal(recorded.mcpEntries.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("consumes a buffered final response before handling child exit", () => {
    const dir = mkdtempSync(join(tmpdir(), "tokentape-mcp-final-exit-"));
    const cassette = join(dir, "mcp.json");
    const mockServer = join(dir, "final-response-server.mjs");
    writeFileSync(
      mockServer,
      [
        'import { createInterface } from "node:readline";',
        'const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'lines.once("line", (line) => {',
        '  const request = JSON.parse(line);',
        '  const response = JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { buffered: true } }) + "\\n";',
        '  process.stdout.write(response, () => process.exit(0));',
        '});',
      ].join("\n"),
      "utf8",
    );

    try {
      const request = JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list", params: {} });
      const output = execFileSync(
        process.execPath,
        [CLI_PATH, "mcp-wrap", "--cassette", cassette, "--mode", "record", "--", process.execPath, mockServer],
        { encoding: "utf8", input: `${request}\n`, timeout: 5_000 },
      );
      assert.deepEqual(JSON.parse(output.trim()), {
        jsonrpc: "2.0",
        id: 11,
        result: { buffered: true },
      });
      const recorded = JSON.parse(readFileSync(cassette, "utf8")) as { mcpEntries: unknown[] };
      assert.equal(recorded.mcpEntries.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

interface JsonRpcLike {
  readonly id?: string | number | null;
  readonly result?: unknown;
  readonly error?: unknown;
}
