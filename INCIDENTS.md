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
