# Testing

## Strategy
- Unit tests (vitest) next to the changed module, named after the fix's acceptance criteria.
- Regression: the suites of every module in the fix's impact map.
- Server changes: isolated fixture per `docs/verification/README.md`, never the live app.

## Results
### F4a dependency upgrades (dompurify, katex)
- `pnpm audit --prod`: dompurify and katex advisories gone. 3.4.18 still matched a newer `<3.5.0` advisory, so the override went to 3.5.1.
- `src/components/ChatMarkdown*.test.ts` (8 files): pass.
- The same run had 8 tar failures (`parser.on is not a function`, restores failing) while tar 8 was installed, which showed tar 8 breaks its callers → split out as F4b.
