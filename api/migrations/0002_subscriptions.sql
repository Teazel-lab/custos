-- 30-day plans and extra API keys. Runs after 0001 on a database that is in use. It only adds: no row and no column of
-- 0001 changes, so accounts, API keys, balances and deposits keep working, also with a Worker that does not know it yet.
-- Apply it before deploying the Worker that needs it.

-- The current plan, or the last one once plan_expires_at has passed. An account has at most one.
ALTER TABLE accounts ADD COLUMN plan TEXT CHECK (plan IN ('starter', 'team', 'company'));
-- Plan checks left. They count only until plan_expires_at.
ALTER TABLE accounts ADD COLUMN plan_checks INTEGER NOT NULL DEFAULT 0 CHECK (plan_checks >= 0);
ALTER TABLE accounts ADD COLUMN plan_expires_at INTEGER NOT NULL DEFAULT 0;
-- The last payment that was applied to the three columns above, so applying it again changes nothing.
ALTER TABLE accounts ADD COLUMN plan_payment_id TEXT;

-- Plan payments are rows of deposits too. One primary key for both means that a payment is used once, for a deposit or
-- for a plan, and one status column means that an open payment of either kind is seen by both. NULL is a deposit.
-- prepaid_micros and credited_micros count deposits only, never a row with a plan.
ALTER TABLE deposits ADD COLUMN plan TEXT CHECK (plan IN ('starter', 'team', 'company'));
-- The checks this payment buys, fixed when it is reserved.
ALTER TABLE deposits ADD COLUMN plan_quota INTEGER CHECK ((plan IS NULL) = (plan_quota IS NULL) AND plan_quota > 0);

-- API keys next to the one in accounts.key_hash, which stays the primary key of the account.
CREATE TABLE api_keys (
  -- key_ and the 24 hex characters that are also the public part of the API key.
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (id),
  -- SHA-256 of the whole API key, hex. The key itself is never stored.
  key_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  -- Set once. The row stays, so a revoked key is never mistaken for one that is not there yet.
  revoked_at INTEGER
) STRICT;

-- In the order in which keys keep working when a plan allows fewer of them.
CREATE INDEX api_keys_live ON api_keys (account_id, created_at, id) WHERE revoked_at IS NULL;
