-- Account recovery that a thief in the account cannot get around. Runs after 0004 on a database that is in use. It only
-- adds columns with a default: no value of a row changes, so keys, sign ins, connected apps, balances and codes that were
-- sent already keep working, also with a Worker that does not know the columns. Apply it before deploying the Worker that needs it.

-- Goes up whenever access to the account is taken away: a rotated primary key, a sign out, disconnected apps, a changed or
-- removed email address, a recovery. A request remembers the number it was let in with, and every write that gives access
-- (a sign in, an app approval, an API key, an email address) asks for the same number in its own statement. So a request
-- that was let in before cannot leave new access behind after.
ALTER TABLE accounts ADD COLUMN access_epoch INTEGER NOT NULL DEFAULT 0;

-- What a code is for. Caps, tries and "the latest code" count per address and scope, so requests for sign in codes, which
-- anybody can send, do not use up or replace the codes of the owner. session: asked for from a sign in with that mailbox.
-- owner: asked for with the primary key or another sign in. new: to a new address, which confirms that it can be read.
ALTER TABLE email_otp_codes ADD COLUMN scope TEXT NOT NULL DEFAULT 'sign_in' CHECK (scope IN ('sign_in', 'owner', 'session', 'new'));
