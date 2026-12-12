-- When each provider's low-balance alert last went out (src/lib/balanceAlerts.ts).
--
-- The 6-hour cooldown between alerts used to live in process memory. The balance check now runs
-- from GitHub Actions every 15 minutes, a fresh process each time, so the cooldown never applied
-- and the alert repeated on every run. Kept here instead, it holds across runs.
alter table public.platform_settings
  add column if not exists vtpass_low_alerted_at timestamptz,
  add column if not exists monnify_low_alerted_at timestamptz;
