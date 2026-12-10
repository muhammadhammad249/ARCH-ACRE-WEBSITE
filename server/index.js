import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { waitUntil } from '@vercel/functions';
import express from 'express';
import { openSiteStore, root, seedProjects } from './config.js';
import { deliverNotification, readMailConfig, startMailWorker } from './mail.js';
import { hashPassword, verifyPassword } from './password.js';
import {
  enquiryStatuses, HttpError, object, prepareMedia, projectSlug, uuid, validateEnquiry, validateProject,
} from './validation.js';

const envFile = join(root, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const isVercel = process.env.VERCEL === '1';
const host = process.env.ARCH_ACRE_HOST || '127.0.0.1';
const port = Number(process.env.ARCH_ACRE_PORT || 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('ARCH_ACRE_PORT must be a valid port.');
const configuredOrigin = process.env.ARCH_ACRE_ORIGIN && new URL(process.env.ARCH_ACRE_ORIGIN);
if (configuredOrigin && (!['http:', 'https:'].includes(configuredOrigin.protocol)
    || configuredOrigin.href !== `${configuredOrigin.origin}/`)) {
  throw new Error('ARCH_ACRE_ORIGIN must be an HTTP or HTTPS origin without a path.');
}
if (!isVercel && process.env.NODE_ENV === 'production' && configuredOrigin?.protocol !== 'https:') {
  throw new Error('Set ARCH_ACRE_ORIGIN to the public HTTPS origin for production.');
}
const origins = new Set(['localhost', '127.0.0.1'].map(name => new URL(`http://${name}:${port}`).origin));
if (configuredOrigin) origins.add(configuredOrigin.origin);
for (const vercelHost of [process.env.VERCEL_URL, process.env.VERCEL_PROJECT_PRODUCTION_URL, process.env.VERCEL_BRANCH_URL]) {
  if (vercelHost) origins.add(`https://${vercelHost}`);
}
const hosts = new Set([...origins].map(origin => new URL(origin).host));
const wwwHost = configuredOrigin?.hostname === 'archacre.com' ? `www.${configuredOrigin.host}` : undefined;

let mail;
let mailConfigInvalid = false;
try {
  mail = readMailConfig();
} catch (error) {
  mailConfigInvalid = true;
  console.error('Could not configure email notifications.', error);
}
const notificationStatus = mail ? 'queued' : mailConfigInvalid ? 'failed' : undefined;
const store = await openSiteStore().catch(cause => {
  throw Object.assign(new Error('Could not open the site database.', { cause }), {
    code: 'ARCH_ACRE_DATABASE_UNAVAILABLE',
  });
});
if (process.env.ARCH_ACRE_ADMIN_PASSWORD && !await store.getPasswordHash()) {
  const initialPassword = process.env.ARCH_ACRE_ADMIN_PASSWORD;
  if (initialPassword.length >= 12 && Buffer.byteLength(initialPassword) <= 256) {
    await store.setPasswordHash(await hashPassword(initialPassword));
  }
}
const app = express();
app.disable('x-powered-by');
if (isVercel) app.set('trust proxy', 1);
else if (process.env.ARCH_ACRE_TRUST_LOCAL_PROXY === '1') app.set('trust proxy', 'loopback');

const categories = new Set(seedProjects.map(project => project.cat));
const originalImages = new Map(seedProjects.flatMap(project =>
  project.img.map(([stem, width, height]) => [stem, [width, height]])));
const uploadStem = /^upload-[\da-f]{32}$/;
const sessionCookie = 'arch_acre_session';
const sessionLifetime = 8 * 60 * 60 * 1000;
const cookieOptions = {
  httpOnly: true,
  secure: isVercel || configuredOrigin?.protocol === 'https:',
  sameSite: 'strict',
  path: '/',
};

function requestSession(req) {
  const cookie = req.get('cookie')?.split(';').map(value => value.trim())
    .find(value => value.startsWith(`${sessionCookie}=`));
  const token = cookie?.slice(sessionCookie.length + 1);
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
  return createHash('sha256').update(token).digest('hex');
}

async function isAdmin(req) {
  const session = requestSession(req);
  return Boolean(session && await store.hasSession(session, Date.now()));
}

async function adminOnly(req, res, next) {
  if (!await isAdmin(req)) throw new HttpError(401, 'Sign in to continue.');
  next();
}

function rateLimit(max, period, message) {
  const counts = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of counts) if (entry.until <= now) counts.delete(ip);
  }, period).unref();

  return (req, res, next) => {
    const now = Date.now();
    const ip = req.ip;
    let entry = counts.get(ip);
    if (!entry || entry.until <= now) {
      entry = { count: 0, until: now + period };
      counts.set(ip, entry);
    }
    if (++entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.until - now) / 1000)));
      throw new HttpError(429, message);
    }
    next();
  };
}

