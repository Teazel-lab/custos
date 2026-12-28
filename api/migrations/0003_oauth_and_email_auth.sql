-- Email sign in for the website and OAuth 2.1 for the hosted MCP connector. Runs after 0002 on a database that is in use.
-- It only adds tables: no row and no column of 0001 or 0002 changes, so API keys, balances and plans keep working, also
-- with a Worker that does not know it yet. Apply it before deploying the Worker that needs it.
-- Codes and tokens are never stored, only SHA-256 hashes of them, hex. Times here are ISO 8601 text in UTC, always with
-- milliseconds and a Z as Date.toISOString() writes them, so comparing the text compares the times.

-- The verified email addresses of an account. An address belongs to one account, and an account can have several.
CREATE TABLE account_emails (
  -- Trimmed and in lower case.
  email TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (id),
  verified_at TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX account_emails_account ON account_emails (account_id);

-- 6 digit sign in codes. The rows also count how many codes an address was sent.
CREATE TABLE email_otp_codes (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  -- SHA-256 of the id, the address and the code.
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  -- Counted before the code is compared, so guesses that race cannot get more tries than the limit.
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- Set once: when the code was used, or when a newer one replaced it.
  used_at TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX email_otp_codes_email ON email_otp_codes (email, created_at);

-- MCP clients that registered themselves (RFC 7591). They are public clients, so there is no client secret.
CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  -- Chosen by the client and not verified.
  client_name TEXT NOT NULL,
  -- JSON array. An authorization goes only to one of these, compared as exact text.
  redirect_uris TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  -- When a user first approved it. Anybody can register, so a client that nobody approved is deleted after a week.
  approved_at TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX oauth_clients_unapproved ON oauth_clients (created_at) WHERE approved_at IS NULL;

CREATE TABLE oauth_auth_codes (
  -- SHA-256 of the authorization code.
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients (client_id),
  account_id TEXT NOT NULL REFERENCES accounts (id),
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL CHECK (code_challenge_method = 'S256'),
  scope TEXT NOT NULL DEFAULT '',
  resource TEXT,
  expires_at TEXT NOT NULL,
  -- Set once, by the first exchange, whatever its result.
  used_at TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX oauth_auth_codes_expires ON oauth_auth_codes (expires_at);

-- One row is one access token with its refresh token. A refresh revokes the row and adds a new one.
CREATE TABLE oauth_tokens (
  -- SHA-256 of the access token.
  token_hash TEXT PRIMARY KEY,
  -- SHA-256 of the refresh token.
  refresh_token_hash TEXT UNIQUE,
  -- SHA-256 of the authorization code that began this connection. A refresh copies it, so a connection can be ended as a whole.
  grant_id TEXT NOT NULL,
  client_id TEXT NOT NULL REFERENCES oauth_clients (client_id),
  account_id TEXT NOT NULL REFERENCES accounts (id),
  scope TEXT NOT NULL DEFAULT '',
  resource TEXT,
  expires_at TEXT NOT NULL,
  refresh_expires_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX oauth_tokens_account ON oauth_tokens (account_id);
CREATE INDEX oauth_tokens_grant ON oauth_tokens (grant_id);

-- Sign ins on custosprotocol.com.
CREATE TABLE web_sessions (
  -- SHA-256 of the session token.
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (id),
  email TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX web_sessions_account ON web_sessions (account_id);
