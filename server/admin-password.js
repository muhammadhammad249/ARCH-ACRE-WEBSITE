import { randomBytes } from 'node:crypto';
import { openSiteStore } from './config.js';
import { hashPassword } from './password.js';

const supplied = process.env.ARCH_ACRE_ADMIN_PASSWORD;
const password = supplied ?? randomBytes(24).toString('base64url');
if (password.length < 12 || Buffer.byteLength(password) > 256) {
  console.error('The admin password must be at least 12 characters and at most 256 bytes.');
  process.exitCode = 1;
} else {
  const hash = await hashPassword(password);
  const store = await openSiteStore();
  try {
    await store.setPasswordHash(hash);
  } finally {
    await store.close();
  }
  console.log('Admin password updated. Existing admin sessions have been signed out.');
  if (supplied === undefined) console.log(`Password: ${password}`);
}
