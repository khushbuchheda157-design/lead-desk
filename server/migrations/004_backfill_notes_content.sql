-- Restore note content missed by migration 003.
UPDATE notes
SET content = body
WHERE content IS NULL AND body IS NOT NULL;
