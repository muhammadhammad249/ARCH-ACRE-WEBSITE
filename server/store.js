import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createClient } from '@libsql/client/web';

const SCHEMA_VERSION = 7;
const siteMigrations = [
  {
    id: 'unpublish-adeel-residence',
    sql: 'UPDATE projects SET published = 0 WHERE id = ? AND published = 1',
    args: ['adeel-residence'],
  },
  {
    id: 'correct-agahe-spelling',
    sql: 'UPDATE projects SET document = replace(document, ?, ?) WHERE id = ?',
    args: ['Aagahe', 'Agahe', 'girl-friendly-toilet-block-with-aagahe'],
  },
  {
    id: 'rename-mumtaz-park-kot-adu',
    sql: 'UPDATE projects SET document = replace(document, ?, ?) WHERE id = ?',
    args: ['Kot Adu Park', 'Mumtaz Park Kot Adu', 'kot-adu-park'],
  },
  {
    id: 'rename-khosa-house-interior',
    sql: "UPDATE projects SET document = json_set(document, '$.t', ?) WHERE id = ? AND json_extract(document, '$.t') = ?",
    args: ['Khosa House Interior', 'khosa-house-bathroom-interiors', 'Khosa House Bathroom Interiors'],
  },
  {
    id: 'correct-kot-addu-spelling',
    sql: 'UPDATE projects SET document = replace(document, ?, ?) WHERE id = ? AND instr(document, ?) > 0',
    args: ['Kot Adu', 'Kot Addu', 'kot-adu-park', 'Kot Adu'],
  },
];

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

