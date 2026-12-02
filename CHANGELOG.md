# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-02

### Added
- `createTapeFetch` drop-in `fetch` recorder/replayer supporting both JSON and chunk-accurate SSE streaming responses.
- Transparent multi-provider HTTP/SSE local proxy (`tokentape proxy`) with built-in `/openai`, `/anthropic`, and `/gemini` routes plus custom `--target`.
- Deterministic MCP JSON-RPC cassette recorder/replayer (`createMcpTape`).
- Automatic API key / bearer token / query-parameter scrubbing on disk and CI leak verification (`tokentape verify`).
- Token usage extractor and estimated USD savings calculator (`tokentape stats`).
