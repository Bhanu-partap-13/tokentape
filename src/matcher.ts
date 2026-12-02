import { createHash } from "node:crypto";
import type { MatchStrategy } from "./types.js";

export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      sorted[key] = canonicalizeJson(obj[key]);
    }
    return sorted;
  }
  return value;
}

export function canonicalJsonString(raw: string | undefined): string {
  if (!raw) return "";
  try {
    const parsed: unknown = JSON.parse(raw);
    return JSON.stringify(canonicalizeJson(parsed));
  } catch {
    return raw;
  }
}

function extractMessagesProjection(raw: string | undefined): string {
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const projection: Record<string, unknown> = {};
    for (const key of ["model", "system", "messages", "input", "contents", "tools", "stream"]) {
      if (key in parsed) {
        projection[key] = parsed[key];
      }
    }
    return JSON.stringify(canonicalizeJson(projection));
  } catch {
    return raw;
  }
}

export function normalizeUrlForMatching(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.searchParams.delete("key");
    u.searchParams.delete("api_key");
    const sortedParams = new URLSearchParams(
      Array.from(u.searchParams.entries()).sort(([a], [b]) => a.localeCompare(b)),
    );
    const qs = sortedParams.toString();
    return `${u.pathname}${qs ? `?${qs}` : ""}`;
  } catch {
    return rawUrl;
  }
}

export function computeRequestFingerprint(input: {
  method: string;
  url: string;
  body?: string;
  strategy: MatchStrategy;
}): string {
  const method = input.method.toUpperCase();
  const pathKey = normalizeUrlForMatching(input.url);
  let bodyKey: string;
  if (input.strategy === "exact") {
    bodyKey = input.body ?? "";
  } else if (input.strategy === "messages") {
    bodyKey = extractMessagesProjection(input.body);
  } else {
    bodyKey = canonicalJsonString(input.body);
  }
  return createHash("sha256")
    .update(`${input.strategy}|${method}|${pathKey}|${bodyKey}`)
    .digest("hex")
    .slice(0, 24);
}

export function computeMcpFingerprint(method: string, params: unknown): string {
  const payload = JSON.stringify(canonicalizeJson({ method, params: params ?? null }));
  return createHash("sha256").update(`mcp|${payload}`).digest("hex").slice(0, 24);
}
