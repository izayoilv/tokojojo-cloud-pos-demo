# API showcase test

Run `node scripts/api-test/runner.mjs --spawn --showcase` from the repo root.
See `docs/api-test-guide.md` for profiles, reports, and troubleshooting.

While #81 is open, `--spawn --showcase` is expected to exit 1 with only
`http.get-graphql` failing; `validation.unitCost-zero` must PASS since #84.