function jsonBody(limit) {
  const parse = express.json({ limit, inflate: false });
  return (req, res, next) => {
    if (!req.is('application/json')) throw new HttpError(415, 'Send the request as JSON.');
    parse(req, res, next);
  };
}

async function imageDimensions(stem) {
  if (originalImages.has(stem)) return originalImages.get(stem);
  if (!uploadStem.test(stem)) return undefined;
  const image = await store.getMedia(stem, { bytes: false });
  return image && [image.width, image.height];
}

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'DENY',
  });
  const requestHost = req.get('host')?.toLowerCase();
  if (wwwHost && requestHost === wwwHost) {
    const path = req.originalUrl.startsWith('/') ? req.originalUrl : '/';
    return res.redirect(308, `${configuredOrigin.origin}${path}`);
  }
  if (!hosts.has(requestHost)) throw new HttpError(403, 'This host is not authorized.');
  next();
});

app.use('/api', (req, res, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const origin = req.get('origin');
    const requestHost = req.get('host')?.toLowerCase();
    if (req.get('sec-fetch-site') === 'cross-site'
        || (origin && (!origins.has(origin) || new URL(origin).host !== requestHost))) {
      throw new HttpError(403, 'This request must come from the same site.');
    }
  }
  next();
});

app.get('/api/health', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!await store.isReadable()) return res.status(503).json({ status: 'unavailable' });
  if (mailConfigInvalid) return res.status(503).json({ status: 'degraded', component: 'email_configuration' });
  res.json({ status: 'ok' });
});
app.get('/api/categories', (_req, res) => res.json({ categories: [...categories] }));
app.get('/api/projects', async (_req, res) => res.set('Cache-Control', 'no-cache').json(await store.listProjects()));
app.get('/portfolio.js', async (_req, res) => {
  const projects = JSON.stringify(await store.listProjects()).replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  res.set('Cache-Control', 'no-cache').type('text/javascript').send(`window.ARCH_ACRE_PROJECTS = ${projects};\n`);
});

