# Explicit period usage estimate

Use the opt-in, local-only command for a calendar day (YYYY-MM-DD) or month (YYYY-MM).
Supply an IANA time zone and one or more explicit, normalized absolute directories:

```sh
token-receipts period 2026-12 --time-zone Asia/Shanghai --root claude=/path/to/export --root codex=/path/to/export2 --output json
```

No root is selected automatically. Existing commands and default discovery are unchanged.
The command emits console text, JSON, or standalone escaped HTML to stdout only. It does not open a browser, contact a provider, fetch exchange rates, or send anything to a printer.
Root paths and transcript content are not printed; the model labels are reported as observed.

Coverage is limited to explicitly supplied roots and bounded scanning, not a claim of complete account history. Scan caps default to 10,000 entries, 1,000 JSONL candidates, depth 12, 16 MiB per file, 64 MiB total; use --max-entries, --max-files, --max-depth, --max-file-bytes, and --max-total-bytes for stricter or permitted bounded limits. Root path names and modification dates do not assign usage dates. Duplicate exact copies count once; overlaps, conflicting evidence, missing usage, and incomplete scan coverage are marked pending rather than guessed. Pending source or time evidence is not allocated to or summed as priced usage in any period.

Estimates use the bundled per-model pricing table and original currencies. Reasoning tokens are included in output where reported as a subset; they are not charged twice. Explicit zero prices are legitimate; unknown or unavailable rates are unpriced, not free. Subtotals are separate by currency, without exchange conversion or reconciliation to an invoice.

Claude cache-write usage records may include `cache_creation.ephemeral_5m_input_tokens` and `cache_creation.ephemeral_1h_input_tokens`. Both counts must be valid and sum exactly to `cache_creation_input_tokens`. The JSON report exposes the 5-minute, 1-hour, and unknown-duration subsets under `cacheCreationByTtl`; the total `cacheCreation` already includes those subsets, so do not add them to attributed tokens again. Standard Claude API 5-minute and 1-hour cache writes are estimated at 1.25 and 2 times the bundled input-token rate, respectively ([pricing basis](https://platform.claude.com/docs/en/about-claude/pricing#prompt-caching)). The bundled rates are not refreshed by this command and do not prove account-specific pricing.
Positive legacy writes without a recorded duration remain attributed but their model subtotal stays unpriced; conflicting or malformed breakdowns are pending evidence. Models without an established duration-specific pricing rule also remain unpriced if they report positive cache writes. These rules apply only to the explicit period estimate, not to other receipt commands.

Exit 0: complete within the explicit evidence and all attributed models priced.
Exit 2: partial scan, unresolved attribution, or unpriced usage; output remains usable as an incomplete estimate.
Exit 1: invalid arguments or execution failure.
