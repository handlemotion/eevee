-- Drop legacy BYOS cloud task CLI sign-in & model catalog tables now that hosted Eevee tasks handle all cloud tasks.
drop table if exists codex_sign_ins;
drop table if exists antigravity_sign_ins;
drop table if exists antigravity_models;