// Server-render project metadata so search engines receive a unique page for every project.
app.get('/projects/:slug', async (req, res, next) => {
  try {
    const { slug } = req.params;
    if (!projectSlug.test(slug)) return res.sendStatus(404);
    const project = await store.getProject(slug);
    if (!project || !project.published) return res.sendStatus(404);

    const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character]);
    const title = `${project.t} | ARCH ACRE`;
    const description = project.desc || `${project.t} - Architecture project by ARCH ACRE.`;
    const canonicalUrl = `https://archacre.com/projects/${encodeURIComponent(slug)}`;
    const keywords = Array.isArray(project.kw) ? project.kw.join(', ')
      : Array.isArray(project.tags) ? project.tags.join(', ') : '';

    let html = await readFile(join(root, 'index.html'), 'utf8');
    const replaceTag = (pattern, replacement) => { html = html.replace(pattern, replacement); };
    replaceTag(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtml(title)}</title>`);
    replaceTag(/<meta\s+name=["']description["'][^>]*>/i,
      `<meta name="description" content="${escapeHtml(description)}">`);
    replaceTag(/<meta\s+name=["']keywords["'][^>]*>/i,
      `<meta name="keywords" content="${escapeHtml(keywords)}">`);
    replaceTag(/<meta\s+property=["']og:title["'][^>]*>/i,
      `<meta property="og:title" content="${escapeHtml(title)}">`);
    replaceTag(/<meta\s+property=["']og:description["'][^>]*>/i,
      `<meta property="og:description" content="${escapeHtml(description)}">`);

    const canonicalTag = `<link rel="canonical" href="${escapeHtml(canonicalUrl)}">`;
    if (/<link\s+rel=["']canonical["']/i.test(html)) {
      replaceTag(/<link\s+rel=["']canonical["'][^>]*>/i, canonicalTag);
    } else {
      html = html.replace('</head>', `  ${canonicalTag}\n</head>`);
    }
    const ogUrlTag = `<meta property="og:url" content="${escapeHtml(canonicalUrl)}">`;
    if (/<meta\s+property=["']og:url["'][^>]*>/i.test(html)) {
      replaceTag(/<meta\s+property=["']og:url["'][^>]*>/i, ogUrlTag);
    } else {
      html = html.replace('</head>', `  ${ogUrlTag}\n</head>`);
    }
    res.set('Cache-Control', 'no-cache').type('html').send(html);
  } catch (error) {
    next(error);
  }
});

const enquiryLimit = rateLimit(16, 15 * 60 * 1000, 'Too many enquiries. Please try again in a few minutes.');
app.post('/api/enquiries', enquiryLimit, jsonBody('3mb'), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (object(req.body).honeypot) return res.status(201).json({ id: randomUUID() });
  const { enquiry, sketch } = await validateEnquiry(req.body);
  const result = await store.createEnquiry(enquiry, sketch, notificationStatus);
  if (result.conflict) throw new HttpError(409, 'This request ID already belongs to another enquiry. Reload the form and try again.');
  if (isVercel && mail) {
    waitUntil(deliverNotification(store, mail, result.id).catch(error => {
      console.error(`Could not process the email notification for enquiry ${result.id}.`, error);
    }));
  }
  res.status(result.created ? 201 : 200).json({ id: result.id });
});

const admin = express.Router();
app.use('/api/admin', admin);
admin.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
admin.get('/session', async (req, res) => {
  res.json({ authenticated: await isAdmin(req), configured: Boolean(await store.getPasswordHash()) });
});

const loginLimit = rateLimit(8, 15 * 60 * 1000, 'Too many sign-in attempts. Please try again in a few minutes.');
admin.post('/login', loginLimit, jsonBody('2kb'), async (req, res) => {
  const stored = await store.getPasswordHash();
  if (!stored) throw new HttpError(503, 'Set an admin password before signing in.');
  if (!await verifyPassword(object(req.body).password, stored)) throw new HttpError(401, 'The password is incorrect.');
  const token = randomBytes(32).toString('base64url');
  const hashed = createHash('sha256').update(token).digest('hex');
  if (!await store.createSession(hashed, Date.now() + sessionLifetime, stored)) {
    throw new HttpError(401, 'The password changed. Sign in again.');
  }
  const prior = requestSession(req);
  if (prior) await store.deleteSession(prior);
  res.cookie(sessionCookie, token, { ...cookieOptions, maxAge: sessionLifetime }).json({ authenticated: true });
});
admin.post('/logout', jsonBody('2kb'), async (req, res) => {
  const session = requestSession(req);
  if (session) await store.deleteSession(session);
  res.clearCookie(sessionCookie, cookieOptions).json({ authenticated: false });
});

admin.use(adminOnly);
admin.get('/enquiries', async (req, res) => {
  const status = req.query.status ?? 'all';
  const page = req.query.page ?? '1';
  if (status !== 'all' && !enquiryStatuses.has(status)) throw new HttpError(400, 'Choose a valid enquiry status.');
  if (typeof page !== 'string' || !/^[1-9][0-9]{0,5}$/.test(page)) throw new HttpError(400, 'Choose a valid page.');
  const pageSize = 25;
  res.json({ ...await store.listEnquiries(status, Number(page), pageSize), page: Number(page), pageSize });
});
admin.patch('/enquiries/:id', jsonBody('2kb'), async (req, res) => {
  const { status } = object(req.body);
  if (!enquiryStatuses.has(status)) throw new HttpError(400, 'Choose a valid enquiry status.');
  if (!uuid.test(req.params.id) || !await store.setEnquiryStatus(req.params.id, status)) {
    throw new HttpError(404, 'Enquiry not found.');
  }
  res.json({ status });
});
admin.get('/enquiries/:id/sketch', async (req, res) => {
  const id = req.params.id;
  const sketch = uuid.test(id) && await store.getEnquirySketch(id);
  if (!sketch) throw new HttpError(404, 'Sketch not found.');
  res.attachment(`arch-acre-sketch-${id}.png`).send(sketch);
});
admin.post('/enquiries/:id/retry-notification', jsonBody('2kb'), async (req, res) => {
  object(req.body);
  const id = req.params.id;
  if (!uuid.test(id) || !await store.hasEnquiry(id)) throw new HttpError(404, 'Enquiry not found.');
  if (!mail) throw new HttpError(503, 'Email notifications are not configured.');
  if (!await store.retryNotification(id, Date.now())) {
    throw new HttpError(409, 'Only failed email notifications can be retried.');
  }
  if (isVercel) {
    const mailStatus = await deliverNotification(store, mail, id) ?? 'pending';
    return res.json({ mailStatus });
  }
  res.json({ mailStatus: 'pending' });
});

admin.get('/projects', async (_req, res) => res.json(await store.listProjects(true)));
admin.post('/projects', jsonBody('128kb'), async (req, res) => {
  const { project, published } = await validateProject(req.body, categories, imageDimensions);
  if (!await store.createProject(project, published)) throw new HttpError(409, 'A project already uses that slug.');
  res.status(201).json({ ...project, published });
});
admin.put('/projects/:id', jsonBody('128kb'), async (req, res) => {
  const id = req.params.id;
  if (!projectSlug.test(id)) throw new HttpError(404, 'Project not found.');
  const { project, published } = await validateProject({ ...object(req.body), id }, categories, imageDimensions);
  if (!await store.updateProject(id, project, published)) throw new HttpError(404, 'Project not found.');
  res.json({ ...project, published });
});
const mediaLimit = rateLimit(32, 5 * 60 * 1000, 'Too many image uploads. Please try again in a few minutes.');
admin.post('/media', mediaLimit, jsonBody('12mb'), async (req, res) => {
  const { width, height, full, thumbnail } = await prepareMedia(req.body);
  const stem = `upload-${randomUUID().replace(/-/g, '')}`;
  await store.saveMedia(stem, width, height, full, thumbnail);
  res.status(201).json({ image: [stem, width, height] });
});

const publicFiles = ['favicon.ico', 'favicon.svg', 'robots.txt', 'og-image.jpg', 'founder.jpg',
  'map-gulberg.webp', 'story-arch.webp', 'story-acre.webp', 'story-archacre.webp'];
const fileOptions = { dotfiles: 'deny' };
app.get(['/', '/index.html'], (_req, res) => res.sendFile(join(root, 'index.html'), fileOptions));

// Keep the sitemap synchronized with every published project detail page.
app.get('/sitemap.xml', async (_req, res, next) => {
  try {
    const projects = await store.listProjects();
    const urls = [
      'https://archacre.com/',
      ...projects.map(project => `https://archacre.com/projects/${encodeURIComponent(project.id)}`),
    ];
    const xmlEscape = value => String(value).replace(/[&<>"']/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
    })[character]);
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n`
      + `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`
      + urls.map(url => `  <url><loc>${xmlEscape(url)}</loc></url>`).join('\n')
      + '\n</urlset>\n';
    res.set('Cache-Control', 'no-cache').type('application/xml').send(xml);
  } catch (error) {
    next(error);
  }
});

for (const file of publicFiles) {
  app.get(`/${file}`, (_req, res) => res.sendFile(join(root, file), fileOptions));
}

app.get(['/img/:filename', '/img/s/:filename'], async (req, res, next) => {
  const filename = req.params.filename;
  const stem = filename.endsWith('.webp') && filename.slice(0, -5);
  if (!stem || !uploadStem.test(stem)) return next();
  const media = await store.getMedia(stem);
  if (!media?.published && (!media || !await isAdmin(req))) {
    return res.set('Cache-Control', 'no-store').sendStatus(404);
  }
  const cache = media.published ? 'public, no-cache' : 'private, no-store';
  res.set('Cache-Control', cache).type('image/webp').send(req.path.startsWith('/img/s/') ? media.thumbnail : media.full);
});
app.use('/img', express.static(join(root, 'img'), { ...fileOptions, index: false, redirect: false }));
app.use('/logos', express.static(join(root, 'logos'), { ...fileOptions, index: false, redirect: false }));

app.get('/admin', (req, res, next) => {
  if (req.path.endsWith('/')) return next();
  res.redirect(308, '/admin/');
});
app.use('/admin/', (_req, res, next) => {
  res.set({
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; style-src 'self'; img-src 'self' blob: data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  });
  next();
});
for (const file of ['index.html', 'admin.css', 'admin.js']) {
  const route = file === 'index.html' ? ['/admin/', '/admin/index.html'] : `/admin/${file}`;
  app.get(route, (_req, res) => res.sendFile(join(root, 'admin', file), fileOptions));
}

app.use('/api', (_req, res) => res.status(404).json({ error: 'Endpoint not found.' }));
app.use((_req, res) => res.sendStatus(404));
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  let status = error instanceof HttpError ? error.status : Number(error.status || 500);
  if (!Number.isInteger(status) || status < 400 || status > 599) status = 500;
  let message = 'Something went wrong. Please try again.';
  if (error instanceof HttpError) message = error.message;
  else if (status === 413) message = 'The request or attachment is too large.';
  else if (status === 400) message = 'The request was not valid.';
  else if (status === 415) message = 'The request encoding is not supported.';
  else if (status === 404) message = 'Not found.';
  if (status >= 500 && !(error instanceof HttpError)) console.error(error);
  res.set('Cache-Control', 'no-store');
  if (req.originalUrl.startsWith('/api/')) return res.status(status).json({ error: message });
  res.status(status).type('text/plain').send(message);
});

if (!isVercel) {
  let stopMail = async () => {};
  const server = app.listen(port, host, () => {
    stopMail = startMailWorker(store, mail);
    console.log(`ARCH ACRE at http://${host}:${port}/`);
    console.log(`Admin panel at http://${host}:${port}/admin/`);
  });
  server.on('error', async error => {
    console.error(`Could not start ARCH ACRE: ${error.message}`);
    await store.close();
    process.exitCode = 1;
  });
  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    await Promise.all([new Promise(resolve => server.close(resolve)), stopMail()]);
    await store.close();
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, shutdown);
}

export default app;
