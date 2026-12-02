import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_VERSION = 2;

function enableWal(db) {
  // SQLite can return BUSY immediately when two processes switch a new database to WAL.
  db.exec('PRAGMA busy_timeout = 100');
  const deadline = performance.now() + 5000;
  const delay = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      db.exec('PRAGMA journal_mode = WAL');
      break;
    } catch (error) {
      const resultCode = error.errcode & 255;
      const remaining = deadline - performance.now();
      if ((resultCode !== 5 && resultCode !== 6) || remaining <= 0) throw error;
      Atomics.wait(delay, 0, 0, Math.min(50, remaining));
    }
  }
  db.exec('PRAGMA busy_timeout = 5000');
}

function transaction(db, operation, mode = '') {
  db.exec(mode ? `BEGIN ${mode}` : 'BEGIN');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function projectDocument(project, id) {
  const { published, ...fields } = project;
  return JSON.stringify({ ...fields, id });
}

function readProject(row, includePublished) {
  if (!row) return undefined;
  const project = JSON.parse(row.document);
  if (includePublished) project.published = Boolean(row.published);
  return project;
}

function migrate(db, seedProjects) {
  transaction(db, () => {
    const { user_version: version } = db.prepare('PRAGMA user_version').get();
    if (version === SCHEMA_VERSION) return;
    if (version < 0 || version > SCHEMA_VERSION) throw new Error(`Unsupported SQLite schema version ${version}.`);

    if (version === 0) {
      db.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        document TEXT NOT NULL CHECK (json_valid(document)),
        published INTEGER NOT NULL CHECK (published IN (0, 1)),
        position INTEGER NOT NULL UNIQUE
      ) STRICT;

      CREATE TABLE media (
        stem TEXT PRIMARY KEY,
        width INTEGER NOT NULL CHECK (width > 0),
        height INTEGER NOT NULL CHECK (height > 0),
        full BLOB NOT NULL,
        thumbnail BLOB NOT NULL
      ) STRICT;

      CREATE TABLE enquiries (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL UNIQUE,
        fingerprint TEXT NOT NULL,
        received_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'new',
        name TEXT NOT NULL,
        contact TEXT NOT NULL,
        project_type TEXT NOT NULL,
        plot_size TEXT NOT NULL,
        city TEXT NOT NULL,
        message TEXT NOT NULL,
        sketch_sizes TEXT NOT NULL,
        sketch BLOB
      ) STRICT;
      CREATE INDEX enquiries_newest ON enquiries (received_at DESC, id DESC);
      CREATE INDEX enquiries_status ON enquiries (status, received_at DESC, id DESC);

      CREATE TABLE admin_password (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        hash TEXT NOT NULL
      ) STRICT;

      CREATE TABLE admin_sessions (
        token_hash TEXT PRIMARY KEY,
        expires_at_ms INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX admin_sessions_expiry ON admin_sessions (expires_at_ms);
      `);

      const insertSeed = db.prepare('INSERT INTO projects VALUES (?, ?, 1, ?)');
      seedProjects.forEach((project, position) => {
        insertSeed.run(project.id, projectDocument(project, project.id), position);
      });
    }

    db.exec(`
      CREATE TABLE enquiry_notifications (
        enquiry_id TEXT PRIMARY KEY REFERENCES enquiries(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'leased', 'sent', 'failed')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        next_at_ms INTEGER NOT NULL,
        lease_token TEXT,
        lease_expires_at_ms INTEGER,
        CHECK ((status = 'leased' AND lease_token IS NOT NULL AND lease_expires_at_ms IS NOT NULL)
          OR (status <> 'leased' AND lease_token IS NULL AND lease_expires_at_ms IS NULL))
      ) STRICT;
      CREATE INDEX enquiry_notifications_ready ON enquiry_notifications (next_at_ms) WHERE status = 'queued';
      CREATE INDEX enquiry_notifications_expired ON enquiry_notifications (lease_expires_at_ms) WHERE status = 'leased';
    `);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }, 'IMMEDIATE');
}

function bytesFrom(value) {
  return value == null ? undefined : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

export function openStore(filename, seedProjects) {
  const db = new DatabaseSync(filename);
  try {
    enableWal(db);
    migrate(db, seedProjects);

    const checkReadable = db.prepare('SELECT id FROM projects LIMIT 1');
    const allProjects = db.prepare('SELECT document, published FROM projects ORDER BY position');
    const publishedProjects = db.prepare('SELECT document FROM projects WHERE published = 1 ORDER BY position');
    const findProject = db.prepare('SELECT document, published FROM projects WHERE id = ?');
    const insertProject = db.prepare(`
      INSERT INTO projects (id, document, published, position)
      VALUES (?, ?, ?, (SELECT COALESCE(MAX(position) + 1, 0) FROM projects))
      ON CONFLICT (id) DO NOTHING
    `);
    const updateProject = db.prepare('UPDATE projects SET document = ?, published = ? WHERE id = ?');

    const insertMedia = db.prepare('INSERT INTO media (stem, width, height, full, thumbnail) VALUES (?, ?, ?, ?, ?)');
    const mediaVisibility = `EXISTS (
      SELECT 1 FROM projects, json_each(projects.document, '$.img') AS images
      WHERE projects.published = 1 AND json_extract(images.value, '$[0]') = media.stem
    ) AS published`;
    const fetchMedia = db.prepare(`SELECT width, height, full, thumbnail, ${mediaVisibility} FROM media WHERE stem = ?`);
    const fetchMediaInfo = db.prepare(`SELECT width, height, ${mediaVisibility} FROM media WHERE stem = ?`);

    const insertEnquiry = db.prepare(`
      INSERT INTO enquiries (id, request_id, fingerprint, received_at, name, contact,
        project_type, plot_size, city, message, sketch_sizes, sketch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (request_id) DO NOTHING RETURNING id
    `);
    const findEnquiry = db.prepare('SELECT id, fingerprint FROM enquiries WHERE request_id = ?');
    const enquiryDetails = `e.id, e.received_at AS receivedAt, e.name, e.contact, e.project_type AS projectType,
      e.plot_size AS plotSize, e.city, e.message, e.sketch_sizes AS sketchSizes`;
    const enquirySummary = `${enquiryDetails}, e.status, e.sketch IS NOT NULL AS hasSketch,
      CASE n.status
        WHEN 'queued' THEN 'pending'
        WHEN 'leased' THEN 'pending'
        ELSE COALESCE(n.status, 'none')
      END AS mailStatus`;
    const enquiriesWithNotifications = `FROM enquiries AS e
      LEFT JOIN enquiry_notifications AS n ON n.enquiry_id = e.id`;
    const allEnquiries = db.prepare(`
      SELECT ${enquirySummary} ${enquiriesWithNotifications} ORDER BY e.received_at DESC, e.id DESC LIMIT ? OFFSET ?
    `);
    const enquiriesByStatus = db.prepare(`
      SELECT ${enquirySummary} ${enquiriesWithNotifications} WHERE e.status = ?
      ORDER BY e.received_at DESC, e.id DESC LIMIT ? OFFSET ?
    `);
    const countEnquiries = db.prepare('SELECT COUNT(*) AS total FROM enquiries');
    const countByStatus = db.prepare('SELECT COUNT(*) AS total FROM enquiries WHERE status = ?');
    const updateEnquiryStatus = db.prepare('UPDATE enquiries SET status = ? WHERE id = ?');
    const findEnquiryId = db.prepare('SELECT 1 FROM enquiries WHERE id = ?');
    const fetchSketch = db.prepare('SELECT sketch FROM enquiries WHERE id = ?');
    const enqueueNotification = db.prepare('INSERT INTO enquiry_notifications (enquiry_id, next_at_ms) VALUES (?, ?)');
    const leaseNotification = db.prepare(`
      UPDATE enquiry_notifications
      SET status = 'leased', attempts = attempts + 1, lease_token = ?, lease_expires_at_ms = ?
      WHERE enquiry_id = (
        SELECT enquiry_id FROM enquiry_notifications
        WHERE (status = 'queued' AND next_at_ms <= ?) OR (status = 'leased' AND lease_expires_at_ms <= ?)
        ORDER BY CASE status WHEN 'queued' THEN next_at_ms ELSE lease_expires_at_ms END, enquiry_id
        LIMIT 1
      )
      RETURNING enquiry_id AS id, attempts
    `);
    const fetchNotificationDetails = db.prepare(`SELECT ${enquiryDetails}, e.sketch FROM enquiries AS e WHERE e.id = ?`);
    const completeNotification = db.prepare(`
      UPDATE enquiry_notifications
      SET status = ?, next_at_ms = COALESCE(?, next_at_ms), lease_token = NULL, lease_expires_at_ms = NULL
      WHERE enquiry_id = ? AND status = 'leased' AND lease_token = ?
    `);
    const requeueNotification = db.prepare(`
      UPDATE enquiry_notifications
      SET status = 'queued', attempts = 0, next_at_ms = ?
      WHERE enquiry_id = ? AND status = 'failed'
    `);

    const fetchPasswordHash = db.prepare('SELECT hash FROM admin_password WHERE id = 1');
    const savePasswordHash = db.prepare(`
      INSERT INTO admin_password (id, hash) VALUES (1, ?)
      ON CONFLICT (id) DO UPDATE SET hash = excluded.hash
    `);
    const insertSession = db.prepare('INSERT INTO admin_sessions (token_hash, expires_at_ms) VALUES (?, ?)');
    const insertVerifiedSession = db.prepare(`
      INSERT INTO admin_sessions (token_hash, expires_at_ms)
      SELECT ?, ? FROM admin_password WHERE id = 1 AND hash = ?
    `);
    const verifySession = db.prepare('SELECT 1 FROM admin_sessions WHERE token_hash = ? AND expires_at_ms > ?');
    const expireSessions = db.prepare('DELETE FROM admin_sessions WHERE expires_at_ms <= ?');
    const deleteSession = db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?');

    return {
      close() {
        db.close();
      },

      isReadable() {
        try {
          checkReadable.get();
          return true;
        } catch {
          return false;
        }
      },

      listProjects(includeDrafts = false) {
        const rows = includeDrafts ? allProjects.all() : publishedProjects.all();
        return rows.map(row => readProject(row, includeDrafts));
      },

      getProject(id) {
        return readProject(findProject.get(id), true);
      },

      createProject(project, published) {
        return insertProject.run(project.id, projectDocument(project, project.id), Number(published)).changes === 1;
      },

      updateProject(id, project, published) {
        return updateProject.run(projectDocument(project, id), Number(published), id).changes === 1;
      },

      saveMedia(stem, width, height, full, thumbnail) {
        insertMedia.run(stem, width, height, full, thumbnail);
      },

      getMedia(stem, { bytes = true } = {}) {
        const row = (bytes ? fetchMedia : fetchMediaInfo).get(stem);
        if (!row) return undefined;
        const media = { width: row.width, height: row.height, published: Boolean(row.published) };
        if (bytes) {
          media.full = bytesFrom(row.full);
          media.thumbnail = bytesFrom(row.thumbnail);
        }
        return media;
      },

      createEnquiry({ requestId, name, contact, projectType, plotSize, city, message, sketchSizes }, sketch = null, queueMail = false) {
        const fields = [name, contact, projectType, plotSize, city, message, sketchSizes];
        const hash = createHash('sha256').update(JSON.stringify(fields));
        if (sketch !== null) hash.update('\0').update(sketch);
        const fingerprint = hash.digest('hex');
        return transaction(db, () => {
          const now = new Date();
          const row = insertEnquiry.get(randomUUID(), requestId, fingerprint, now.toISOString(), ...fields, sketch);
          if (row) {
            if (queueMail) enqueueNotification.run(row.id, now.getTime());
            return { id: row.id, created: true };
          }

          const previous = findEnquiry.get(requestId);
          if (previous.fingerprint !== fingerprint) return { id: previous.id, created: false, conflict: true };
          return { id: previous.id, created: false };
        }, 'IMMEDIATE');
      },

      listEnquiries(status, page, pageSize) {
        return transaction(db, () => {
          const offset = (page - 1) * pageSize;
          const filtered = status && status !== 'all';
          const rows = filtered ? enquiriesByStatus.all(status, pageSize, offset) : allEnquiries.all(pageSize, offset);
          const { total } = filtered ? countByStatus.get(status) : countEnquiries.get();
          const items = rows.map(row => ({ ...row, hasSketch: Boolean(row.hasSketch) }));
          return { items, total };
        });
      },

      setEnquiryStatus(id, status) {
        return updateEnquiryStatus.run(status, id).changes === 1;
      },

      hasEnquiry(id) {
        return Boolean(findEnquiryId.get(id));
      },

      getEnquirySketch(id) {
        return bytesFrom(fetchSketch.get(id)?.sketch);
      },

      claimNotification(nowMs, leaseMs) {
        return transaction(db, () => {
          const lease = randomUUID();
          const row = leaseNotification.get(lease, nowMs + leaseMs, nowMs, nowMs);
          if (!row) return undefined;
          const detail = fetchNotificationDetails.get(row.id);
          return { ...detail, sketch: bytesFrom(detail.sketch), lease, attempts: row.attempts };
        }, 'IMMEDIATE');
      },

      finishNotification(id, lease, { status, nextAt }) {
        if (status === 'pending') {
          if (!Number.isSafeInteger(nextAt)) throw new TypeError('A pending notification requires a retry timestamp.');
          return completeNotification.run('queued', nextAt, id, lease).changes === 1;
        }
        if (status !== 'sent' && status !== 'failed') throw new TypeError('Unsupported notification status.');
        return completeNotification.run(status, null, id, lease).changes === 1;
      },

      retryNotification(id, nowMs) {
        return requeueNotification.run(nowMs, id).changes === 1;
      },

      getPasswordHash() {
        return fetchPasswordHash.get()?.hash;
      },

      setPasswordHash(hash) {
        transaction(db, () => {
          savePasswordHash.run(hash);
          db.exec('DELETE FROM admin_sessions');
        }, 'IMMEDIATE');
      },

      createSession(tokenHash, expiresAtMs, expectedPasswordHash) {
        expireSessions.run(Date.now());
        if (expectedPasswordHash !== undefined) {
          return insertVerifiedSession.run(tokenHash, expiresAtMs, expectedPasswordHash).changes === 1;
        }
        return insertSession.run(tokenHash, expiresAtMs).changes === 1;
      },

      hasSession(tokenHash, nowMs) {
        return Boolean(verifySession.get(tokenHash, nowMs));
      },

      deleteSession(tokenHash) {
        return deleteSession.run(tokenHash).changes === 1;
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
