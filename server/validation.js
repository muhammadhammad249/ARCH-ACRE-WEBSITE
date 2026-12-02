import sharp from 'sharp';

export const projectSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
export const enquiryStatuses = new Set(['new', 'in_review', 'responded', 'archived']);
const projectTypes = new Set(['House', 'Interior', 'Commercial building', 'Office', 'Urban or landscape', 'Renders only']);
const maxSketchBytes = 2 * 1024 * 1024;
const maxMediaBytes = 8 * 1024 * 1024;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'Please send a JSON object.');
  }
  return value;
}

function text(value, label, limit, required = false) {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || value.length > limit || value.includes('\0')) {
    throw new HttpError(400, `${label} must be text of at most ${limit} characters.`);
  }
  const result = value.trim();
  if (required && !result) throw new HttpError(400, `${label} is required.`);
  return result;
}

function stringList(value, label, count, limit) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > count) {
    throw new HttpError(400, `${label} can contain at most ${count} entries.`);
  }
  return value.map(item => text(item, label, limit));
}

function imageBytes(value, limit, label) {
  if (typeof value !== 'string' || !value.length) {
    throw new HttpError(400, `${label} is missing.`);
  }
  if (value.length > Math.ceil(limit / 3) * 4) {
    throw new HttpError(413, `${label} is limited to ${limit / 1024 / 1024} MiB.`);
  }
  if (value.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new HttpError(400, `${label} has invalid image data.`);
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > limit) {
    throw new HttpError(413, `${label} is limited to ${limit / 1024 / 1024} MiB.`);
  }
  return bytes;
}

function completeStaticPng(bytes) {
  if (!bytes.subarray(0, pngSignature.length).equals(pngSignature)) return false;
  let offset = pngSignature.length;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const end = offset + length + 12;
    if (end > bytes.length || type === 'acTL' || type === 'fcTL' || type === 'fdAT') return false;
    if (type === 'IEND') return length === 0 && end === bytes.length;
    offset = end;
  }
  return false;
}

export async function validateEnquiry(body) {
  const input = object(body);
  const requestId = text(input.requestId, 'Request ID', 36, true).toLowerCase();
  if (!uuid.test(requestId)) throw new HttpError(400, 'The request ID is invalid. Reload the form and try again.');
  const name = text(input.name, 'Name', 120, true);
  const contact = text(input.contact, 'Phone or email', 160, true);
  const digits = contact.replace(/\D/g, '').length;
  const phone = /^\+?[\d\s().-]+$/.test(contact) && digits >= 7 && digits <= 17;
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact);
  if (!phone && !email) throw new HttpError(400, 'Enter a valid phone number or email.');
  const projectType = text(input.projectType, 'Project type', 60, true);
  if (!projectTypes.has(projectType)) throw new HttpError(400, 'Choose a project type.');
  const enquiry = {
    requestId, name, contact, projectType,
    plotSize: text(input.plotSize, 'Plot size', 80),
    city: text(input.city, 'City or area', 140),
    message: text(input.message, 'Project brief', 6000),
    sketchSizes: text(input.sketchSizes, 'Sketch sizes', 8000),
  };
  let sketch = null;
  if (input.sketchBase64 != null && input.sketchBase64 !== '') {
    sketch = imageBytes(input.sketchBase64, maxSketchBytes, 'Sketch');
    if (!completeStaticPng(sketch)) throw new HttpError(400, 'The sketch must be a complete, static PNG image.');
    const image = sharp(sketch, { limitInputPixels: 30_000_000, failOn: 'warning' });
    try {
      const { width, height } = await image.metadata();
      if (!width || !height || width * height > 30_000_000) {
        throw new HttpError(400, 'The sketch must be a PNG image under 30 megapixels.');
      }
      await image.resize(1, 1, { fit: 'fill' }).raw().toBuffer();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, 'The sketch image could not be read.');
    }
  }
  return { enquiry, sketch };
}

export function validateProject(body, categories, getImage) {
  const input = object(body);
  const id = text(input.id, 'Project slug', 120, true);
  if (!projectSlug.test(id)) throw new HttpError(400, 'Use lowercase letters, numbers and hyphens for the project slug.');
  const t = text(input.t, 'Project title', 160, true);
  const cat = text(input.cat, 'Category', 80, true);
  if (!categories.has(cat)) throw new HttpError(400, 'Choose a portfolio category.');
  if (!Array.isArray(input.img) || !input.img.length || input.img.length > 32) {
    throw new HttpError(400, 'A project needs between 1 and 32 images.');
  }
  const img = input.img.map(image => {
    const stem = Array.isArray(image) && image[0];
    const known = typeof stem === 'string' && getImage(stem);
    if (!known) throw new HttpError(400, 'A project image is missing. Upload or select an existing image.');
    return [stem, known[0], known[1]];
  });
  const project = {
    id, t, cat, img,
    loc: text(input.loc, 'Location', 160),
    desc: text(input.desc, 'Description', 2500),
    uu: input.uu === true,
    co: text(input.co, 'Client', 160),
    yr: text(input.yr, 'Year', 32),
    area: text(input.area, 'Area', 80),
    scope: text(input.scope, 'Scope', 200),
    st: text(input.st, 'Project status', 80),
    tags: stringList(input.tags, 'Tags', 40, 120),
    alt: stringList(input.alt, 'Image descriptions', img.length, 300),
    kw: stringList(input.kw, 'Search keywords', 64, 160),
  };
  if (typeof input.published !== 'boolean') throw new HttpError(400, 'Choose whether the project is published.');
  return { project, published: input.published };
}

export async function prepareMedia(body) {
  const bytes = imageBytes(object(body).data, maxMediaBytes, 'Project image');
  try {
    const image = sharp(bytes, { limitInputPixels: 40_000_000 });
    const metadata = await image.metadata();
    if (!['jpeg', 'png', 'webp'].includes(metadata.format) || (metadata.pages ?? 1) !== 1) {
      throw new Error('Unsupported image');
    }
    const [full, thumbnail] = await Promise.all([
      image.clone().rotate().resize({ width: 1400, height: 1400, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 86 }).toBuffer({ resolveWithObject: true }),
      image.clone().rotate().resize({ width: 800, height: 800, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 }).toBuffer(),
    ]);
    return { width: full.info.width, height: full.info.height, full: full.data, thumbnail };
  } catch {
    throw new HttpError(400, 'Choose a readable JPEG, PNG or WebP image under 40 megapixels.');
  }
}
