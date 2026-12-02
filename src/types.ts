export type TapeMode = "auto" | "record" | "replay" | "passthrough";

export type MatchStrategy = "exact" | "canonical" | "messages";

export interface StreamChunk {
  readonly delayMs: number;
  readonly data: string;
}

export interface TokenUsage {
  readonly model?: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface CassetteRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
}

export interface CassetteResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Record<string, string>;
  readonly streaming: boolean;
  readonly body?: string;
  readonly chunks?: StreamChunk[];
}

export interface CassetteEntry {
  readonly id: string;
  readonly fingerprint: string;
  readonly strategy: MatchStrategy;
  readonly recordedAt: string;
  readonly latencyMs: number;
  readonly request: CassetteRequest;
  readonly response: CassetteResponse;
  readonly usage?: TokenUsage;
}

export interface McpCassetteEntry {
  readonly id: string;
  readonly fingerprint: string;
  readonly recordedAt: string;
  readonly method: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export interface CassetteFile {
  readonly schemaVersion: 1;
  readonly name: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly entries: CassetteEntry[];
  readonly mcpEntries?: McpCassetteEntry[];
}

export interface CassetteStats {
  readonly files: number;
  readonly httpEntries: number;
  readonly mcpEntries: number;
  readonly streamingEntries: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly estimatedSavedUsd: number;
  readonly byModel: Record<string, { entries: number; inputTokens: number; outputTokens: number; savedUsd: number }>;
}
