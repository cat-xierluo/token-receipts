# Magpie gateway calendar summaries

Use an explicit date or month, rather than the rolling 7-day or 30-day bill:

```sh
token-receipts magpie-period 2027-01-01
token-receipts magpie-period 2026-12 --output json
token-receipts magpie-period 2027-01 --port 3425
```

This command performs one documented read of the local Magpie gateway:
`GET /v1/magpie/usage?period=YYYY-MM-DD..YYYY-MM-DD`. The day and month
endpoints are inclusive in **Magpie's configured calendar** (which can use
a different time zone or non-midnight day start). The returned start
timestamp and its offset are preserved; they are not converted to the
client's time zone. The returned period and start date must match the
requested interval. A rolling or default period is never substituted.

The gateway summary excludes direct agent session-file calls. It reports
final request counts, final failures, cancellations and successful retries
without counting retry attempts as additional requests. It includes
Magpie's recorded token categories and priced USD subtotal at its effective
prices; this is an estimate, not actual invoiced cost or subscription
charges. Reasoning and cache-write duration subsets are not added again.
Reported plan credits stay separate from USD and may represent different
plan units. Individual missing-usage flags are not exposed by this summary,
so even a zero or otherwise gap-free summary is not proof that all calls
were measured.

Output is limited to whitelisted summary fields. Logs, account names,
session information, keys and provider URLs are not output or stored.
The command reads only HTTP on IPv4 loopback, port 3425 or the explicitly
supplied numeric port. It follows no redirects, reads no config or tokens,
and performs no fallback, external API call, transcript scan, printing or
file write. The response must be JSON and is capped at 32 MiB with a
90-second deadline; a large or unsupported response fails without a bill.
Existing `magpie`, `daily`, and `monthly` commands are unchanged.

Exit codes:

- **0** — report returned, with no known summary-level gaps (not a claim of
  record-level completeness).
- **2** — partial report: unread usage log, unpriced records or unknown
  cache counts. Known priced subtotals are not a complete cost.
- **1** — bad period/port/output, unavailable endpoint, malformed summary
  or transport failure. No report is printed.

Contract: [Magpie usage API and range semantics](https://github.com/yetone/magpie/blob/6a1d4acd11827a41a86d3bad23ba49f386cb63e2/docs/reference.md#L4192-L4243),
[range calculation](https://github.com/yetone/magpie/blob/6a1d4acd11827a41a86d3bad23ba49f386cb63e2/internal/usage/period_range.go),
[configured calendar](https://github.com/yetone/magpie/blob/6a1d4acd11827a41a86d3bad23ba49f386cb63e2/internal/usage/zone.go), and
[summary fields](https://github.com/yetone/magpie/blob/6a1d4acd11827a41a86d3bad23ba49f386cb63e2/internal/usage/usage.go).
