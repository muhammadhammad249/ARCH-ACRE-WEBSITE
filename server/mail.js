import { isIP } from 'node:net';
import nodemailer from 'nodemailer';
import SMTPConnection from 'nodemailer/lib/smtp-connection/index.js';

const pollMs = 5_000;
const sendDeadlineMs = 50_000;
const leaseMs = 120_000;
const maxAttempts = 6;
const firstRetryMs = 30_000;
const smtpTimeouts = {
  connectionTimeout: 15_000,
  greetingTimeout: 8_000,
  dnsTimeout: 6_000,
  socketTimeout: 18_000,
};

const domainLabel = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i;
const localAtom = /^[a-z\d!#$%&'*+/=?^_`{|}~-]+$/i;

function isHostname(hostname) {
  return hostname.length <= 253 && hostname.split('.').every(label => domainLabel.test(label));
}

function isEmail(address) {
  if (typeof address !== 'string' || address.length > 254) return false;
  const parts = address.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  return local.length <= 64 && local.split('.').every(atom => localAtom.test(atom))
    && domain.includes('.') && isHostname(domain);
}

export function readMailConfig(env = process.env) {
  const { ARCH_ACRE_SMTP_URL: smtpUrl, ARCH_ACRE_MAIL_FROM: from, ARCH_ACRE_MAIL_TO: to } = env;
  if ([smtpUrl, from, to].every(value => value === undefined)) return undefined;
  if (!smtpUrl || !from || !to) {
    throw new Error('Set ARCH_ACRE_SMTP_URL, ARCH_ACRE_MAIL_FROM and ARCH_ACRE_MAIL_TO together.');
  }
  if (!isEmail(from) || !isEmail(to)) {
    throw new Error('ARCH_ACRE_MAIL_FROM and ARCH_ACRE_MAIL_TO must each be a single email address.');
  }

  const invalidUrl = () => new Error('ARCH_ACRE_SMTP_URL must be an smtp:// or smtps:// URL with a host and no path, query or fragment.');
  let url;
  let auth;
  try {
    url = new URL(smtpUrl);
    if (url.username || url.password) {
      auth = { user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) };
    }
  } catch {
    throw invalidUrl();
  }

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!/^smtps?:\/\//i.test(smtpUrl) || !['smtp:', 'smtps:'].includes(url.protocol)
      || /[?#\s]/.test(smtpUrl) || !['', '/'].includes(url.pathname)
      || (!isIP(host) && !isHostname(host.replace(/\.$/, '')))
      || (url.port && Number(url.port) === 0)) {
    throw invalidUrl();
  }
  if (auth && (!auth.user || auth.user.length > 1024 || auth.pass.length > 4096
      || /[\u0000-\u001f\u007f]/.test(auth.user + auth.pass))) {
    throw new Error('ARCH_ACRE_SMTP_URL contains invalid SMTP credentials.');
  }

  const secure = url.protocol === 'smtps:';
  const localRelay = env.NODE_ENV !== 'production' && ['127.0.0.1', 'localhost'].includes(host);
  return {
    from,
    to,
    auth,
    connection: {
      host,
      port: url.port ? Number(url.port) : secure ? 465 : 587,
      secure,
      requireTLS: !secure && !localRelay,
      ...smtpTimeouts,
    },
  };
}

function sendSmtp({ connection: options, auth }, envelope, message) {
  return new Promise((resolve, reject) => {
    const connection = new SMTPConnection(options);
    let settled = false;
    const finish = (error, receipt) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      connection.close();
      if (error || !receipt?.accepted?.length) reject(error || new Error('SMTP did not accept the message.'));
      else resolve();
    };
    // SMTP idle timeouts alone do not limit the total duration of a delivery.
    const deadline = setTimeout(() => finish(new Error('SMTP delivery reached its time limit.')), sendDeadlineMs);
    connection.on('error', finish);
    connection.once('end', () => finish(new Error('SMTP connection ended before delivery.')));
    const deliver = () => connection.send(envelope, message, finish);
    connection.connect(() => {
      if (!auth) return deliver();
      connection.login(auth, error => {
        if (error) finish(error);
        else deliver();
      });
    });
  });
}

const composer = nodemailer.createTransport({
  streamTransport: true,
  buffer: true,
  newline: 'windows',
  disableFileAccess: true,
  disableUrlAccess: true,
});

async function composeAndSend(config, enquiry) {
  const { from, to } = config;
  const { id, name, contact, projectType, plotSize, city, message, sketchSizes, receivedAt, sketch } = enquiry;
  const { message: content } = await composer.sendMail({
    from,
    to,
    replyTo: isEmail(contact) ? contact : undefined,
    messageId: `<arch-acre-enquiry-${id}@${from.split('@')[1]}>`,
    subject: 'New ARCH ACRE project enquiry',
    text: [
      `Enquiry: ${id}`,
      `Received: ${receivedAt}`,
      `Name: ${name}`,
      `Contact: ${contact}`,
      `Project type: ${projectType}`,
      plotSize && `Plot size: ${plotSize}`,
      city && `City or area: ${city}`,
      sketchSizes && `Sketch measurements: ${sketchSizes}`,
      message && `\nProject brief:\n${message}`,
    ].filter(Boolean).join('\n'),
    attachments: sketch ? [{ filename: 'plot-sketch.png', content: sketch, contentType: 'image/png' }] : [],
  });
  await sendSmtp(config, { from, to: [to], size: content.length }, content);
}

export async function sendEnquiryImmediately(store, config, enquiryId) {
  if (!config) return 'none';
  const enquiry = await store.getEnquiryForNotification(enquiryId);
  if (!enquiry) return 'failed';
  let status = 'failed';
  try {
    await composeAndSend(config, enquiry);
    status = 'sent';
  } catch (error) {
    console.error(`Enquiry ${enquiryId} email delivery failed:`, error?.message || error);
  }
  await store.setNotificationResult(enquiryId, status);
  return status;
}

export function startMailWorker(store, config) {
  if (!config) return async () => {};
  let active;

  async function deliverNotification() {
    const enquiry = await store.claimNotification(Date.now(), leaseMs);
    if (!enquiry) return;

    let outcome = { status: 'failed' };
    if (enquiry.attempts <= maxAttempts) {
      try {
        await composeAndSend(config, enquiry);
        outcome = { status: 'sent' };
      } catch (error) {
        console.error(`Enquiry ${enquiry.id} email delivery failed:`, error?.message || error);
        if (enquiry.attempts < maxAttempts) {
          outcome = { status: 'pending', nextAt: Date.now() + firstRetryMs * 2 ** (enquiry.attempts - 1) };
        }
      }
    }
    await store.finishNotification(enquiry.id, enquiry.lease, outcome);
  }

  function poll() {
    if (active) return;
    active = deliverNotification().catch(() => {
      console.error('Could not update the enquiry notification queue.');
    }).finally(() => { active = undefined; });
  }

  const timer = setInterval(poll, pollMs).unref();
  poll();
  return async () => {
    clearInterval(timer);
    await active;
  };
}
