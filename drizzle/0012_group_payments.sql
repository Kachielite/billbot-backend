-- A payment can now cover everything owed in a group, not just one tab
ALTER TABLE settlements ADD COLUMN IF NOT EXISTS group_id TEXT REFERENCES groups(id) ON DELETE CASCADE;
--> statement-breakpoint
UPDATE settlements s SET group_id = p.group_id FROM expense_pools p WHERE p.id = s.pool_id AND s.group_id IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS settlements_group_id_idx ON settlements (group_id);
--> statement-breakpoint
-- Deleting a group used to fail as soon as it had one payment
DO $$
DECLARE c TEXT;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
    WHERE conrelid = 'settlements'::regclass AND confrelid = 'expense_pools'::regclass AND contype = 'f'
  LOOP EXECUTE format('ALTER TABLE settlements DROP CONSTRAINT %I', c); END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE settlements ADD CONSTRAINT settlements_pool_id_fkey
  FOREIGN KEY (pool_id) REFERENCES expense_pools(id) ON DELETE CASCADE;
--> statement-breakpoint
-- Who typed an expense in, which may not be who paid for it
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS created_by TEXT REFERENCES users(id);
