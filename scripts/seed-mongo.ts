/**
 * MongoDB Catalog Seeding Script (npm run seed:mongo)
 * ---------------------------------------------------
 * Connects directly to MongoDB and ensures core collections and indexes
 * are initialized cleanly without dummy transactional records.
 */

import 'dotenv/config';
import mongoose from 'mongoose';
import { connectMongo, hydrateFromMongo } from '../server/mongo';
import { loadDb } from '../server/db';

async function run() {
  if (!process.env.MONGODB_URI?.trim()) {
    console.error('Missing MONGODB_URI in .env. Please add your MongoDB Atlas connection string first.');
    process.exit(1);
  }
  const connected = await connectMongo();
  if (!connected) {
    process.exit(1);
  }
  const seedData = loadDb();
  await hydrateFromMongo(seedData);
  console.log('MongoDB seed check complete.');
  await mongoose.disconnect();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
