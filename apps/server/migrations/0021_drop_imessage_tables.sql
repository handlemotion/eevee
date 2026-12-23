-- Drop unused iMessage/Inkbox tables after removing the iMessage integration.
drop table if exists imessage_webhook_deliveries;
drop table if exists imessage_channels;