function createLocalDriver(filename) {
  const db = new DatabaseSync(filename);
  enableWal(db);

  const wrap = target => ({
    async get(sql, args = []) {
      return target.prepare(sql).get(...args);
    },
    async all(sql, args = []) {
      return target.prepare(sql).all(...args);
    },
    async run(sql, args = []) {
      return { changes: Number(target.prepare(sql).run(...args).changes) };
    },
    async exec(sql) {
      target.exec(sql);
    },
  });

  const base = wrap(db);
  return {
    ...base,
    isLocal: true,
    async transaction(operation, mode = '') {
      db.exec(mode ? `BEGIN ${mode}` : 'BEGIN');
      try {
        const result = await operation(base);
        db.exec('COMMIT');
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },
    async close() {
      db.close();
    },
  };
}

function createLibsqlDriver(url, authToken) {
  const client = createClient({ url, authToken });

  const wrap = executor => ({
    async get(sql, args = []) {
      const result = await executor.execute({ sql, args });
      return result.rows[0];
    },
    async all(sql, args = []) {
      const result = await executor.execute({ sql, args });
      return result.rows;
    },
    async run(sql, args = []) {
      const result = await executor.execute({ sql, args });
      return { changes: Number(result.rowsAffected ?? 0) };
    },
    async exec(sql) {
      if (typeof executor.executeMultiple === 'function') {
        await executor.executeMultiple(sql);
      } else {
        for (const statement of sql.split(';').map(s => s.trim()).filter(Boolean)) {
          await executor.execute(statement);
        }
      }
    },
  });

  const base = wrap(client);
  return {
    ...base,
    isLocal: false,
    async transaction(operation) {
      const tx = await client.transaction('write');
      try {
        const result = await operation(wrap(tx));
        await tx.commit();
        return result;
      } catch (error) {
        await tx.rollback();
        throw error;
      }
    },
    async close() {
      client.close();
    },
  };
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

async function migrate(driver, seedProjects) {
  await driver.transaction(async tx => {
    const tables = await tx.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('projects', 'enquiry_notifications', 'site_migrations')",
    );
    const existing = new Set(tables.map(row => row.name));
    const applied = existing.has('site_migrations') ? await tx.all('SELECT id FROM site_migrations') : [];
    const appliedIds = new Set(applied.map(row => row.id));
    const pending = siteMigrations.filter(migration => !appliedIds.has(migration.id));
    if (existing.has('projects') && existing.has('enquiry_notifications') && !pending.length) return;

    if (!existing.has('projects')) {
      await tx.exec(`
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

      for (let position = 0; position < seedProjects.length; position += 1) {
        const project = seedProjects[position];
        await tx.run('INSERT INTO projects VALUES (?, ?, 1, ?)', [
          project.id,
          projectDocument(project, project.id),
          position,
        ]);
      }
    }

    if (!existing.has('enquiry_notifications')) {
      await tx.exec(`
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
    }

    if (pending.length) {
      await tx.exec('CREATE TABLE IF NOT EXISTS site_migrations (id TEXT PRIMARY KEY) STRICT;');
      for (const migration of pending) {
        await tx.run(migration.sql, migration.args);
        await tx.run('INSERT INTO site_migrations (id) VALUES (?)', [migration.id]);
      }
    }

    if (driver.isLocal) await tx.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }, 'IMMEDIATE');
}

function bytesFrom(value) {
  if (value == null) return undefined;
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

const mediaVisibility = `EXISTS (
  SELECT 1 FROM projects, json_each(projects.document, '$.img') AS images
  WHERE projects.published = 1 AND json_extract(images.value, '$[0]') = media.stem
) AS published`;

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

export async function openStore(target, seedProjects) {
  const driver = typeof target === 'object' && target?.url
    ? createLibsqlDriver(target.url, target.authToken)
    : createLocalDriver(target);

  try {
    await migrate(driver, seedProjects);

    return {
      close() {
        return driver.close();
      },

      async isReadable() {
        try {
          await driver.get('SELECT id FROM projects LIMIT 1');
          return true;
        } catch {
          return false;
        }
      },

      async listProjects(includeDrafts = false) {
        const rows = await driver.all(
          includeDrafts
            ? 'SELECT document, published FROM projects ORDER BY position'
            : 'SELECT document FROM projects WHERE published = 1 ORDER BY position',
        );
        return rows.map(row => readProject(row, includeDrafts));
      },

      async getProject(id) {
        return readProject(await driver.get('SELECT document, published FROM projects WHERE id = ?', [id]), true);
      },

      async createProject(project, published) {
        const result = await driver.run(`
          INSERT INTO projects (id, document, published, position)
          VALUES (?, ?, ?, (SELECT COALESCE(MAX(position) + 1, 0) FROM projects))
          ON CONFLICT (id) DO NOTHING
        `, [project.id, projectDocument(project, project.id), Number(published)]);
        return result.changes === 1;
      },

      async updateProject(id, project, published) {
        const result = await driver.run(
          'UPDATE projects SET document = ?, published = ? WHERE id = ?',
          [projectDocument(project, id), Number(published), id],
        );
        return result.changes === 1;
      },

      async saveMedia(stem, width, height, full, thumbnail) {
        await driver.run(
          'INSERT INTO media (stem, width, height, full, thumbnail) VALUES (?, ?, ?, ?, ?)',
          [stem, width, height, full, thumbnail],
        );
      },

      async getMedia(stem, { bytes = true } = {}) {
        const sql = bytes
          ? `SELECT width, height, full, thumbnail, ${mediaVisibility} FROM media WHERE stem = ?`
          : `SELECT width, height, ${mediaVisibility} FROM media WHERE stem = ?`;
        const row = await driver.get(sql, [stem]);
        if (!row) return undefined;
        const media = { width: Number(row.width), height: Number(row.height), published: Boolean(row.published) };
        if (bytes) {
          media.full = bytesFrom(row.full);
          media.thumbnail = bytesFrom(row.thumbnail);
        }
        return media;
      },

      async createEnquiry({ requestId, name, contact, projectType, plotSize, city, message, sketchSizes }, sketch = null, notificationStatus) {
        const fields = [name, contact, projectType, plotSize, city, message, sketchSizes];
        const hash = createHash('sha256').update(JSON.stringify(fields));
        if (sketch !== null) hash.update('\0').update(sketch);
        const fingerprint = hash.digest('hex');

        return driver.transaction(async tx => {
          const now = new Date();
          const row = await tx.get(`
            INSERT INTO enquiries (id, request_id, fingerprint, received_at, name, contact,
              project_type, plot_size, city, message, sketch_sizes, sketch)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (request_id) DO NOTHING RETURNING id
          `, [randomUUID(), requestId, fingerprint, now.toISOString(), ...fields, sketch]);

          if (row) {
            if (notificationStatus) {
              await tx.run('INSERT INTO enquiry_notifications (enquiry_id, status, next_at_ms) VALUES (?, ?, ?)',
                [row.id, notificationStatus, now.getTime()]);
            }
            return { id: row.id, created: true };
          }

          const previous = await tx.get('SELECT id, fingerprint FROM enquiries WHERE request_id = ?', [requestId]);
          if (previous.fingerprint !== fingerprint) return { id: previous.id, created: false, conflict: true };
          return { id: previous.id, created: false };
        }, 'IMMEDIATE');
      },

      listEnquiries(status, page, pageSize) {
        return driver.transaction(async tx => {
          const offset = (page - 1) * pageSize;
          const filtered = status && status !== 'all';
          const rows = filtered
            ? await tx.all(`
                SELECT ${enquirySummary} ${enquiriesWithNotifications} WHERE e.status = ?
                ORDER BY e.received_at DESC, e.id DESC LIMIT ? OFFSET ?
              `, [status, pageSize, offset])
            : await tx.all(`
                SELECT ${enquirySummary} ${enquiriesWithNotifications}
                ORDER BY e.received_at DESC, e.id DESC LIMIT ? OFFSET ?
              `, [pageSize, offset]);
          const countRow = filtered
            ? await tx.get('SELECT COUNT(*) AS total FROM enquiries WHERE status = ?', [status])
            : await tx.get('SELECT COUNT(*) AS total FROM enquiries');
          const items = rows.map(row => ({ ...row, hasSketch: Boolean(row.hasSketch) }));
          return { items, total: Number(countRow.total) };
        });
      },

      async setEnquiryStatus(id, status) {
        const result = await driver.run('UPDATE enquiries SET status = ? WHERE id = ?', [status, id]);
        return result.changes === 1;
      },

      async hasEnquiry(id) {
        return Boolean(await driver.get('SELECT 1 FROM enquiries WHERE id = ?', [id]));
      },

      async getEnquirySketch(id) {
        const row = await driver.get('SELECT sketch FROM enquiries WHERE id = ?', [id]);
        return bytesFrom(row?.sketch);
      },

      claimNotification(nowMs, leaseMs, enquiryId = null) {
        return driver.transaction(async tx => {
          const lease = randomUUID();
          const row = await tx.get(`
            UPDATE enquiry_notifications
            SET status = 'leased', attempts = attempts + 1, lease_token = ?, lease_expires_at_ms = ?
            WHERE enquiry_id = (
              SELECT enquiry_id FROM enquiry_notifications
              WHERE (? IS NULL OR enquiry_id = ?)
                AND ((status = 'queued' AND next_at_ms <= ?) OR (status = 'leased' AND lease_expires_at_ms <= ?))
              ORDER BY CASE status WHEN 'queued' THEN next_at_ms ELSE lease_expires_at_ms END, enquiry_id
              LIMIT 1
            )
            RETURNING enquiry_id AS id, attempts
          `, [lease, nowMs + leaseMs, enquiryId, enquiryId, nowMs, nowMs]);
          if (!row) return undefined;
          const detail = await tx.get(`SELECT ${enquiryDetails}, e.sketch FROM enquiries AS e WHERE e.id = ?`, [row.id]);
          return { ...detail, sketch: bytesFrom(detail.sketch), lease, attempts: Number(row.attempts) };
        }, 'IMMEDIATE');
      },

      async finishNotification(id, lease, { status, nextAt }) {
        if (status === 'pending') {
          if (!Number.isSafeInteger(nextAt)) throw new TypeError('A pending notification requires a retry timestamp.');
          const result = await driver.run(`
            UPDATE enquiry_notifications
            SET status = 'queued', next_at_ms = ?, lease_token = NULL, lease_expires_at_ms = NULL
            WHERE enquiry_id = ? AND status = 'leased' AND lease_token = ?
          `, [nextAt, id, lease]);
          return result.changes === 1;
        }
        if (status !== 'sent' && status !== 'failed') throw new TypeError('Unsupported notification status.');
        const result = await driver.run(`
          UPDATE enquiry_notifications
          SET status = ?, lease_token = NULL, lease_expires_at_ms = NULL
          WHERE enquiry_id = ? AND status = 'leased' AND lease_token = ?
        `, [status, id, lease]);
        return result.changes === 1;
      },

      async retryNotification(id, nowMs) {
        const result = await driver.run(`
          UPDATE enquiry_notifications
          SET status = 'queued', attempts = 0, next_at_ms = ?
          WHERE enquiry_id = ? AND status = 'failed'
        `, [nowMs, id]);
        return result.changes === 1;
      },

      async getPasswordHash() {
        const row = await driver.get('SELECT hash FROM admin_password WHERE id = 1');
        return row?.hash;
      },

      setPasswordHash(hash) {
        return driver.transaction(async tx => {
          await tx.run(`
            INSERT INTO admin_password (id, hash) VALUES (1, ?)
            ON CONFLICT (id) DO UPDATE SET hash = excluded.hash
          `, [hash]);
          await tx.exec('DELETE FROM admin_sessions');
        }, 'IMMEDIATE');
      },

      async createSession(tokenHash, expiresAtMs, expectedPasswordHash) {
        await driver.run('DELETE FROM admin_sessions WHERE expires_at_ms <= ?', [Date.now()]);
        if (expectedPasswordHash !== undefined) {
          const result = await driver.run(`
            INSERT INTO admin_sessions (token_hash, expires_at_ms)
            SELECT ?, ? FROM admin_password WHERE id = 1 AND hash = ?
          `, [tokenHash, expiresAtMs, expectedPasswordHash]);
          return result.changes === 1;
        }
        const result = await driver.run('INSERT INTO admin_sessions (token_hash, expires_at_ms) VALUES (?, ?)', [tokenHash, expiresAtMs]);
        return result.changes === 1;
      },

      async hasSession(tokenHash, nowMs) {
        return Boolean(await driver.get('SELECT 1 FROM admin_sessions WHERE token_hash = ? AND expires_at_ms > ?', [tokenHash, nowMs]));
      },

      async deleteSession(tokenHash) {
        const result = await driver.run('DELETE FROM admin_sessions WHERE token_hash = ?', [tokenHash]);
        return result.changes === 1;
      },
    };
  } catch (error) {
    await driver.close();
    throw error;
  }
}
