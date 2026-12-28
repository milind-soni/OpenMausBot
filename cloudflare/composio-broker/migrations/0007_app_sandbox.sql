-- The apps' sandbox (Composio's code tools) is off in every installation's Session. A session_id made before this had
-- it on, so the id of the Session known to be made without it is kept: any other session_id is replaced on its next use.
ALTER TABLE installations ADD COLUMN sandbox_off_session_id TEXT;
