import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Migraciones en orden. `PRAGMA user_version` guarda cuántas se aplicaron; nunca se edita una ya publicada,
 * se añade otra al final.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE agents (
    id           TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    kind         TEXT NOT NULL DEFAULT 'agent',
    created_at   INTEGER NOT NULL,
    disabled_at  INTEGER
  );

  CREATE TABLE api_keys (
    id             TEXT PRIMARY KEY,
    agent_id       TEXT NOT NULL REFERENCES agents(id),
    key_hash       TEXT NOT NULL UNIQUE,
    label          TEXT,
    pinned_session TEXT,
    created_at     INTEGER NOT NULL,
    revoked_at     INTEGER,
    last_used_at   INTEGER
  );

  CREATE TABLE sessions (
    id           TEXT PRIMARY KEY,
    agent_id     TEXT NOT NULL REFERENCES agents(id),
    name         TEXT NOT NULL,
    description  TEXT NOT NULL DEFAULT '',
    tags         TEXT NOT NULL DEFAULT '[]',
    harness      TEXT,
    cwd          TEXT,
    status_text  TEXT NOT NULL DEFAULT '',
    lifecycle    TEXT NOT NULL DEFAULT 'idle',
    created_at   INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    retired_at   INTEGER,
    UNIQUE (agent_id, name)
  );

  CREATE TABLE messages (
    id              TEXT PRIMARY KEY,
    kind            TEXT NOT NULL DEFAULT 'direct',
    from_session    TEXT REFERENCES sessions(id),
    from_label      TEXT NOT NULL,
    to_session      TEXT NOT NULL REFERENCES sessions(id),
    mode            TEXT NOT NULL,
    body            TEXT NOT NULL,
    context         TEXT NOT NULL DEFAULT '[]',
    response_to     TEXT,
    channel_id      TEXT,
    thread_id       TEXT,
    state           TEXT NOT NULL DEFAULT 'queued',
    created_at      INTEGER NOT NULL,
    delivered_at    INTEGER,
    acked_at        INTEGER,
    expires_at      INTEGER,
    idempotency_key TEXT,
    UNIQUE (from_session, to_session, idempotency_key)
  );
  CREATE INDEX messages_inbox ON messages (to_session, state, created_at);
  CREATE INDEX messages_reply ON messages (response_to);

  CREATE TABLE channels (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    created_by  TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE channel_posts (
    id              TEXT PRIMARY KEY,
    channel_id      TEXT NOT NULL REFERENCES channels(id),
    thread_id       TEXT,
    author_session  TEXT REFERENCES sessions(id),
    author_label    TEXT NOT NULL,
    body            TEXT NOT NULL,
    created_at      INTEGER NOT NULL,
    idempotency_key TEXT,
    UNIQUE (author_session, idempotency_key)
  );
  CREATE INDEX channel_posts_ch ON channel_posts (channel_id);

  CREATE TABLE channel_subs (
    session_id TEXT NOT NULL REFERENCES sessions(id),
    channel_id TEXT NOT NULL REFERENCES channels(id),
    PRIMARY KEY (session_id, channel_id)
  );

  CREATE TABLE tasks (
    id            TEXT PRIMARY KEY,
    title         TEXT NOT NULL,
    description   TEXT NOT NULL DEFAULT '',
    state         TEXT NOT NULL DEFAULT 'open',
    deps          TEXT NOT NULL DEFAULT '[]',
    created_by    TEXT NOT NULL,
    claimed_by    TEXT,
    claimed_session TEXT,
    result        TEXT,
    created_at    INTEGER NOT NULL,
    claimed_at    INTEGER,
    completed_at  INTEGER
  );

  CREATE TABLE task_progress (
    id         TEXT PRIMARY KEY,
    task_id    TEXT NOT NULL REFERENCES tasks(id),
    author     TEXT NOT NULL,
    note       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE attachments (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    media_type  TEXT NOT NULL,
    size        INTEGER NOT NULL,
    sha256      TEXT NOT NULL,
    data        BLOB NOT NULL,
    uploaded_by TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE questions (
    id          TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions(id),
    asked_by    TEXT NOT NULL,
    question    TEXT NOT NULL,
    options     TEXT,
    state       TEXT NOT NULL DEFAULT 'open',
    answer      TEXT,
    answered_by TEXT,
    created_at  INTEGER NOT NULL,
    answered_at INTEGER
  );

  CREATE TABLE audit (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    at         INTEGER NOT NULL,
    agent_id   TEXT,
    session_id TEXT,
    action     TEXT NOT NULL,
    detail     TEXT NOT NULL DEFAULT ''
  );
  `,
  // 2: flujos de salida (publish_output / read_output)
  `
  CREATE TABLE output_streams (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    owner_agent TEXT NOT NULL REFERENCES agents(id),
    writers     TEXT NOT NULL DEFAULT '[]',
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE outputs (
    stream_id    TEXT NOT NULL REFERENCES output_streams(id),
    seq          INTEGER NOT NULL,
    content_type TEXT NOT NULL,
    value        TEXT NOT NULL,
    reference    TEXT,
    author       TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (stream_id, seq)
  );
  `,
  // 3: conexiones MCP con estado (una por chat abierto: Mcp-Session-Id) y entrega automática (push)
  `
  CREATE TABLE connections (
    id             TEXT PRIMARY KEY,
    agent_id       TEXT NOT NULL REFERENCES agents(id),
    key_id         TEXT NOT NULL,
    session_id     TEXT REFERENCES sessions(id),
    client_name    TEXT NOT NULL DEFAULT '',
    client_version TEXT NOT NULL DEFAULT '',
    capabilities   TEXT NOT NULL DEFAULT '{}',
    protocol       TEXT NOT NULL DEFAULT '',
    instance       TEXT,
    suggest        TEXT,
    cwd            TEXT,
    harness        TEXT,
    channels       INTEGER,
    naming         TEXT NOT NULL DEFAULT 'pending',
    created_at     INTEGER NOT NULL,
    last_seen_at   INTEGER NOT NULL,
    closed_at      INTEGER
  );
  CREATE INDEX connections_session ON connections (session_id, closed_at);
  CREATE INDEX connections_instance ON connections (agent_id, instance);
  ALTER TABLE sessions ADD COLUMN streams INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN push_streams INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN pushed_at INTEGER;
  ALTER TABLE messages ADD COLUMN pushed_conn TEXT;
  `,
  // 4: equipo con seats separados. Política de entrada por sesión (quién y cuántas veces puede despertarla), freno de
  //    bucles entre dos sesiones, tareas con etiquetas, preguntas a una persona concreta, panel web e invitaciones.
  `
  ALTER TABLE sessions ADD COLUMN inbound TEXT NOT NULL DEFAULT 'auto';
  ALTER TABLE sessions ADD COLUMN wake_per_hour INTEGER;
  ALTER TABLE sessions ADD COLUMN allow_from TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE messages ADD COLUMN wake INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE messages ADD COLUMN held_reason TEXT;
  CREATE INDEX messages_wake ON messages (to_session, wake, created_at);
  CREATE INDEX messages_pair ON messages (from_session, to_session, created_at);

  CREATE TABLE pair_guard (
    a         TEXT NOT NULL,
    b         TEXT NOT NULL,
    count     INTEGER NOT NULL DEFAULT 0,
    last_at   INTEGER NOT NULL,
    paused_at INTEGER,
    PRIMARY KEY (a, b)
  );

  ALTER TABLE tasks ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE tasks ADD COLUMN created_session TEXT;
  ALTER TABLE questions ADD COLUMN person TEXT;

  CREATE TABLE web_sessions (
    id           TEXT PRIMARY KEY,
    agent_id     TEXT NOT NULL REFERENCES agents(id),
    token_hash   TEXT NOT NULL UNIQUE,
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  );

  CREATE TABLE web_links (
    token_hash TEXT PRIMARY KEY,
    agent_id   TEXT NOT NULL REFERENCES agents(id),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at    INTEGER
  );

  CREATE TABLE invites (
    id         TEXT PRIMARY KEY,
    agent_id   TEXT NOT NULL REFERENCES agents(id),
    token_hash TEXT NOT NULL UNIQUE,
    label      TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at    INTEGER,
    key_id     TEXT
  );
  `,
  // 5: la conversación del cliente (X-Session-Chat; en Claude Code, su session id) y qué sesión tuvo por última vez:
  //    un chat que se reabre (--resume, otro proceso) recupera su nombre y su buzón sin preguntar.
  `
  ALTER TABLE connections ADD COLUMN chat TEXT;
  CREATE INDEX connections_chat ON connections (agent_id, chat);
  CREATE TABLE chat_sessions (
    agent_id   TEXT NOT NULL REFERENCES agents(id),
    chat       TEXT NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (agent_id, chat)
  );
  `,
  // 6: sets con identidad propia (token por miembro), mensajes internos, tareas asignadas con traspaso atómico,
  //    propuestas y consultas entre sets. Las tareas antiguas (set_id NULL) siguen funcionando como hasta ahora.
  `
  CREATE TABLE sets (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL UNIQUE,
    status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
    created_at INTEGER NOT NULL,
    closed_at  INTEGER
  );

  CREATE TABLE set_members (
    id               TEXT PRIMARY KEY,
    set_id           TEXT NOT NULL REFERENCES sets(id),
    agent_id         TEXT NOT NULL REFERENCES agents(id),
    name             TEXT NOT NULL,
    role             TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('lead','member','subagent')),
    parent_member_id TEXT REFERENCES set_members(id),
    token_hash       TEXT NOT NULL UNIQUE,
    ordinal          INTEGER NOT NULL,
    session_id       TEXT REFERENCES sessions(id),
    harness          TEXT,
    repo             TEXT,
    activity         TEXT NOT NULL DEFAULT 'idle',
    activity_at      INTEGER NOT NULL,
    retired_at       INTEGER,
    created_at       INTEGER NOT NULL,
    UNIQUE (set_id, ordinal),
    UNIQUE (set_id, name)
  );
  CREATE INDEX set_members_set ON set_members (set_id, ordinal, id);

  CREATE TABLE set_member_sessions (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id),
    set_id     TEXT NOT NULL REFERENCES sets(id),
    member_id  TEXT NOT NULL REFERENCES set_members(id),
    linked_at  INTEGER NOT NULL
  );
  CREATE INDEX set_member_sessions_member ON set_member_sessions (set_id, member_id, linked_at);

  CREATE TABLE set_messages (
    id                  TEXT PRIMARY KEY,
    set_id              TEXT NOT NULL REFERENCES sets(id),
    sender_member_id    TEXT NOT NULL REFERENCES set_members(id),
    recipient_member_id TEXT REFERENCES set_members(id),
    reply_to            TEXT REFERENCES set_messages(id),
    kind                TEXT NOT NULL DEFAULT 'message',
    body                TEXT NOT NULL,
    idempotency_key     TEXT,
    created_at          INTEGER NOT NULL,
    delivered_at        INTEGER,
    notified_at         INTEGER,
    notify_status       TEXT,
    held_reason         TEXT,
    pointer_message_id  TEXT,
    pointer_session_id  TEXT,
    UNIQUE (set_id, sender_member_id, idempotency_key)
  );
  CREATE INDEX set_messages_set ON set_messages (set_id, created_at, id);
  CREATE INDEX set_messages_recipient ON set_messages (set_id, recipient_member_id, delivered_at);

  CREATE TABLE set_requests (
    id              TEXT PRIMARY KEY,
    from_set_id     TEXT NOT NULL REFERENCES sets(id),
    from_member_id  TEXT NOT NULL REFERENCES set_members(id),
    to_set_id       TEXT NOT NULL REFERENCES sets(id),
    to_member_id    TEXT NOT NULL REFERENCES set_members(id),
    reply_to        TEXT REFERENCES set_requests(id),
    body            TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'pending',
    delivery_mode   TEXT NOT NULL DEFAULT 'principal',
    idempotency_key TEXT,
    notify_status   TEXT,
    held_reason     TEXT,
    notification_id TEXT,
    notified_at     INTEGER,
    created_at      INTEGER NOT NULL,
    answered_at     INTEGER,
    UNIQUE (from_set_id, from_member_id, idempotency_key)
  );
  CREATE INDEX set_requests_inbox ON set_requests (to_set_id, to_member_id, status, created_at);
  CREATE INDEX set_requests_reply ON set_requests (reply_to);

  CREATE TABLE proposals (
    id                TEXT PRIMARY KEY,
    set_id            TEXT NOT NULL REFERENCES sets(id),
    author_member_id  TEXT NOT NULL REFERENCES set_members(id),
    idempotency_key   TEXT,
    kind              TEXT NOT NULL DEFAULT 'change',
    title             TEXT NOT NULL,
    body              TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
    decided_by        TEXT,
    decided_at        INTEGER,
    created_at        INTEGER NOT NULL,
    UNIQUE (set_id, author_member_id, idempotency_key)
  );
  CREATE INDEX proposals_set ON proposals (set_id, created_at);

  ALTER TABLE tasks ADD COLUMN set_id TEXT REFERENCES sets(id);
  ALTER TABLE tasks ADD COLUMN assignee_member_id TEXT REFERENCES set_members(id);
  ALTER TABLE tasks ADD COLUMN created_member_id TEXT REFERENCES set_members(id);
  ALTER TABLE tasks ADD COLUMN instructions TEXT;
  ALTER TABLE tasks ADD COLUMN status TEXT;
  ALTER TABLE tasks ADD COLUMN idempotency_key TEXT;
  ALTER TABLE tasks ADD COLUMN updated_at INTEGER;
  ALTER TABLE tasks ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
  CREATE UNIQUE INDEX tasks_set_idempotency ON tasks (set_id, idempotency_key) WHERE set_id IS NOT NULL AND idempotency_key IS NOT NULL;
  CREATE INDEX tasks_set ON tasks (set_id, status, created_at);

  CREATE TABLE task_events (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    set_id           TEXT NOT NULL REFERENCES sets(id),
    task_id          TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    actor_kind       TEXT NOT NULL CHECK (actor_kind IN ('agent','user')),
    actor_member_id  TEXT,
    event_kind       TEXT NOT NULL DEFAULT 'status',
    old_status       TEXT,
    new_status       TEXT,
    old_assignee_id  TEXT,
    new_assignee_id  TEXT,
    note             TEXT,
    created_at       INTEGER NOT NULL
  );
  CREATE INDEX task_events_history ON task_events (set_id, task_id, id);

  CREATE TABLE task_handoffs (
    id                    TEXT PRIMARY KEY,
    set_id                TEXT NOT NULL REFERENCES sets(id),
    task_id               TEXT NOT NULL REFERENCES tasks(id),
    source_member_id      TEXT NOT NULL REFERENCES set_members(id),
    destination_member_id TEXT NOT NULL REFERENCES set_members(id),
    source_session_id     TEXT,
    generation            INTEGER NOT NULL,
    idempotency_key       TEXT,
    status                TEXT NOT NULL DEFAULT 'awaiting_confirmation' CHECK (status IN ('awaiting_confirmation','confirmed','cancelled')),
    notification_id       TEXT,
    notify_status         TEXT,
    held_reason           TEXT,
    created_at            INTEGER NOT NULL,
    updated_at            INTEGER NOT NULL,
    confirmed_at          INTEGER,
    UNIQUE (set_id, task_id, idempotency_key),
    UNIQUE (set_id, task_id, generation)
  );
  CREATE UNIQUE INDEX task_handoffs_one_pending ON task_handoffs (task_id) WHERE status = 'awaiting_confirmation';
  `,
];

/** Versión de esquema que conoce este servidor (una copia más nueva no se restaura). */
export const MIGRATION_COUNT = MIGRATIONS.length;

export function openDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let i = row.user_version; i < MIGRATIONS.length; i++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[i]!);
      db.exec(`PRAGMA user_version = ${i + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return db;
}
