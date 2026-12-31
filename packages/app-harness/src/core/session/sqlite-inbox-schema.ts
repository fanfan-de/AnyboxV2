import type { StorageMigration } from '@anybox/storage-sqlite/port'

/** Session owns this domain. No backfill or rewrite of existing Runs or nodes. */
export const inboxMigrations: readonly StorageMigration[] = [{ version: 1, up(tx) {
  tx.execute(`CREATE TABLE harness_run_inboxes (
    id TEXT PRIMARY KEY REFERENCES harness_runs(id),
    session_id TEXT NOT NULL REFERENCES harness_sessions(id),
    current_node_id TEXT REFERENCES harness_nodes(id),
    active_run_id TEXT UNIQUE REFERENCES harness_runs(id),
    previous_run_id TEXT REFERENCES harness_runs(id),
    revision INTEGER NOT NULL DEFAULT 0, paused TEXT,
    CHECK(active_run_id IS NULL OR paused IS NULL)
  )`)
  tx.execute('CREATE INDEX harness_inboxes_session ON harness_run_inboxes(session_id, current_node_id)')
  tx.execute(`CREATE TABLE harness_inbox_runs (
    run_id TEXT PRIMARY KEY REFERENCES harness_runs(id),
    inbox_id TEXT NOT NULL REFERENCES harness_run_inboxes(id)
  )`)
  tx.execute(`CREATE TABLE harness_inbox_messages (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES harness_sessions(id),
    inbox_id TEXT NOT NULL REFERENCES harness_run_inboxes(id),
    sequence INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
    idempotency_key TEXT NOT NULL, request_json TEXT NOT NULL,
    input TEXT NOT NULL, model_id TEXT, delivery TEXT NOT NULL CHECK(delivery IN ('queue','steer')),
    status TEXT NOT NULL CHECK(status IN ('pending','preparing','bound','responded','withdrawn','undelivered','unknown')),
    run_id TEXT REFERENCES harness_runs(id), operation_id TEXT,
    UNIQUE(session_id, idempotency_key), UNIQUE(inbox_id, sequence),
    FOREIGN KEY(run_id, operation_id) REFERENCES harness_run_operations(run_id, id),
    CHECK((delivery='queue' AND model_id IS NOT NULL AND operation_id IS NULL
      AND ((run_id IS NULL AND status IN ('pending','preparing','withdrawn')) OR (run_id IS NOT NULL AND status='bound')))
      OR (delivery='steer' AND model_id IS NULL AND run_id IS NOT NULL
        AND ((operation_id IS NULL AND status IN ('pending','preparing','withdrawn','undelivered'))
          OR (operation_id IS NOT NULL AND status IN ('bound','responded','unknown')))))
  )`)
  tx.execute("CREATE UNIQUE INDEX harness_inbox_bound_run ON harness_inbox_messages(run_id) WHERE delivery='queue' AND run_id IS NOT NULL")
  tx.execute("CREATE INDEX harness_inbox_steers ON harness_inbox_messages(run_id, sequence) WHERE delivery='steer'")
  tx.execute("CREATE INDEX harness_inbox_queue ON harness_inbox_messages(inbox_id, sequence) WHERE delivery='queue' AND status IN ('pending','preparing')")
  tx.execute(`CREATE TRIGGER harness_inbox_original_request BEFORE UPDATE OF id, session_id, inbox_id, idempotency_key, request_json
    ON harness_inbox_messages BEGIN SELECT RAISE(ABORT, 'Inbox submission is immutable'); END`)
  tx.execute(`CREATE TRIGGER harness_inbox_bound_message BEFORE UPDATE ON harness_inbox_messages
    WHEN OLD.status IN ('responded','withdrawn','undelivered','unknown')
      OR (OLD.sequence!=NEW.sequence AND NOT (OLD.status='pending' AND OLD.delivery='queue' AND NEW.delivery='steer' AND NEW.sequence>OLD.sequence))
      OR (OLD.delivery='steer' AND (NEW.delivery!='steer' OR NEW.input IS NOT OLD.input OR NEW.status='withdrawn'))
      OR (OLD.status='bound' AND (OLD.delivery='queue' OR NEW.status NOT IN ('responded','unknown')))
      OR (OLD.status!='pending' AND (NEW.input IS NOT OLD.input OR NEW.model_id IS NOT OLD.model_id OR NEW.delivery!=OLD.delivery))
      OR (OLD.run_id IS NOT NULL AND NEW.run_id IS NOT OLD.run_id)
      OR (OLD.operation_id IS NOT NULL AND NEW.operation_id IS NOT OLD.operation_id)
    BEGIN SELECT RAISE(ABORT, 'Inbox delivery is immutable'); END`)
  tx.execute(`CREATE TRIGGER harness_inbox_retained BEFORE DELETE ON harness_inbox_messages
    BEGIN SELECT RAISE(ABORT, 'Inbox identities are retained'); END`)
  // No operation or Computer intent was issued for these calls. Persist that decision independently.
  tx.execute(`CREATE TABLE harness_skipped_tools (
    run_id TEXT NOT NULL REFERENCES harness_runs(id), operation_id TEXT NOT NULL,
    message_id TEXT NOT NULL REFERENCES harness_inbox_messages(id), intent_json TEXT NOT NULL, tool_json TEXT NOT NULL,
    PRIMARY KEY(run_id, operation_id)
  )`)
  tx.execute(`CREATE TRIGGER harness_skipped_tools_immutable BEFORE UPDATE ON harness_skipped_tools
    BEGIN SELECT RAISE(ABORT, 'Skipped calls are immutable'); END`)
  tx.execute(`CREATE TRIGGER harness_skipped_tools_retained BEFORE DELETE ON harness_skipped_tools
    BEGIN SELECT RAISE(ABORT, 'Skipped calls are retained'); END`)
} }]
