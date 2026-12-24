-- Prepaid billing. Applied with: npx wrangler d1 migrations apply custos-billing --remote
-- Money is integer micro-USD. USDC has 6 decimals, so one USDC atomic unit is one micro-USD.

CREATE TABLE accounts (
  -- acct_ and the 24 hex characters that are also the public part of the API key.
  id TEXT PRIMARY KEY,
  -- SHA-256 of the whole API key, hex. The key itself is never stored.
  key_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  -- UTC month (YYYY-MM) that free_used counts. An older month means none are used yet.
  free_month TEXT NOT NULL DEFAULT '',
  free_used INTEGER NOT NULL DEFAULT 0 CHECK (free_used >= 0),
  -- Never expires. The CHECK makes an overdraft impossible, whatever the code does.
  prepaid_micros INTEGER NOT NULL DEFAULT 0 CHECK (prepaid_micros >= 0),
  -- Every deposit ever added to prepaid_micros, changed only in the same statement. Checks do not lower it, so it equals
  -- the sum of the credited deposits, and a difference shows a half finished credit.
  credited_micros INTEGER NOT NULL DEFAULT 0 CHECK (credited_micros >= 0),
  last_check_at INTEGER,
  last_reminder_at INTEGER,
  -- The balance reminder is due once this has passed. A check and a reminder each move it 30 days on.
  remind_after INTEGER NOT NULL
) STRICT;

-- Holds exactly the accounts that can be reminded, in due order, so the reminder check never scans the table.
CREATE INDEX accounts_remind ON accounts (remind_after) WHERE prepaid_micros >= 5000;

CREATE TABLE deposits (
  -- network:payer:nonce. An EIP-3009 nonce is single use per payer, so this names one payment.
  payment_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (id),
  amount_micros INTEGER NOT NULL CHECK (amount_micros >= 1000000),
  -- settling: sent to the facilitator. failed: it said no. unresolved: no clear answer, so the money may have moved.
  status TEXT NOT NULL CHECK (status IN ('settling', 'failed', 'unresolved', 'credited')),
  tx_hash TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX deposits_account ON deposits (account_id);
CREATE INDEX deposits_open ON deposits (updated_at) WHERE status <> 'credited';
