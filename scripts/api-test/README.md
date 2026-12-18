# API showcase test

Run `node scripts/api-test/runner.mjs --spawn --showcase` from the repo root.
See `docs/api-test-guide.md` for profiles, reports, and troubleshooting.

`--spawn --showcase` is expected to exit 0; `http.get-graphql` checks that
`GET /graphql` is rejected with HTTP 405 `VALIDATION_FAILED`, and
`validation.unitCost-zero` must PASS since #84.
