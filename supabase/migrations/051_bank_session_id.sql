-- The interbank Session ID of a bank transfer sent through Monnify (src/lib/monnifyVend.ts).
--
-- Monnify returns it in the disbursement webhook and the status check. Either bank can trace the
-- transfer with it. Null for every other service, and for transfers finished before this column.
alter table public.transactions
  add column if not exists bank_session_id text;
