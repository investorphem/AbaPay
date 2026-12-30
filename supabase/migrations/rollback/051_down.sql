-- Rollback for 051: drops the recorded Session IDs. Monnify still has them, by request_id.
alter table public.transactions
  drop column if exists bank_session_id;
