# llm-wire contributor notes

- `spec/params.yaml` is the source of truth. After editing it or any `log.drop/approx/defaulted` call, run `pnpm spec`; CI runs `pnpm spec:check`, which fails when a param id used in `src/` is missing from the spec or `HARD_PARAMS` drifts from `hard: true`.
- Fixtures: add the source body, run `pnpm build && node scripts/record-fixtures.mjs`, then review every recorded body and loss against the provider's public API reference before committing. Never copy bodies or rules from private/proprietary datasets.
- Stream fixtures live in `fixtures/stream/` (`source.events` are parsed SSE events); the same record/review step fills `expect` per target. Stream behaviour is described in `docs/streaming.md`.
- Every value is carried with the same meaning or reported as a `Loss`. No silent drops, including unknown fields.
- No runtime dependencies.
- `site/` is the public playground. `pnpm site` copies the build, matrix and fixtures into it; `pnpm site:deploy` publishes it to llm-wire.webkubor.online. The page is in Chinese: a new or changed loss reason or matrix note needs its translation in `site/public/zh.js`.
