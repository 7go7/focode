'use strict';

const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const crypto = require('crypto');

const prisma = new PrismaClient();
const FALLBACK_IMAGE = 'https://focode.org/ethan/img/libert_bdi.jpg';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function normalizeHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function normalizeSlug(slug) {
  if (!slug) return null;
  let value = String(slug).trim();
  value = value.replace(/^\/+/, '').replace(/\/+$/, '');
  try {
    if (/^https?:\/\//i.test(value)) {
      const url = new URL(value);
      value = url.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
    }
  } catch (_) {}
  return value || null;
}

function inferDateFromSlug(slug) {
  const match = String(slug || '').match(/(\d{2})(\d{2})(\d{2})(\d*)$/);
  if (!match) return null;
  const dd = Number(match[1]);
  const mm = Number(match[2]);
  const yy = Number(match[3]);
  const year = 2000 + yy;
  const date = new Date(Date.UTC(year, mm - 1, dd));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== mm - 1 || date.getUTCDate() !== dd) return null;
  const months = ['janvier','février','mars','avril','mai','juin','juillet','août','septembre','octobre','novembre','décembre'];
  return `${String(dd).padStart(2, '0')} ${months[mm - 1]} ${year}`;
}

function extractDateFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return null;
  for (const block of blocks) {
    if (block?.type !== 'paragraph' || !block.text) continue;
    const match = String(block.text).match(/(\d{1,2}\s+[A-Za-zÀ-ÿ]+\s+\d{4})/);
    if (match) return match[1];
  }
  return null;
}

function pickCoverImage(record, blocks) {
  if (Array.isArray(blocks)) {
    const image = blocks.find((block) => block?.type === 'image' && typeof block.src === 'string' && block.src.trim());
    const safe = normalizeHttpUrl(image?.src);
    if (safe) return safe;
  }

  if (Array.isArray(record?.images) && record.images.length) {
    const first = record.images[0];
    for (const candidate of [typeof first === 'string' ? first : null, first?.src, first?.url]) {
      const safe = normalizeHttpUrl(candidate);
      if (safe) return safe;
    }
  }

  for (const key of ['image', 'cover', 'thumbnail']) {
    const safe = normalizeHttpUrl(record?.[key]);
    if (safe) return safe;
  }
  return null;
}

function summaryFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return null;
  for (const block of blocks) {
    if (block?.type !== 'paragraph' || !block.text) continue;
    const text = String(block.text).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (text.startsWith('#FocodeMagazine')) continue;
    if (/La Rédaction/i.test(text) && text.length < 160) continue;
    return text.length > 220 ? `${text.slice(0, 217)}…` : text;
  }
  return null;
}

function blocksToHtml(blocks) {
  if (!Array.isArray(blocks) || !blocks.length) return '';
  const output = [];
  for (const block of blocks) {
    if (!block?.type) continue;
    if (block.type === 'heading' && block.text) {
      const level = Number(block.level || 2);
      const tag = level >= 1 && level <= 3 ? `h${level === 1 ? 2 : level}` : 'h2';
      output.push(`<${tag}>${escapeHtml(block.text)}</${tag}>`);
      continue;
    }
    if (block.type === 'paragraph' && block.text) {
      output.push(`<p>${escapeHtml(block.text)}</p>`);
      continue;
    }
    if (block.type === 'image' && block.src) {
      const src = normalizeHttpUrl(String(block.src));
      if (!src) continue;
      const alt = escapeHtml(block.alt || '');
      output.push(`<figure><img src="${escapeHtml(src)}" alt="${alt}" loading="lazy" decoding="async"></figure>`);
    }
  }
  return output.join('\n');
}

