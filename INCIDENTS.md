# Incident Reports – Lead Desk

## Bug 1 – Late-Night Leads Missing from Daily Summary

### Symptom
Leads submitted between midnight and 5:29 AM IST were missing from the next morning's daily summary.

### Root Cause
In `server/lib/digest.js`, the `digestWindow()` function constructed the start boundary without an explicit timezone offset:

``new Date(`${ymd}T00:00:00`)``

JavaScript interpreted this timestamp using the runtime's local timezone. AWS Lambda normally runs in UTC, regardless of its Mumbai region. Consequently, the reporting window started at 5:30 AM IST instead of midnight IST.

### Fix
Added an explicit `+05:30` timezone offset to the start boundary:

``new Date(`${ymd}T00:00:00+05:30`)``

This ensures both reporting boundaries consistently use IST.

### Regression Test
Added `test/digest.test.js` to verify:
- The complete previous IST day is included.
- Reporting boundaries remain correct under UTC, Asia/Kolkata and America/New_York.
- The daily digest API uses the expected reporting window.

### Verification
All 7 tests passed under the UTC timezone, including the 3 new digest tests and 4 existing tests.

## Bug 2 – Leads Today Counter Resets Incorrectly in Production

### Symptom
The dashboard's "Leads today" counter sometimes resets to zero or displays inconsistent values on the live site, even though it works locally.

### Root Cause
In `server/app.js`, the counter was maintained using JavaScript in-memory variables (`leadsToday` and `counterDay`).

This worked with a single local Node.js server, but AWS Lambda can run multiple independent instances. Each instance has separate memory, and its variables are reset when the instance restarts. Consequently, different requests could return different counter values.

The original implementation also used the server's local timezone to determine the day.

### Fix
Removed the in-memory counter and changed `GET /api/stats` to calculate the count directly from SQLite using `SELECT COUNT(*)`.

The query uses explicit IST (+05:30) boundaries and a half-open date range:

`created_at >= start AND created_at < nextDayStart`

This ensures all instances calculate the same count using the shared database and automatically handles midnight rollover.

### Regression Tests
Added `test/stats.test.js` to verify:
- The counter remains consistent across separate application instances sharing the same database.
- Only leads from the current IST calendar day are counted, including under UTC.
- The counter resets at midnight IST without requiring a new lead submission.

### Verification
All 10 tests passed under `TZ=UTC`:
- 4 existing lead tests.
- 3 digest regression tests.
- 3 new statistics regression tests.

All three new regression tests failed before the fix and passed after implementation.

## Bug 3 – Leads List Becomes Slow with Hundreds of Records

### Symptom
The leads list becomes noticeably slow when displaying a few hundred leads, especially in the production environment.

### Root Cause
The `GET /api/leads` endpoint in `server/app.js` had an N+1 query problem.

After fetching the leads, the application looped through every lead and executed additional SQL queries to retrieve the owner's name and count the lead's notes.

For 400 leads, this resulted in 669 sequential database queries, including authentication, instead of a constant number of queries.

This was particularly slow in production because the hosted database has approximately 10 ms of latency per query round trip.

### Fix
Replaced the individual queries inside the JavaScript loop with a single SQL query using:
- `LEFT JOIN` to retrieve owner names.
- A grouped subquery to calculate note counts.
- `COALESCE` to return zero when a lead has no notes.

Existing access restrictions and descending creation-date sorting were preserved.

### Regression Tests
Added `test/leads-list-performance.test.js` to verify:
- Query execution count remains constant with 200+ leads.
- Response fields, owner names, note counts and sorting remain correct.
- Existing member access restrictions are preserved.

### Verification
Before the fix, the performance test detected 352 executed queries for 200 leads.

After the fix, the same scenario required only 2 queries, including authentication.

All 13 tests passed under `TZ=UTC`, including the three new regression tests.

## Bug 4 – Sales Manager Can Access Accounts Team Leads

### Symptom
A Sales team manager could view leads belonging to the Accounts team.

### Root Cause
There were two authorization problems:

