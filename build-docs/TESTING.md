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

### F4b tar 7 → 8
- Root causes: `brotli`/`zstd` read options no longer exist (tar 8 detects only gzip unless `codecs` is given, matching the old intent), and two tests used v7-only APIs (`Parser` events, `c({ sync })`).
- Windows: workspace-backup, engine-standalone, antigravity, browser-evidence suites pass except 5 symlink tests that fail in setup with `EPERM` (`symlinkSync` needs Developer Mode), same before the change.
- Linux (WSL, Node 24.18.1, throwaway clone): 15 files, 290 passed, 4 skipped, including the symlink and extraction tests Windows skips.
- Compatibility: an archive written by tar 7.5.22 (`portable`, nested dirs, 300 KB binary, Unicode names) lists and extracts strictly with tar 8, byte-identical.
- `tsc -p tsconfig.server.json`: clean.
