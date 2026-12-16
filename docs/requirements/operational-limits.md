# MVP Operational Limits

- **Status:** Approved — MVP 0.1
- **Related:** [Requirements](requirements.md), [Architecture](../architecture/architecture.md)

These defaults make the approved MVP implementable and testable. They are intentionally conservative for a small contact register backed by Google Sheets. They are not production-scale capacity claims.

## 1. Input limits

| Input | Limit |
|---|---:|
| Search query | 1–200 characters after trimming |
| Contact name | 1–200 characters |
| Email | 254 characters |
| Phone | 1–50 characters |
| Company | 200 characters |
| Notes | 2,000 characters |
| Idempotency key | UUID |
| Enhancement fields | Only `name`, `email`, `phone`, `company`, `notes` |

All user text is trimmed at the boundaries. Empty optional strings are normalized to blank. The service must reject control characters where they are not meaningful, and must not interpret cell values as formulas. When writing user-provided text to Sheets, protect against formula injection by ensuring values are written as literal strings (for example, use the Sheets API RAW input mode).

## 2. Dataset and search limits

- Maximum supported data rows: **5,000**, excluding the header row.
- Search default limit: **20**.
- Search absolute maximum: **100**.
- Search fields: name, email, phone and company.
- Matching: case-insensitive substring matching after trimming the query.
- Notes are not searched.
- The server reads only the configured worksheet and only the documented data range.
- If the configured sheet exceeds 5,000 contact rows, fail with a clear capacity error rather than silently truncating the dataset.

This is a bounded small-CRM demonstration. A larger dataset or more demanding query workload should use a database-backed repository.

## 3. HTTP and request limits

- Maximum HTTP request body: **32 KiB**.
- Per-tool invocation rate limit: **60 requests per minute**, with a burst capacity of **10**, per server process and bearer token.
- Reject requests exceeding limits with a safe, structured error and appropriate HTTP status where the transport permits.
- Do not include request bodies, tokens or contact data in rate-limit logs.

The in-memory rate limiter is process-local and resets on restart. It is a demonstration safeguard, not a distributed abuse-prevention service.

## 4. Google API timeout and retry policy

- Google Sheets API request timeout: **10 seconds**.
- Read-only requests may be retried up to **two additional attempts** for transient network failures, HTTP 429 and selected 5xx responses, subject to the overall timeout budget.
- Respect a valid `Retry-After` value when it fits within the request budget; otherwise return a controlled rate-limit error.
- Do not retry validation, permission, not-found or schema errors.
- Do not blindly retry append or update requests.
- For an ambiguous add timeout, re-read the worksheet and look for the deterministic contact ID derived from the original idempotency key before deciding whether the operation succeeded or remains unresolved.
- For an ambiguous enhancement timeout, re-read the contact and compare the intended field values and record version. If the outcome cannot be established safely, return an error requiring review and a fresh preview.

## 5. Record version fingerprint

The `record_version` value is an opaque SHA-256 digest over a deterministic canonical representation of:
- `contact_id`
- `name`
- `email`
- `phone`
- `company`
- `notes`
- `updated_at`

Use a fixed field order, UTF-8 encoding and a documented canonical JSON serialization. Do not include row number or spreadsheet formatting. The fingerprint is a stale-preview detection token, not an authorization credential or cryptographic proof of user approval.

## 6. Deployment limits

- One application instance only.
- No horizontal replicas or multiple writers.
- One configured spreadsheet and one configured worksheet.
- One bearer token for the controlled demonstration.
- HTTPS required for public access.
- No persistent cache, queue, database or distributed lock in MVP.

The single-instance restriction and in-process locks reduce races between requests handled by this server. They cannot prevent an external editor or another integration from changing the sheet between a read and write. Google Sheets does not provide the row-level compare-and-swap or uniqueness constraints required for a strict transactional guarantee.

## 7. Configuration defaults

| Setting | Default |
|---|---:|
| Maximum contact rows | 5,000 |
| Search default limit | 20 |
| Search maximum limit | 100 |
| Google API timeout | 10,000 ms |
| HTTP request body | 32 KiB |
| Rate limit | 60/minute |
| Rate-limit burst | 10 |
| Read retry attempts | 2 retries after initial attempt |

These values should be environment-configurable only where operationally useful. The implementation must validate configured values and must not allow an operator to exceed the tested maximum row count without an explicit code/documentation change.

## 8. Acceptance evidence

Implementation issues must include tests for:
- Each field length boundary and over-limit rejection.
- Search limit defaults and upper bound.
- Dataset row limit and over-capacity failure.
- HTTP request body and rate-limit behavior.
- Read retry policy and no-blind-write-retry behavior.
- Deterministic record fingerprint behavior and stale detection after a manual cell edit.
- Formula-injection protection for user-provided text.
