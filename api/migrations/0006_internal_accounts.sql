-- Internal accounts: accounts of Custos itself, whose checks are not charged and do not run out. Runs after 0005 on a
-- database that is in use. It only adds a column with a default: no account becomes internal, and keys, plans and balances
-- keep working, also with a Worker that does not know the column. Apply it before deploying the Worker that needs it.

-- 1: internal. Only the owner of Custos sets it, by hand in D1 (README, "Internal accounts"). The Worker reads it and never
-- writes it, so no route, tool or sign in can change it.
ALTER TABLE accounts ADD COLUMN internal INTEGER NOT NULL DEFAULT 0 CHECK (internal IN (0, 1));
