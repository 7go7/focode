'use strict';

const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const prisma = new PrismaClient();

async function main() {
  const email = String(process.env.ADMIN_EMAIL || 'admin@focode.org').trim().toLowerCase();
  const name = String(process.env.ADMIN_NAME || 'System Admin').trim() || 'System Admin';
  const password = process.env.ADMIN_PASSWORD || '';

  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  if (password.length < 16 || password.length > 200) {
    throw new Error('ADMIN_PASSWORD must contain between 16 and 200 characters.');
  }
  const passwordDigest = crypto.createHash('sha256').update(password).digest('hex');
  if (passwordDigest === '74ed62fa5fe0d983658bb453c0d7c246172a95c6bf2d950adba702fdac27c076') {
    throw new Error('The historical default admin password is compromised and cannot be reused.');
  }

  const passwordHash = await bcrypt.hash(password, 12);
  await prisma.user.upsert({
    where: { email },
    update: { name, role: 'ADMIN', password: passwordHash },
    create: { email, name, role: 'ADMIN', password: passwordHash },
  });
  console.log(`Admin credentials rotated for ${email}.`);
}

main()
  .catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
