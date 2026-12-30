CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS job_status (
  job_key TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('saved', 'applied', 'ignored')),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  github_run_id INTEGER,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  conclusion TEXT,
  dispatched_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  html_url TEXT,
  fetched INTEGER,
  new_count INTEGER,
  live_count INTEGER,
  stale_count INTEGER,
  unverified_count INTEGER,
  published_count INTEGER,
  data_generated_at TEXT,
  commit_sha TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runs_status ON runs (status);
CREATE INDEX IF NOT EXISTS idx_runs_dispatched_at ON runs (dispatched_at DESC);
