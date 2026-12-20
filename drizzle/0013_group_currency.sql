-- Each group keeps its money in one currency. Everything so far is in naira.
ALTER TABLE groups ADD COLUMN IF NOT EXISTS currency VARCHAR(5) DEFAULT 'NGN' NOT NULL;
