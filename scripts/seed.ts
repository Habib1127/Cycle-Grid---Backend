/**
 * Admin Seeding Script (npm run seed)
 * -----------------------------------
 * Creates or updates the platform Admin account using ADMIN_EMAIL and
 * ADMIN_PASSWORD from .env, ensures Bangladesh catalog defaults exist,
 * and syncs to MongoDB when MONGODB_URI is configured.
 */

import 'dotenv/config';
import mongoose from 'mongoose';
import { hashPassword } from '../server/auth';
import { initDatabase, saveDb, buildSeedDatabase } from '../server/db';
import { isMongoConnected, syncDbToMongoNow } from '../server/mongo';

async function run() {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD?.trim();

  if (!email || !password) {
    console.error(
      'Missing ADMIN_EMAIL or ADMIN_PASSWORD in .env. Add both variables before running "npm run seed".'
    );
    process.exit(1);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    console.error('ADMIN_EMAIL must be a valid email address.');
    process.exit(1);
  }
  if (password.length < 8) {
    console.error('ADMIN_PASSWORD must be at least 8 characters long.');
    process.exit(1);
  }

  const db = await initDatabase();

  // Ensure Bangladesh catalog defaults exist without injecting dummy requests/payments/users
  const defaults = buildSeedDatabase();
  if (db.categories.length === 0) db.categories = defaults.categories;
  if (db.areas.length === 0) db.areas = defaults.areas;
  if (db.recyclingCenters.length === 0) db.recyclingCenters = defaults.recyclingCenters;

  const existing = db.users.find((u) => u.email.toLowerCase() === email);
  if (existing) {
    existing.role = 'ADMIN';
    existing.active = true;
    existing.passwordHash = hashPassword(password);
    existing.isHistoricalOnly = false;
    console.log(`Updated admin account: ${email}`);
  } else {
    db.users.push({
      id: 'admin-seed',
      name: 'Platform Administrator',
      email,
      phone: '+880 1700-000000',
      role: 'ADMIN',
      address: 'Road 11, Dhanmondi, Dhaka 1209, Bangladesh',
      active: true,
      createdAt: new Date().toISOString(),
      passwordHash: hashPassword(password),
    });
    console.log(`Created admin account: ${email}`);
  }

  saveDb(db);

  if (isMongoConnected()) {
    await syncDbToMongoNow(db);
    console.log('Synced admin and catalog data to MongoDB.');
    await mongoose.disconnect();
  } else {
    console.log('Saved to local data store (set MONGODB_URI in .env to also sync to MongoDB).');
  }
}

run().catch((err) => {
  console.error('Seed failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
