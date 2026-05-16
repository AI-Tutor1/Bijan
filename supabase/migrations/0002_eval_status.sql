-- Bijan portal — evaluations lifecycle (P1: idempotency rails)
-- Apply via Supabase SQL editor or `supabase db push`.

-- Add a status lifecycle column so runEval can write a `pending` row
-- before the Anthropic call and update it on success/failure. This is
-- the load-bearing guard for:
--   1. waitUntil work being killed mid-flight (sweep cron later picks it up)
--   2. concurrent intake calls racing the same job_id
--   3. the skip-if-recent-completion guard that prevents re-burning tokens

alter table evaluations
  add column if not exists status text not null default 'completed'
    check (status in ('pending', 'completed', 'failed'));

alter table evaluations
  add column if not exists error_message text;

create index if not exists evaluations_job_status_idx
  on evaluations (job_id, status);
