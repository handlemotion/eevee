-- Allow multiple users to share the default Inkbox agent identity (e.g. @eeveeai)
-- while routing inbound messages uniquely by each user's E.164 phone number.
drop index if exists imessage_channels_identity_idx;
create index if not exists imessage_channels_identity_idx on imessage_channels (identity_id);
drop index if exists imessage_channels_phone_idx;
create unique index if not exists imessage_channels_phone_idx on imessage_channels (allowed_phone);
