# Contributing to tokentape

Thank you for helping make LLM and MCP testing deterministic and fast!

## Local Development

```bash
git clone https://github.com/musbabaff/tokentape.git
cd tokentape
pnpm install
pnpm verify
```

## Great First Contributions

- Adding model pricing rates in `src/pricing.ts`
- Adding new secret patterns to `src/scrubber.ts`
- Adding custom request matching helpers in `src/matcher.ts`
- Expanding streaming protocol fixtures (Bedrock, Ollama, Azure OpenAI, OpenRouter)

## Pull Request Checklist

- [ ] `pnpm verify` passes locally
- [ ] Zero runtime dependencies added
- [ ] No real API keys or secrets anywhere in test fixtures
- [ ] Conventional commit messages (`feat:`, `fix:`, `docs:`, `test:`)
