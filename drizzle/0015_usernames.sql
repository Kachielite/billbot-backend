-- Everyone gets one the next time they open the app.
ALTER TABLE users ADD COLUMN IF NOT EXISTS username VARCHAR(20) UNIQUE;
--> statement-breakpoint
-- Who an invite was for, when it was sent to a username.
ALTER TABLE invites ADD COLUMN IF NOT EXISTS username VARCHAR(20);
