-- Add optional payment approval metadata JSON column to input_requests for Hark-style payment approval cards.
alter table input_requests add column payment_json text;
