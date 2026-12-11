-- The apps' sandbox (Composio's code tools) is off in an installation's Session. session_id made before this had it
-- on, so the id of the Session known to be made without it is kept: any other session_id is replaced on its next use.
ALTER TABLE installations ADD COLUMN sandbox_off_session_id TEXT;

-- The installation's second Session, the only one with the sandbox. It is made the first time the app asks for the
-- sandbox on a turn the person allowed it for, and used for no other request.
ALTER TABLE installations ADD COLUMN sandbox_session_id TEXT;
