import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
});
