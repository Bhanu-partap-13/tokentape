import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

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
      const recordRequest = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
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

      const replayRequest = JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list", params: {} });
      const replayed = execFileSync(
        process.execPath,
        [
          CLI_PATH,
          "mcp-wrap",
          "--cassette",
          cassette,
          "--mode",
          "replay",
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
});