async function* readJsonObjects(filePath) {
  const rl = readline.createInterface({ input: fs.createReadStream(filePath, { encoding: 'utf8' }), crlfDelay: Infinity });
  let buffer = '';
  for await (const line of rl) {
    if (!buffer && !line.trim()) continue;
    buffer += `${line}\n`;
    const trimmed = buffer.trim();
    if (!trimmed) { buffer = ''; continue; }
    try { yield JSON.parse(trimmed); buffer = ''; } catch { if (buffer.length > 8_000_000) buffer = ''; }
  }
  const last = buffer.trim();
  if (last) { try { yield JSON.parse(last); } catch (_) {} }
}

function requireAdminPassword() {
  const password = process.env.ADMIN_PASSWORD;
  if (!password || password.length < 16 || password.length > 200) {
    throw new Error('ADMIN_PASSWORD must be set and contain between 16 and 200 characters.');
  }
  const digest = crypto.createHash('sha256').update(password).digest('hex');
  if (digest === '74ed62fa5fe0d983658bb453c0d7c246172a95c6bf2d950adba702fdac27c076') {
    throw new Error('The historical default admin password is compromised and cannot be reused.');
  }
  return password;
}

async function main() {
  console.log('Seeding FOCODE data...');
  const adminEmail = String(process.env.ADMIN_EMAIL || 'admin@focode.org').trim().toLowerCase();
  const adminName = String(process.env.ADMIN_NAME || 'System Admin').trim() || 'System Admin';
  const adminPassword = requireAdminPassword();
  const hashedPassword = await bcrypt.hash(adminPassword, 12);
  const admin = await prisma.user.upsert({
    where: { email: adminEmail },
    update: { role: 'ADMIN', name: adminName, password: hashedPassword },
    create: { email: adminEmail, password: hashedPassword, name: adminName, role: 'ADMIN' },
  });
  const candidatePaths = [process.env.SEED_FILE, path.join(process.cwd(), 'focode_export.jsonl'), path.join(__dirname, 'focode_export.jsonl'), path.join(__dirname, '..', 'focode_export.jsonl')].filter(Boolean);
  const seedFile = candidatePaths.find((candidate) => fs.existsSync(candidate));
  if (!seedFile) {
    console.log('Admin account rotated/created. No focode_export.jsonl found; article import skipped.');
    return;
  }
  console.log(`Importing articles from: ${seedFile}`);
  const skipSlugs = new Set(['focodemag', 'home']);
  let created = 0, updated = 0, skipped = 0, processed = 0;
  for await (const record of readJsonObjects(seedFile)) {
    processed += 1;
    const slug = normalizeSlug(record.slug || record.final_url || record.source_url);
    const title = typeof record.title === 'string' ? record.title.trim() : null;
    if (!slug || !title || skipSlugs.has(slug) || title === 'FocodeMagazine') { skipped += 1; continue; }
    const blocks = record.blocks;
    const html = blocksToHtml(blocks);
    if (!html || html.length < 80) { skipped += 1; continue; }
    const image = pickCoverImage(record, blocks) || FALLBACK_IMAGE;
    const summary = summaryFromBlocks(blocks);
    const date = (typeof record.date === 'string' && record.date.trim()) ? record.date.trim().slice(0, 100) : extractDateFromBlocks(blocks) || inferDateFromSlug(slug) || 'Archive';
    try {
      const existing = await prisma.article.findUnique({ where: { slug } });
      if (existing) {
        await prisma.article.update({ where: { slug }, data: { title, html, image, summary: summary || existing.summary || null, published: true, publishedAt: existing.publishedAt || new Date(), date, lastEditedById: admin.id } });
        updated += 1;
      } else {
        await prisma.article.create({ data: { slug, title, html, image, summary: summary || null, category: 'NEWS', published: true, publishedAt: new Date(), date, authorId: admin.id, lastEditedById: admin.id } });
        created += 1;
      }
    } catch (error) {
      console.warn(`Failed for slug="${slug}": ${error?.message || error}`);
      skipped += 1;
    }
  }
  console.log(`Done. processed=${processed}, created=${created}, updated=${updated}, skipped=${skipped}`);
}

main().catch((error) => { console.error('Seed failed:', error); process.exitCode = 1; }).finally(async () => { await prisma.$disconnect(); });
