# Magpie gateway calendar summaries

Use an explicit date or month, rather than the rolling 7-day or 30-day bill:

```sh
token-receipts magpie-period 2027-01-01
token-receipts magpie-period 2026-12 --output json
token-receipts magpie-period 2027-01 --port 3425
token-receipts magpie-period 2027-01 --breakdown --output json
token-receipts magpie-period 2027-01 --output html --out magpie-2027-01.html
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

Optional `--breakdown` adds separate summaries by agent and by Magpie's
provider/model group from the **same response**. Where Magpie recognizes a
router pick, its model group names the picked model; otherwise it uses its
recorded model identity, including usage aliases. This is not a claim to
identify the physical upstream endpoint. Distinct groups for a provider
and model (for example, different hosts or router picks) are combined by
those two fields only. The same model on two providers stays separate.
The agent and model views overlap and must never be added together. The
gateway's root totals remain authoritative for the report; group rows do
not replace them.

Only the documented group identifier for agents and the provider/model
fields for models, request/token counts, unpriced counts and priced USD
estimates are returned. Display labels, host addresses, account/key
identities, session paths and raw group IDs for models are excluded.
Labels that are not bounded identifier slugs (or recognized public model
namespaces), or resemble private objects, are withheld rather than guessed
or truncated. Configured identifiers can still be user-defined; treat the
opt-in report as personal data. A section with missing or malformed groups,
withheld identifiers, inconsistent totals or too many groups is labelled
partial or unavailable, not empty usage. At most 100 rows per section
are shown, and over 1,000 source groups are refused for that section.
No extra request, transcript lookup, or per-agent recalculation occurs.

Opt-in `--output html` renders a standalone receipt using the same validated
gateway report. It preserves the reported start and offset, visible known
gaps, priced estimates and separate plan credits; optional breakdowns retain
their own status. The HTML contains no script, remote resources, session or
account details. Without `--out`, HTML goes to stdout (as JSON and console
normally do). With `--out <file>`, the command creates only that explicitly
named new `.html` file, refuses an existing destination, does not create
parent directories, and does not automatically open or print it. A partial
report is still clearly labelled and exits 2. A file write failure exits 1;
a newly created file may be incomplete. No actual thermal rendering or
printer compatibility is assumed.

Output is limited to whitelisted summary fields. Logs, account names,
session information, keys and provider URLs are not output or stored.
The command reads only HTTP on IPv4 loopback, port 3425 or the explicitly
supplied numeric port. It follows no redirects, reads no config or tokens,
and performs no fallback, external API call, transcript scan, printing or
implicit file write. The response must be JSON and is capped at 32 MiB with a
90-second deadline; a large or unsupported response fails without a bill.
Existing `magpie`, `daily`, and `monthly` commands are unchanged.

Exit codes:

- **0** — report returned, with no known summary-level gaps (not a claim of
  record-level completeness).
- **2** — partial report: unread usage log, unpriced records or unknown
  cache counts, or a requested incomplete breakdown. Known priced subtotals
  are not a complete cost.
- **1** — bad period/port/output, unavailable endpoint, malformed summary,
  transport failure or explicit HTML file write failure. No successful report
  is emitted.

Contract: [Magpie usage API and range semantics](https://github.com/yetone/magpie/blob/6a1d4acd11827a41a86d3bad23ba49f386cb63e2/docs/reference.md#L4192-L4243),
[range calculation](https://github.com/yetone/magpie/blob/6a1d4acd11827a41a86d3bad23ba49f386cb63e2/internal/usage/period_range.go),
[configured calendar](https://github.com/yetone/magpie/blob/6a1d4acd11827a41a86d3bad23ba49f386cb63e2/internal/usage/zone.go), and
[summary fields](https://github.com/yetone/magpie/blob/6a1d4acd11827a41a86d3bad23ba49f386cb63e2/internal/usage/usage.go),
[model grouping](https://github.com/yetone/magpie/blob/6a1d4acd11827a41a86d3bad23ba49f386cb63e2/internal/usage/picked.go#L89-L139), and
[usage API groups](https://github.com/yetone/magpie/blob/6a1d4acd11827a41a86d3bad23ba49f386cb63e2/internal/usageapi/usageapi.go#L167-L216).
