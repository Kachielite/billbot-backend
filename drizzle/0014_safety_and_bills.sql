-- People you don't want to hear from.
CREATE TABLE IF NOT EXISTS blocks (
  blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id)
);
--> statement-breakpoint
-- Things people told us about. They outlive the group or expense they are about.
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  reporter_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  user_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  expense_id TEXT,
  reason VARCHAR(20) NOT NULL,
  details TEXT,
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- What a repeating bill will be from the next one on, when it differs from the first.
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS next_bill JSONB;
