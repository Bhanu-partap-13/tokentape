import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { estimateUsageCostUsd } from "./pricing.js";
import type { CassetteEntry, CassetteFile, CassetteStats, McpCassetteEntry } from "./types.js";

export class CassetteStore {
  public readonly filePath: string;
  private doc: CassetteFile;
  private readonly replayCursors = new Map<string, number>();

  constructor(filePath: string, name?: string) {
    this.filePath = filePath;
    if (existsSync(filePath)) {
      this.doc = JSON.parse(readFileSync(filePath, "utf8")) as CassetteFile;
    } else {
      const now = new Date().toISOString();
      this.doc = {
        schemaVersion: 1,
        name: name ?? basename(filePath, ".json"),
        createdAt: now,
        updatedAt: now,
        entries: [],
        mcpEntries: [],
      };
    }
  }

  public findNextHttp(fingerprint: string): CassetteEntry | undefined {
    const matches = this.doc.entries.filter((e) => e.fingerprint === fingerprint);
    if (matches.length === 0) return undefined;
    const cursor = this.replayCursors.get(`http:${fingerprint}`) ?? 0;
    const picked = matches[Math.min(cursor, matches.length - 1)];
    this.replayCursors.set(`http:${fingerprint}`, cursor + 1);
    return picked;
  }

  public addHttp(entry: CassetteEntry): void {
    this.doc.entries.push(entry);
    this.doc = { ...this.doc, updatedAt: new Date().toISOString() };
    this.save();
  }

  public findNextMcp(fingerprint: string): McpCassetteEntry | undefined {
    const list = this.doc.mcpEntries ?? [];
    const matches = list.filter((e) => e.fingerprint === fingerprint);
    if (matches.length === 0) return undefined;
    const cursor = this.replayCursors.get(`mcp:${fingerprint}`) ?? 0;
    const picked = matches[Math.min(cursor, matches.length - 1)];
    this.replayCursors.set(`mcp:${fingerprint}`, cursor + 1);
    return picked;
  }

  public addMcp(entry: McpCassetteEntry): void {
    const mcpEntries = [...(this.doc.mcpEntries ?? []), entry];
    this.doc = {
      ...this.doc,
      mcpEntries,
      updatedAt: new Date().toISOString(),
    };
    this.save();
  }

  public resetCursors(): void {
    this.replayCursors.clear();
  }

  public clear(): void {
    this.doc = {
      schemaVersion: 1,
      name: this.doc.name,
      createdAt: this.doc.createdAt,
      updatedAt: new Date().toISOString(),
      entries: [],
      mcpEntries: [],
    };
    this.replayCursors.clear();
    this.save();
  }

  public getDocument(): CassetteFile {
    return this.doc;
  }

  public save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      const fd = openSync(temp, "wx", 0o600);
      try {
        writeFileSync(fd, `${JSON.stringify(this.doc, null, 2)}\n`, "utf8");
      } finally {
        closeSync(fd);
      }
      if (existsSync(this.filePath)) chmodSync(temp, statSync(this.filePath).mode);
      renameSync(temp, this.filePath);
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
  }
}

export function collectCassetteFiles(targetPath: string): string[] {
  if (!existsSync(targetPath)) return [];
  const st = statSync(targetPath);
  if (st.isFile()) return [targetPath];
  const out: string[] = [];
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    const full = join(targetPath, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectCassetteFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      out.push(full);
    }
  }
  return out;
}

export function computeStats(targetPath: string): CassetteStats {
  const files = collectCassetteFiles(targetPath);
  let httpEntries = 0;
  let mcpEntries = 0;
  let streamingEntries = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let estimatedSavedUsd = 0;
  const byModel: CassetteStats["byModel"] = {};

  for (const file of files) {
    const doc = JSON.parse(readFileSync(file, "utf8")) as CassetteFile;
    if (doc.schemaVersion !== 1 || !Array.isArray(doc.entries)) continue;
    httpEntries += doc.entries.length;
    mcpEntries += doc.mcpEntries?.length ?? 0;
    for (const entry of doc.entries) {
      if (entry.response.streaming) streamingEntries += 1;
      if (entry.usage) {
        const cost = estimateUsageCostUsd(entry.usage);
        inputTokens += entry.usage.inputTokens;
        outputTokens += entry.usage.outputTokens;
        estimatedSavedUsd += cost;
        const modelKey = entry.usage.model ?? "unknown";
        const current = byModel[modelKey] ?? { entries: 0, inputTokens: 0, outputTokens: 0, savedUsd: 0 };
        current.entries += 1;
        current.inputTokens += entry.usage.inputTokens;
        current.outputTokens += entry.usage.outputTokens;
        current.savedUsd = Number((current.savedUsd + cost).toFixed(6));
        byModel[modelKey] = current;
      }
    }
  }

  return {
    files: files.length,
    httpEntries,
    mcpEntries,
    streamingEntries,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    estimatedSavedUsd: Number(estimatedSavedUsd.toFixed(6)),
    byModel,
  };
}
