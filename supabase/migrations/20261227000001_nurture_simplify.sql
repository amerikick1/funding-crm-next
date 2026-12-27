-- Nurture simplification: replace nurture_emails table with 4 columns on nurture_merchants.
-- Email content is generated at send time (AI for offer/statements/renewal, templates for stages/lender).
-- Gmail is the only email history. nurture_events stays for reply dedup.
--
-- Run this BEFORE deploying the new code. The old code will see the new columns but ignore them;
-- the new code will not use nurture_emails at all.

BEGIN;

-- 1. Rollback safety: save current state of merchants we are about to reset
CREATE TABLE IF NOT EXISTS _nurture_migration_rollback AS
  SELECT id, status, started_at FROM nurture_merchants WHERE status = 'drafts_ready';

-- 2. Add new columns to nurture_merchants
ALTER TABLE nurture_merchants
  ADD COLUMN IF NOT EXISTS emails_sent integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_send_at timestamptz,
  ADD COLUMN IF NOT EXISTS sending_step integer,
  ADD COLUMN IF NOT EXISTS gmail_thread_id text;

-- 3. Index for the cron job: find merchants due for sending
CREATE INDEX IF NOT EXISTS nurture_merchants_send_idx
  ON nurture_merchants (next_send_at)
  WHERE next_send_at IS NOT NULL AND sending_step IS NULL;

-- 4. Mark all existing draft emails as migrated (keep them for rollback reference)
UPDATE nurture_emails SET status = 'skipped', error = 'Migrated to direct sending'
  WHERE status = 'draft';

-- 5. Reset drafts_ready merchants to not_started (they will be re-enrolled on next tick)
UPDATE nurture_merchants SET status = 'not_started', started_at = NULL
  WHERE status = 'drafts_ready';

COMMIT;
