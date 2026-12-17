-- Run against BOTH databases (DB and LEDGER_DB). Same shape, separate custody.
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
