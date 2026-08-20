'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const bcrypt = require('bcryptjs');
const multer = require('multer');
const createDOMPurify = require('dompurify');
const { JSDOM } = require('jsdom');

const app = express();
const prisma = new PrismaClient();
const window = new JSDOM('').window;
const DOMPurify = createDOMPurify(window);

const NODE_ENV = process.env.NODE_ENV || 'development';
const IS_PRODUCTION = NODE_ENV === 'production';
const PORT = Number.parseInt(process.env.PORT || '3000', 10);
const DATABASE_URL = requireEnv('DATABASE_URL');
const SESSION_SECRET = requireEnv('SESSION_SECRET');
const UPLOAD_DIR = path.join(__dirname, 'public', 'uploads');
const ARTICLE_CATEGORIES = new Set(['NEWS', 'REPORT', 'STATEMENT', 'ANALYSIS']);
const USER_ROLES = new Set(['ADMIN', 'EDITOR']);
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const COMPROMISED_SESSION_SECRET_SHA256 = '5c50abed143af5000124f7538dafd018377a2bd29bb2d4f4d3a05ed023f924c0';
const COMPROMISED_DB_PASSWORD_SHA256 = 'fb6636d518e7ef4bee97731654e0d4002d514be68d8b4518709627542b023a3b';
const DONATION_URL = optionalHttpUrl(process.env.DONATION_URL);
const SECURE_SUBMISSION_URL = optionalHttpUrl(process.env.SECURE_SUBMISSION_URL);

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535.');
}
if (SESSION_SECRET.length < 32) {
  throw new Error('SESSION_SECRET must be at least 32 characters long.');
}
if (IS_PRODUCTION && sha256(SESSION_SECRET) === COMPROMISED_SESSION_SECRET_SHA256) {
  throw new Error('Refusing to start with the compromised historical session secret.');
}
if (IS_PRODUCTION && databasePasswordHash(DATABASE_URL) === COMPROMISED_DB_PASSWORD_SHA256) {
  throw new Error('Refusing to start with the compromised historical database password. Rotate it first.');
}

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

app.disable('x-powered-by');
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);

app.use(securityHeaders);
app.use(express.static(path.join(__dirname, 'public'), {
  dotfiles: 'deny',
  fallthrough: true,
  maxAge: IS_PRODUCTION ? '1h' : 0,
}));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(express.json({ limit: '1mb' }));

const sessionStore = new pgSession({
  conObject: { connectionString: DATABASE_URL },
  tableName: 'session',
  createTableIfMissing: true,
});

app.use(session({
  name: 'focode.sid',
  store: sessionStore,
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    secure: IS_PRODUCTION,
    sameSite: 'lax',
    maxAge: 12 * 60 * 60 * 1000,
  },
}));

app.use((req, res, next) => {
  if (!req.session.csrfToken) req.session.csrfToken = createCsrfToken();
  res.locals.csrfToken = req.session.csrfToken;
  res.locals.user = null;
  res.locals.fallbackImage = 'https://focode.org/ethan/img/museremu.jpeg';
  next();
});

