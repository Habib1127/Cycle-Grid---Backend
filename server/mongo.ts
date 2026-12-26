/**
 * MongoDB Connection & Snapshot Sync
 * ----------------------------------
 * Handles connecting to MongoDB Atlas/local, hydrating state on startup,
 * debounced background writes, and immediate flush during CLI seeding.
 */

import mongoose from 'mongoose';
import type { DatabaseSchema } from './db';
import {
  CollectionRequestModel,
  CounterModel,
  NotificationModel,
  PaymentModel,
  RecyclingCenterModel,
  ServiceAreaModel,
  UserModel,
  WasteCategoryModel,
} from './models';

let isConnected = false;
let syncInFlight: Promise<void> | null = null;
let pendingSnapshot: DatabaseSchema | null = null;

export function isMongoConnected(): boolean {
  return isConnected && mongoose.connection.readyState === 1;
}

export function getMongoStatus() {
  return {
    connected: isMongoConnected(),
    configured: Boolean(process.env.MONGODB_URI?.trim()),
    driver: isMongoConnected() ? 'mongodb' : 'local-json',
    dbName: isMongoConnected() ? mongoose.connection.name : null,
  };
}

export async function connectMongo(): Promise<boolean> {
  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) {
    return false;
  }
  if (isMongoConnected()) {
    return true;
  }
  try {
    await mongoose.connect(uri, {
      dbName: process.env.MONGODB_DB_NAME?.trim() || 'cyclegrid',
      serverSelectionTimeoutMS: 8000,
    });
    isConnected = true;
    console.log(`[MongoDB] Connected to database "${mongoose.connection.name}"`);
    return true;
  } catch (err) {
    isConnected = false;
    console.error('[MongoDB] Connection failed, falling back to local JSON store:', err instanceof Error ? err.message : err);
    return false;
  }
}

async function syncCollection<T extends { id: string }>(
  model: mongoose.Model<T>,
  docs: T[]
): Promise<void> {
  const ids = docs.map((d) => d.id);
  if (docs.length > 0) {
    const ops = docs.map((doc) => ({
      updateOne: {
        filter: { id: doc.id },
        update: { $set: doc },
        upsert: true,
      },
    }));
    await model.bulkWrite(ops as unknown as Parameters<typeof model.bulkWrite>[0], { ordered: false });
  }
  await model.deleteMany({ id: { $nin: ids } });
}

async function writeSnapshotToMongo(snapshot: DatabaseSchema): Promise<void> {
  if (!isMongoConnected()) return;
  await Promise.all([
    syncCollection(UserModel, snapshot.users),
    syncCollection(WasteCategoryModel, snapshot.categories),
    syncCollection(ServiceAreaModel, snapshot.areas),
    syncCollection(RecyclingCenterModel, snapshot.recyclingCenters),
    syncCollection(CollectionRequestModel, snapshot.requests),
    syncCollection(PaymentModel, snapshot.payments),
    syncCollection(NotificationModel, snapshot.notifications),
    CounterModel.findOneAndUpdate(
      { key: 'requestSeq' },
      { $set: { seq: snapshot.requestSeq } },
      { upsert: true }
    ),
  ]);
}

export async function syncDbToMongoNow(snapshot: DatabaseSchema): Promise<void> {
  await writeSnapshotToMongo(snapshot);
}

export function scheduleMongoSync(snapshot: DatabaseSchema): void {
  if (!isMongoConnected()) return;
  pendingSnapshot = structuredClone(snapshot);
  if (syncInFlight) return;

  const flush = async () => {
    while (pendingSnapshot) {
      const next = pendingSnapshot;
      pendingSnapshot = null;
      try {
        await writeSnapshotToMongo(next);
      } catch (err) {
        console.error('[MongoDB] Background sync failed:', err instanceof Error ? err.message : err);
      }
    }
    syncInFlight = null;
  };

  syncInFlight = flush();
}

export async function hydrateFromMongo(seedFallback: DatabaseSchema): Promise<DatabaseSchema | null> {
  if (!isMongoConnected()) return null;

  const existingCategoryCount = await WasteCategoryModel.countDocuments();
  if (existingCategoryCount === 0) {
    await writeSnapshotToMongo(seedFallback);
    console.log('[MongoDB] Seeded initial CycleGrid collections.');
    return seedFallback;
  }

  const [users, categories, areas, recyclingCenters, requests, payments, notifications, seqDoc] =
    await Promise.all([
      UserModel.find({}, { _id: 0 }).lean(),
      WasteCategoryModel.find({}, { _id: 0 }).lean(),
      ServiceAreaModel.find({}, { _id: 0 }).lean(),
      RecyclingCenterModel.find({}, { _id: 0 }).lean(),
      CollectionRequestModel.find({}, { _id: 0 }).sort({ createdAt: -1 }).lean(),
      PaymentModel.find({}, { _id: 0 }).sort({ createdAt: -1 }).lean(),
      NotificationModel.find({}, { _id: 0 }).sort({ createdAt: -1 }).lean(),
      CounterModel.findOne({ key: 'requestSeq' }, { _id: 0 }).lean(),
    ]);

  return {
    users: users as DatabaseSchema['users'],
    categories: categories as DatabaseSchema['categories'],
    areas: areas as DatabaseSchema['areas'],
    recyclingCenters: recyclingCenters as DatabaseSchema['recyclingCenters'],
    requests: requests as DatabaseSchema['requests'],
    payments: payments as DatabaseSchema['payments'],
    notifications: notifications as DatabaseSchema['notifications'],
    requestSeq: seqDoc?.seq ?? 1000,
  };
}