1. In `server/lib/access.js`, `leadScope()` treated managers and admins identically, returning `1 = 1` and allowing managers to access leads from every team.
2. The individual lead endpoints `GET /api/leads/:id` and `POST /api/leads/:id/notes` did not apply `leadScope()`. Therefore, users could bypass list restrictions by requesting a lead directly using its ID.

### Fix
Updated `leadScope()` to enforce role-based access:
- Admins can access all leads.
- Managers can access all leads belonging to their own team.
- Members can access leads in their team that are assigned to them or unassigned.

Applied the same authorization scope to individual lead reads and note creation. Unauthorized requests return `404 Lead not found`, and notes are not inserted.

### Regression Tests
Added `test/access.test.js` to verify:
- Sales and Accounts managers can only access their respective teams.
- Admin access remains unrestricted.
- Cross-team lead reads and note creation are blocked.
- Members cannot access another member's assigned leads.
- Authorized users retain legitimate access.
- Missing or invalid user IDs return 401.
- Unauthorized note requests do not insert database records.

### Verification
Before the fix, 3 authorization tests failed.

After the fix, all 19 tests passed under `TZ=UTC`, including all six authorization tests.

## Bug 5: Existing lead notes appeared empty after database migration

**Symptom:** After the latest database migration, existing notes appeared empty on lead detail pages, although their authors and timestamps were still visible.

**Investigation:** Migration `003_notes_content.sql` introduced a new `content` column and attempted to copy existing note text from `body`. However, its UPDATE statement used `WHERE content IS NOT NULL`. Since the new column was NULL for all existing rows, no records were updated. The migration was nevertheless recorded as successfully applied.

The API reads `notes.content`, while the original note text remained intact in `notes.body`. Inspection of the local database confirmed that all 399 existing notes were recoverable.

**Fix:**
- Added forward migration `004_backfill_notes_content.sql` to copy `body` into `content` wherever `content IS NULL AND body IS NOT NULL`.
- Preserved migrations 001–003.
- Updated `server/seed.js` to populate both `body` and `content` for newly seeded notes.

**Regression tests:** Added `test/notes-migration.test.js` to reproduce the original migration issue, verify recovery, preserve existing content, check API responses, verify migration tracking and idempotency, and ensure newly seeded notes populate both columns.

**Verification:** Both new tests passed. The complete test set passed: 21 tests, 0 failures. The regression tests failed before the fix and passed after it.

## Bug 6: Duplicate leads and duplicate thank-you messages

**Symptom:** Some users received multiple thank-you emails and duplicate lead entries after submitting an enquiry, particularly on slow mobile connections.

**Investigation:** The frontend generated a submission UUID but did not prevent repeated submissions while a request was in progress. The backend did not check or enforce uniqueness of `submission_id`. It sent the thank-you email before inserting the lead, allowing concurrent requests to send duplicate emails and create duplicate leads.

**Root cause:** The database had no unique constraint on `submission_id`, and the backend had no idempotency handling. Multiple concurrent requests using the same submission ID could all succeed.

**Fix:**
- Added migration `005_unique_submission_id.sql` with a partial unique index on non-null `submission_id` values.
- Updated `POST /api/leads` to insert the lead before sending the email.
- On a unique constraint violation, the API returns the existing lead ID with HTTP 200 and does not send another email.
- Added frontend submission state and an in-flight `useRef` guard.
- Preserved the submission ID after failed requests so retries reuse the same idempotency key.

**Regression tests:** Added `test/idempotency.test.js` covering sequential duplicates, concurrent duplicates, multiple app instances sharing a database, distinct submission IDs, missing/blank IDs, and migration tracking.

**Verification:** Five regression tests failed before the fix. After implementation, the complete test set passed: 27 tests, 0 failures. The frontend production build also succeeded.

**Limitation:** The lead insert and external email delivery are not one atomic operation. A crash after the database insert but before email delivery can leave a lead without a thank-you email. A transactional outbox worker and provider-side idempotency would be needed for stronger delivery guarantees.
