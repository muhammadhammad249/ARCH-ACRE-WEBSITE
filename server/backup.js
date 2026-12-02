import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { databaseFile, dataDir } from './config.js';

const directory = join(dataDir, 'backups');
mkdirSync(directory, { recursive: true, mode: 0o700 });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const filename = join(directory, `arch-acre-${stamp}-${randomUUID().slice(0, 8)}.sqlite`);
const partial = `${filename}.partial`;
const database = new DatabaseSync(databaseFile, { readOnly: true });
try {
  await backup(database, partial);
  if (process.platform !== 'win32') chmodSync(partial, 0o600);
  renameSync(partial, filename);
  console.log(`Backup saved to ${filename}`);
} catch (error) {
  rmSync(partial, { force: true });
  throw error;
} finally {
  database.close();
}
