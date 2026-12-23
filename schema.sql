-- Crystal Park Package & Emergency Notification System
-- Cloudflare D1 (SQLite) schema

CREATE TABLE IF NOT EXISTS households (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  address TEXT NOT NULL,
  street TEXT,
  lot TEXT,
  join_code TEXT UNIQUE NOT NULL,       -- printed on flyer so residents can self-register
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS residents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  household_id INTEGER NOT NULL REFERENCES households(id),
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  phone TEXT,                           -- E.164, e.g. +17195551234
  email TEXT,
  sms_opt_in INTEGER NOT NULL DEFAULT 0, -- 1 = confirmed consent for emergency SMS
  consent_source TEXT,                   -- 'reply-yes' | 'paper-form' | ...
  consent_at TEXT,
  opted_out_at TEXT,                     -- set when resident texts STOP
  token TEXT UNIQUE NOT NULL,            -- secret for the resident's personal page
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_residents_last ON residents(last_name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_residents_phone ON residents(phone);

CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL
);
CREATE TABLE IF NOT EXISTS group_members (
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  household_id INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, household_id)
);

CREATE TABLE IF NOT EXISTS packages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  household_id INTEGER NOT NULL REFERENCES households(id),
  carrier TEXT,
  tracking TEXT,
  pieces INTEGER NOT NULL DEFAULT 1,
  shelf TEXT,
  notes TEXT,
  logged_by INTEGER REFERENCES staff(id),
  logged_at TEXT NOT NULL DEFAULT (datetime('now')),
  picked_up_at TEXT,
  picked_up_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_packages_open ON packages(household_id, picked_up_at);

CREATE TABLE IF NOT EXISTS broadcasts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  target TEXT NOT NULL,                  -- JSON: {"all":true} or {"groups":[..],"streets":[..]}
  sms_count INTEGER NOT NULL DEFAULT 0,
  push_count INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Inbox that the service worker reads when a push arrives (push carries no payload)
CREATE TABLE IF NOT EXISTS notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  resident_id INTEGER NOT NULL REFERENCES residents(id),
  kind TEXT NOT NULL,                    -- 'package' | 'emergency' | 'info'
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  package_id INTEGER,
  broadcast_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  seen_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_notices_res ON notices(resident_id, seen_at);

-- The outbound queue AND per-recipient delivery record
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  resident_id INTEGER REFERENCES residents(id),
  channel TEXT NOT NULL,                 -- 'sms' | 'push'
  to_addr TEXT NOT NULL,                 -- phone number or push subscription id
  body TEXT NOT NULL,
  priority INTEGER NOT NULL,             -- 1 = emergency, 5 = package, 7 = system
  kind TEXT NOT NULL,                    -- 'emergency' | 'package' | 'optin' | 'system'
  package_id INTEGER,
  broadcast_id INTEGER,
  status TEXT NOT NULL DEFAULT 'queued', -- queued | sending | sent | delivered | failed
  provider_id TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at TEXT,
  delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_queue ON messages(status, priority, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_messages_broadcast ON messages(broadcast_id, status);
CREATE INDEX IF NOT EXISTS idx_messages_provider ON messages(provider_id);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  resident_id INTEGER NOT NULL REFERENCES residents(id),
  endpoint TEXT UNIQUE NOT NULL,
  user_agent TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_ok_at TEXT
);

CREATE TABLE IF NOT EXISTS staff (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'clerk',    -- clerk | emergency | admin
  pw_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  staff_id INTEGER,
  action TEXT NOT NULL,
  detail TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
