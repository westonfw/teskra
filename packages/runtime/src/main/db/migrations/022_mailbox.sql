CREATE TABLE mail_dispatches (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent_type TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  parent_id TEXT REFERENCES mail_dispatches(id) ON DELETE CASCADE,
  parent_attempt INTEGER,
  root_id TEXT NOT NULL,
  depth INTEGER NOT NULL CHECK(depth BETWEEN 0 AND 3),
  attempt INTEGER NOT NULL CHECK(attempt BETWEEN 1 AND 3),
  created_at TEXT NOT NULL,
  CHECK((parent_id IS NULL) = (parent_attempt IS NULL))
);
CREATE UNIQUE INDEX idx_mail_operation ON mail_dispatches(workspace_id, operation_id);
CREATE INDEX idx_mail_root ON mail_dispatches(root_id);

CREATE TABLE mail_attempts (
  dispatch_id TEXT NOT NULL REFERENCES mail_dispatches(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK(attempt BETWEEN 1 AND 3),
  status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed')),
  epoch INTEGER,
  run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
  workflow_run_id TEXT REFERENCES workflow_runs(id) ON DELETE SET NULL,
  panel_id TEXT REFERENCES review_panels(id) ON DELETE SET NULL,
  text TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  PRIMARY KEY(dispatch_id, attempt)
);
CREATE UNIQUE INDEX idx_mail_run ON mail_attempts(run_id) WHERE run_id IS NOT NULL;
CREATE UNIQUE INDEX idx_mail_workflow ON mail_attempts(workflow_run_id) WHERE workflow_run_id IS NOT NULL;
CREATE INDEX idx_mail_running ON mail_attempts(status) WHERE status='running';
