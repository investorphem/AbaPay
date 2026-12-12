-- Rollback for 050: drops the stored alert times (the cooldown falls back to process memory).
alter table public.platform_settings
  drop column if exists vtpass_low_alerted_at,
  drop column if exists monnify_low_alerted_at;
