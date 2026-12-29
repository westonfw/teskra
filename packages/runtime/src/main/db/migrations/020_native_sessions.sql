CREATE TABLE native_session_host (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  epoch INTEGER NOT NULL CHECK(epoch > 0)
);
INSERT INTO native_session_host(id, epoch) VALUES (1, 1);

CREATE TABLE native_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  worktree_id TEXT NOT NULL,
  agent_type TEXT NOT NULL,
  account_profile_id TEXT,
  identity TEXT NOT NULL,
  guard_json TEXT,
  provider_session_id TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('idle','working','paused','uncertain')),
  seq INTEGER NOT NULL DEFAULT 0 CHECK(seq >= 0),
  pending_request_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_native_sessions_workspace ON native_sessions(workspace_id, created_at DESC);
CREATE UNIQUE INDEX idx_native_sessions_provider
  ON native_sessions(agent_type, identity, provider_session_id) WHERE provider_session_id IS NOT NULL;

CREATE TABLE native_turns (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK(status IN ('working','completed','interrupted','failed','uncertain')),
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE UNIQUE INDEX idx_native_turns_active ON native_turns(session_id) WHERE status = 'working';

CREATE TABLE native_operations (
  session_id TEXT NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  turn_id TEXT REFERENCES native_turns(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK(status IN ('queued','sending','accepted','rejected','uncertain')),
  created_at TEXT NOT NULL,
  PRIMARY KEY(session_id, operation_id)
);
CREATE INDEX idx_native_operations_queue ON native_operations(session_id, status, seq);

CREATE TABLE native_events (
  session_id TEXT NOT NULL REFERENCES native_sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK(seq > 0),
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  turn_id TEXT REFERENCES native_turns(id) ON DELETE CASCADE,
  request_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(session_id, seq)
);
