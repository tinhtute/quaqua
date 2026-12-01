-- T-idbind r3: the CoS binding lives on the open `cos` row, not in a file. The
-- daemon is the only writer; the resolver checks these against the kernel.
ALTER TABLE agent ADD COLUMN pid INTEGER;
ALTER TABLE agent ADD COLUMN start_ticks INTEGER;
ALTER TABLE agent ADD COLUMN boot_id TEXT;
ALTER TABLE agent ADD COLUMN session TEXT;