const IMAGE_TYPES = {
  'image/jpeg': { ext: '.jpg', signature: isJpeg },
  'image/png': { ext: '.png', signature: isPng },
  'image/webp': { ext: '.webp', signature: isWebp },
  'image/gif': { ext: '.gif', signature: isGif },
};

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const type = IMAGE_TYPES[file.mimetype];
    cb(null, `${crypto.randomUUID()}${type ? type.ext : ''}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!IMAGE_TYPES[file.mimetype]) {
      return cb(httpError(400, 'Only JPEG, PNG, WebP, or GIF images are allowed.'));
    }
    cb(null, true);
  },
});

const loginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many login attempts. Please try again later.',
});

const contactLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 8,
  message: 'Too many messages from this address. Please try again later.',
});

// Health check
app.get('/healthz', async (_req, res, next) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.status(200).json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// Public routes
app.get('/', (_req, res) => res.redirect('/page/1'));

app.get('/page/:num', async (req, res) => {
  const requestedPage = positiveInteger(req.params.num) || 1;
  const itemsPerPage = 9;

  const recentReports = await prisma.article.findMany({
    where: { published: true, category: 'REPORT' },
    orderBy: { createdAt: 'desc' },
    take: 4,
  });

  const newsQuery = { published: true, category: { not: 'REPORT' } };
  const totalNews = await prisma.article.count({ where: newsQuery });
  const totalPages = Math.max(1, Math.ceil(totalNews / itemsPerPage));
  const page = Math.min(requestedPage, totalPages);

  const newsItems = await prisma.article.findMany({
    where: newsQuery,
    orderBy: { createdAt: 'desc' },
    skip: (page - 1) * itemsPerPage,
    take: itemsPerPage,
    include: { author: { select: { name: true } } },
  });

  const featMain = page === 1 && newsItems.length ? newsItems[0] : null;
  const featSide = page === 1 ? newsItems.slice(1, 5) : [];
  const gridItems = page === 1 ? newsItems.slice(5) : newsItems;

  res.render('index', {
    page,
    totalPages,
    reports: recentReports,
    featMain,
    featSide,
    gridItems,
    isHome: true,
  });
});

app.get('/article/:slug', async (req, res) => {
  const article = await prisma.article.findUnique({
    where: { slug: req.params.slug },
    include: { author: { select: { id: true, name: true } } },
  });

  const sessionUser = await getSessionUser(req);
  const mayPreviewDraft = article && sessionUser && (
    sessionUser.role === 'ADMIN' || article.authorId === sessionUser.id
  );

  if (!article || (!article.published && !mayPreviewDraft)) {
    return renderNotFound(res);
  }

  article.html = sanitizeArticleHtml(article.html);
  res.render('article', { article, isHome: false });
});

app.get('/category/reports', async (_req, res) => {
  const reports = await prisma.article.findMany({
    where: { published: true, category: 'REPORT' },
    orderBy: { createdAt: 'desc' },
  });

  res.render('index', {
    page: 1,
    totalPages: 1,
    reports: [],
    featMain: null,
    featSide: [],
    gridItems: reports,
    isHome: false,
    sectionTitle: 'Tous les Rapports',
  });
});

app.get('/category/:cat', async (req, res) => {
  const category = String(req.params.cat || '').trim().toUpperCase();
  if (!ARTICLE_CATEGORIES.has(category)) return renderNotFound(res);

  const articles = await prisma.article.findMany({
    where: { published: true, category },
    orderBy: { createdAt: 'desc' },
  });

  res.render('index', {
    page: 1,
    totalPages: 1,
    reports: [],
    featMain: null,
    featSide: [],
    gridItems: articles,
    isHome: false,
    sectionTitle: `Catégorie : ${category}`,
  });
});

app.get('/about', (_req, res) => res.render('about'));
app.get('/contact', (_req, res) => res.render('contact'));
app.get('/contact/sent', (_req, res) => res.render('contact-sent'));
app.get(['/secure', '/secure-submission'], (_req, res) => {
  if (SECURE_SUBMISSION_URL) return res.redirect(302, SECURE_SUBMISSION_URL);
  return res.status(501).send('The secure submission portal is not configured. Do not submit sensitive information through the general contact form.');
});
app.get('/donate', (_req, res) => res.render('don', { donationUrl: DONATION_URL }));
app.get('/impact', (_req, res) => res.render('impact'));
app.get('/reports', (_req, res) => res.redirect('/category/reports'));

app.post('/contact', contactLimiter, async (req, res) => {
  const name = cleanString(req.body.name, 120, true, 'Name');
  const email = normalizeEmail(req.body.email);
  const message = cleanString(req.body.message, 5000, true, 'Message');

  if (!email) throw httpError(400, 'A valid email address is required.');

  await prisma.contactMessage.create({ data: { name, email, message } });
  res.redirect(303, '/contact/sent');
});

// Authentication
app.get('/admin/login', async (req, res) => {
  const user = await getSessionUser(req);
  if (user) return res.redirect('/admin/dashboard');
  res.render('admin/login');
});

app.post('/admin/login', loginLimiter, verifyCsrf, async (req, res) => {
  const email = normalizeEmail(req.body.email);
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const user = email ? await prisma.user.findUnique({ where: { email } }) : null;
  const valid = user && password && await bcrypt.compare(password, user.password);

  if (!valid) {
    return res.status(401).render('admin/login', { error: 'Invalid credentials' });
  }

  await regenerateSession(req);
  req.session.userId = user.id;
  req.session.csrfToken = createCsrfToken();
  await saveSession(req);
  res.redirect('/admin/dashboard');
});

app.post('/admin/logout', requireAuth, verifyCsrf, async (req, res, next) => {
  req.session.destroy((error) => {
    if (error) return next(error);
    res.clearCookie('focode.sid');
    res.redirect('/admin/login');
  });
});

// Admin dashboard
app.get('/admin/dashboard', requireAuth, async (req, res) => {
  const articles = await prisma.article.findMany({
    where: req.user.role === 'ADMIN' ? {} : { authorId: req.user.id },
    orderBy: { updatedAt: 'desc' },
    include: {
      author: { select: { name: true } },
      editor: { select: { name: true } },
    },
  });

  res.render('admin/dashboard', { articles });
});

app.get('/admin/new', requireAuth, (_req, res) => {
  res.render('admin/editor', { article: null });
});

app.post('/admin/save', requireAuth, upload.single('image'), verifyCsrf, async (req, res) => {
  let keepUploadedFile = false;
  try {
    validateUploadedImage(req.file);
    const input = validateArticleInput(req.body);
    const image = resolveImageReference(req.file, req.body.imageUrl, null);
    const slugBase = slugify(req.body.slug || input.title) || `article-${Date.now()}`;
    const slug = await uniqueSlug(slugBase);
    const cleanHtml = sanitizeArticleHtml(input.html);

    await prisma.article.create({
      data: {
        title: input.title,
        html: cleanHtml,
        summary: input.summary,
        category: input.category,
        slug,
        image,
        date: input.date || new Date().toLocaleDateString('fr-FR'),
        published: input.published,
        publishedAt: input.published ? new Date() : null,
        authorId: req.user.id,
        lastEditedById: req.user.id,
      },
    });

    keepUploadedFile = true;
    res.redirect('/admin/dashboard');
  } finally {
    if (!keepUploadedFile) await removeUploadedFile(req.file);
  }
});

app.get('/admin/edit/:id', requireAuth, loadEditableArticle, (req, res) => {
  res.render('admin/editor', { article: req.article });
});

app.post('/admin/update/:id', requireAuth, loadEditableArticle, upload.single('image'), verifyCsrf, async (req, res) => {
  let keepUploadedFile = false;
  try {
    validateUploadedImage(req.file);
    const input = validateArticleInput(req.body);
    const image = resolveImageReference(req.file, req.body.imageUrl, req.article.image);
    const cleanHtml = sanitizeArticleHtml(input.html);
    const oldImage = req.article.image;

    await prisma.article.update({
      where: { id: req.article.id },
      data: {
        title: input.title,
        html: cleanHtml,
        summary: input.summary,
        category: input.category,
        image,
        date: input.date,
        published: input.published,
        publishedAt: input.published ? (req.article.publishedAt || new Date()) : null,
        lastEditedById: req.user.id,
      },
    });

    keepUploadedFile = true;
    if (oldImage && oldImage !== image) await removeLocalImageReference(oldImage);
    res.redirect('/admin/dashboard');
  } finally {
    if (!keepUploadedFile) await removeUploadedFile(req.file);
  }
});

app.post('/admin/delete/:id', requireAuth, requireAdmin, verifyCsrf, async (req, res) => {
  const id = requirePositiveInteger(req.params.id, 'Article id');
  const article = await prisma.article.findUnique({ where: { id } });
  if (!article) throw httpError(404, 'Article not found.');

  await prisma.article.delete({ where: { id } });
  await removeLocalImageReference(article.image);
  res.redirect('/admin/dashboard');
});

// User management
app.get('/admin/users', requireAuth, requireAdmin, async (_req, res) => {
  const users = await prisma.user.findMany({
    orderBy: { createdAt: 'asc' },
    select: { id: true, name: true, email: true, role: true, createdAt: true },
  });
  res.render('admin/users', { users });
});

app.post('/admin/users/create', requireAuth, requireAdmin, verifyCsrf, async (req, res) => {
  const name = cleanString(req.body.name, 120, true, 'Name');
  const email = normalizeEmail(req.body.email);
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const role = String(req.body.role || '').toUpperCase();

  if (!email) throw httpError(400, 'A valid email address is required.');
  if (password.length < 12 || password.length > 200) {
    throw httpError(400, 'Password must contain between 12 and 200 characters.');
  }
  if (!USER_ROLES.has(role)) throw httpError(400, 'Invalid user role.');

  const exists = await prisma.user.findUnique({ where: { email } });
  if (exists) throw httpError(409, 'A user with this email already exists.');

  const hashedPassword = await bcrypt.hash(password, 12);
  await prisma.user.create({ data: { name, email, password: hashedPassword, role } });
  res.redirect('/admin/users');
});

// Contact message management
app.get('/admin/messages', requireAuth, requireAdmin, async (_req, res) => {
  const messages = await prisma.contactMessage.findMany({ orderBy: { createdAt: 'desc' } });
  res.render('admin/messages', { messages });
});

app.post('/admin/messages/:id/read', requireAuth, requireAdmin, verifyCsrf, async (req, res) => {
  const id = requirePositiveInteger(req.params.id, 'Message id');
  await prisma.contactMessage.update({ where: { id }, data: { readAt: new Date() } });
  res.redirect('/admin/messages');
});

app.post('/admin/messages/:id/delete', requireAuth, requireAdmin, verifyCsrf, async (req, res) => {
  const id = requirePositiveInteger(req.params.id, 'Message id');
  await prisma.contactMessage.delete({ where: { id } });
  res.redirect('/admin/messages');
});

app.use((_req, res) => renderNotFound(res));

app.use((error, _req, res, _next) => {
  if (error instanceof multer.MulterError) {
    const message = error.code === 'LIMIT_FILE_SIZE'
      ? 'Image is too large. Maximum size is 5 MB.'
      : 'Invalid upload.';
    return res.status(400).send(message);
  }

  const status = Number.isInteger(error.status) ? error.status : 500;
  if (status >= 500) console.error(error);
  res.status(status).send(status >= 500 ? 'Server Error' : error.message);
});

let server = null;

async function start() {
  await prisma.$connect();
  server = app.listen(PORT, () => {
    console.log(`FOCODE server listening on port ${PORT} (${NODE_ENV})`);
  });
}

start().catch(async (error) => {
  console.error('FOCODE startup failed:', error);
  await prisma.$disconnect();
  process.exit(1);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (!server) {
      prisma.$disconnect().finally(() => process.exit(0));
      return;
    }
    server.close(async () => {
      await prisma.$disconnect();
      process.exit(0);
    });
  });
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function databasePasswordHash(databaseUrl) {
  try {
    const url = new URL(databaseUrl);
    return sha256(decodeURIComponent(url.password));
  } catch {
    return null;
  }
}

function optionalHttpUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(String(value).trim());
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('unsupported protocol');
    return url.toString();
  } catch {
    throw new Error('Configured external URL must use http or https.');
  }
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "base-uri 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://cdn.quilljs.com",
      "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://cdn.quilljs.com https://cdnjs.cloudflare.com",
      "font-src 'self' data: https://cdnjs.cloudflare.com",
      "img-src 'self' data: https:",
      "frame-src https:",
      "connect-src 'self'",
    ].join('; '),
  );
  if (IS_PRODUCTION) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

function createCsrfToken() {
  return crypto.randomBytes(32).toString('hex');
}

function verifyCsrf(req, _res, next) {
  const sent = typeof req.body._csrf === 'string' ? req.body._csrf : '';
  const expected = typeof req.session.csrfToken === 'string' ? req.session.csrfToken : '';
  const sentBuffer = Buffer.from(sent);
  const expectedBuffer = Buffer.from(expected);

  if (!sent || !expected || sentBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(sentBuffer, expectedBuffer)) {
    if (req.file?.path) { try { fs.unlinkSync(req.file.path); } catch (_) {} }
    return next(httpError(403, 'Invalid or expired form token. Please reload the page and try again.'));
  }
  next();
}

async function getSessionUser(req) {
  if (!req.session || !req.session.userId) return null;
  const user = await prisma.user.findUnique({
    where: { id: req.session.userId },
    select: { id: true, email: true, name: true, role: true },
  });
  if (!user) req.session.userId = null;
  return user;
}

async function requireAuth(req, res, next) {
  try {
    const user = await getSessionUser(req);
    if (!user) return res.redirect('/admin/login');
    req.user = user;
    res.locals.user = user;
    next();
  } catch (error) {
    next(error);
  }
}

function requireAdmin(req, _res, next) {
  if (!req.user || req.user.role !== 'ADMIN') return next(httpError(403, 'Unauthorized.'));
  next();
}

async function loadEditableArticle(req, _res, next) {
  try {
    const id = requirePositiveInteger(req.params.id, 'Article id');
    const article = await prisma.article.findUnique({ where: { id } });
    if (!article) return next(httpError(404, 'Article not found.'));
    if (req.user.role !== 'ADMIN' && article.authorId !== req.user.id) {
      return next(httpError(403, 'You may only edit your own articles.'));
    }
    article.html = sanitizeArticleHtml(article.html);
    req.article = article;
    next();
  } catch (error) {
    next(error);
  }
}

function regenerateSession(req) {
  return new Promise((resolve, reject) => req.session.regenerate((error) => error ? reject(error) : resolve()));
}

function saveSession(req) {
  return new Promise((resolve, reject) => req.session.save((error) => error ? reject(error) : resolve()));
}

function createRateLimiter({ windowMs, max, message }) {
  const buckets = new Map();
  let lastCleanup = Date.now();

  return (req, res, next) => {
    const now = Date.now();
    if (now - lastCleanup > windowMs) {
      for (const [key, bucket] of buckets) {
        if (bucket.resetAt <= now) buckets.delete(key);
      }
      lastCleanup = now;
    }

    const key = req.ip || req.socket.remoteAddress || 'unknown';
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }

    bucket.count += 1;
    if (bucket.count > max) {
      res.setHeader('Retry-After', Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)));
      return res.status(429).send(message);
    }
    next();
  };
}

function validateArticleInput(body) {
  const title = cleanString(body.title, 220, true, 'Title');
  const html = cleanString(body.html, 1_000_000, true, 'Content');
  const summary = cleanString(body.summary || '', 600, false, 'Summary');
  const category = String(body.category || '').toUpperCase();
  const date = cleanString(body.date || '', 100, false, 'Date');

  if (!ARTICLE_CATEGORIES.has(category)) throw httpError(400, 'Invalid article category.');

  return {
    title,
    html,
    summary,
    category,
    date,
    published: parseCheckbox(body.published),
  };
}

function sanitizeArticleHtml(html) {
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ['loading', 'target', 'rel'],
  });
}

function cleanString(value, maxLength, required, label) {
  if (typeof value !== 'string') {
    if (required) throw httpError(400, `${label} is required.`);
    return '';
  }
  const normalized = value.trim();
  if (required && !normalized) throw httpError(400, `${label} is required.`);
  if (normalized.length > maxLength) throw httpError(400, `${label} is too long.`);
  return normalized;
}

function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email.length > 254) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function parseCheckbox(value) {
  return value === true || value === 'true' || value === '1' || value === 'on';
}

function positiveInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function requirePositiveInteger(value, label) {
  const number = positiveInteger(value);
  if (!number) throw httpError(400, `${label} must be a positive integer.`);
  return number;
}

function slugify(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 180);
}

async function uniqueSlug(base) {
  let candidate = base;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const exists = await prisma.article.findUnique({ where: { slug: candidate }, select: { id: true } });
    if (!exists) return candidate;
    candidate = `${base}-${suffix}`.slice(0, 190);
  }
  throw httpError(409, 'Could not generate a unique article slug.');
}

function resolveImageReference(file, imageUrl, fallback) {
  if (file) return `/uploads/${file.filename}`;
  if (typeof imageUrl === 'string' && imageUrl.trim()) return normalizeRemoteImageUrl(imageUrl);
  return fallback || null;
}

function normalizeRemoteImageUrl(value) {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw httpError(400, 'Image URL is invalid.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw httpError(400, 'Image URL must use http or https.');
  }
  return url.toString();
}

function validateUploadedImage(file) {
  if (!file) return;
  const type = IMAGE_TYPES[file.mimetype];
  if (!type) throw httpError(400, 'Unsupported image type.');

  const descriptor = fs.openSync(file.path, 'r');
  const header = Buffer.alloc(16);
  try {
    fs.readSync(descriptor, header, 0, header.length, 0);
  } finally {
    fs.closeSync(descriptor);
  }

  if (!type.signature(header)) {
    try { fs.unlinkSync(file.path); } catch (_) {}
    throw httpError(400, 'Uploaded file content does not match its image type.');
  }
}

function isJpeg(buffer) {
  return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
}
function isPng(buffer) {
  return buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
}
function isWebp(buffer) {
  return buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
}
function isGif(buffer) {
  const signature = buffer.subarray(0, 6).toString('ascii');
  return signature === 'GIF87a' || signature === 'GIF89a';
}

async function removeUploadedFile(file) {
  if (!file || !file.path) return;
  try { await fs.promises.unlink(file.path); } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Could not remove upload:', error.message);
  }
}

async function removeLocalImageReference(reference) {
  if (typeof reference !== 'string' || !reference.startsWith('/uploads/')) return;
  const filename = path.basename(reference);
  if (!filename) return;
  try { await fs.promises.unlink(path.join(UPLOAD_DIR, filename)); } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Could not remove old image:', error.message);
  }
}

function renderNotFound(res) {
  return res.status(404).render('index', {
    page: 1,
    totalPages: 1,
    reports: [],
    featMain: null,
    featSide: [],
    gridItems: [],
    isHome: false,
    sectionTitle: 'Page introuvable',
  });
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}
