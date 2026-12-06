ALTER TABLE orders ADD COLUMN message_event_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE actor_reactions ADD COLUMN event_at INTEGER NOT NULL DEFAULT 0;

CREATE TABLE telegram_updates (
  update_id INTEGER NOT NULL,
  event_at INTEGER NOT NULL,
  PRIMARY KEY (update_id, event_at)
);

CREATE TABLE sync_failures (
  update_id INTEGER NOT NULL,
  event_at INTEGER NOT NULL,
  PRIMARY KEY (update_id, event_at)
);

CREATE TABLE order_message_inputs (
  source_chat_id TEXT NOT NULL,
  source_message_id INTEGER NOT NULL,
  original_seen INTEGER NOT NULL DEFAULT 0,
  order_number TEXT,
  description TEXT,
  event_at INTEGER NOT NULL DEFAULT 0,
  update_id INTEGER NOT NULL DEFAULT -1,
  invalid_at INTEGER NOT NULL DEFAULT 0,
  invalid_update_id INTEGER NOT NULL DEFAULT -1,
  PRIMARY KEY (source_chat_id, source_message_id)
);

ALTER TABLE report_runs ADD COLUMN command_chat_id TEXT;
ALTER TABLE report_runs ADD COLUMN command_message_id INTEGER;
ALTER TABLE report_runs ADD COLUMN finished_at INTEGER;
CREATE UNIQUE INDEX one_report_per_command ON report_runs(command_chat_id, command_message_id)
  WHERE report_type='manual';
CREATE INDEX report_runs_recent ON report_runs(report_type, id DESC);
