-- Payments that a buyer sends to the Custos wallet as a normal USDC transfer, next to x402 payments. Runs after 0003 on a
-- database that is in use. It only adds columns: no row changes, and x402 payments, balances and plans keep working, also
-- with a Worker that does not know it yet. Apply it before deploying the Worker that needs it.

-- How a payment came in. A transfer is written only after its receipt on Base was checked, in the same transaction that
-- credits it, and its payment_id is base:tx:<transaction hash>. The hash is also in tx_hash, which 0001 made UNIQUE, so one
-- transaction pays once: never for two accounts or two orders, and never as a transfer after it was an x402 payment.
ALTER TABLE deposits ADD COLUMN method TEXT NOT NULL DEFAULT 'x402' CHECK (method IN ('x402', 'transfer'));
-- The wallet that sent a transfer, in lower case. NULL for x402, where payment_id names the payer.
ALTER TABLE deposits ADD COLUMN payer TEXT CHECK ((payer IS NOT NULL) = (method = 'transfer') AND (payer IS NULL OR length(payer) = 42));
