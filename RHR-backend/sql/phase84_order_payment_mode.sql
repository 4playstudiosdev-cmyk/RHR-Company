-- phase84 — Cash / Credit chosen when an order is dispatched.
-- cash:   on delivery the ledger shows the order billed AND the same amount received.
-- credit: on delivery the order is only billed; the salesman recovers it later.
-- Optional: until this runs, the choice is kept as a "[Payment: CASH]" tag in
-- the order notes and works the same. Safe to run again.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_mode TEXT;
NOTIFY pgrst, 'reload schema';
