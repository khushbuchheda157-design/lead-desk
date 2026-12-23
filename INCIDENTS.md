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
