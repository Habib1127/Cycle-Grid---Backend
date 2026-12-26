/**
 * Database Store & Bangladesh Catalog Defaults
 * --------------------------------------------
 * Manages in-memory state backed by MongoDB (when connected) and a local JSON
 * file fallback. Seeds only real Bangladesh waste categories, service areas,
 * and recycling centers — zero dummy users, requests, or payments.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type {
  AppNotification,
  CollectionRequest,
  PaymentRecord,
  RecyclingCenter,
  ServiceArea,
  User,
  WasteCategory,
} from '../src/types';
import { hashPassword } from './auth';
import { connectMongo, hydrateFromMongo, scheduleMongoSync } from './mongo';

export interface StoredUser extends User {
  passwordHash: string;
  isHistoricalOnly?: boolean;
}

export interface DatabaseSchema {
  users: StoredUser[];
  categories: WasteCategory[];
  areas: ServiceArea[];
  recyclingCenters: RecyclingCenter[];
  requests: CollectionRequest[];
  payments: PaymentRecord[];
  notifications: AppNotification[];
  requestSeq: number;
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DB_FILE = path.join(DATA_DIR, 'cyclegrid-store.json');

export function buildSeedDatabase(): DatabaseSchema {
  const now = new Date().toISOString();

  const categories: WasteCategory[] = [
    {
      id: 'cat-plastic',
      name: 'Plastic & Polymers',
      slug: 'plastic',
      description: 'PET bottles, HDPE containers, clean packaging films, and rigid household plastics.',
      examples: ['PET water bottles', 'Detergent containers', 'Oil jars', 'Clean food tubs'],
      pricePerKg: 45,
      artworkKey: 'plastic',
      active: true,
      createdAt: now,
    },
    {
      id: 'cat-paper',
      name: 'Paper & Cardboard',
      slug: 'paper',
      description: 'Dry corrugated boxes, office paper, newspapers, magazines, and kraft bags.',
      examples: ['Shipping cartons', 'Office paper', 'Newspapers', 'Kraft bags'],
      pricePerKg: 25,
      artworkKey: 'paper',
      active: true,
      createdAt: now,
    },
    {
      id: 'cat-glass',
      name: 'Glass Containers',
      slug: 'glass',
      description: 'Clear, amber, and green beverage bottles and food jars, rinsed and sorted.',
      examples: ['Beverage bottles', 'Sauce jars', 'Glass vessels', 'Food jars'],
      pricePerKg: 30,
      artworkKey: 'glass',
      active: true,
      createdAt: now,
    },
    {
      id: 'cat-metal',
      name: 'Scrap Metal & Cans',
      slug: 'metal',
      description: 'Aluminum cans, tin food containers, copper fittings, and household iron scrap.',
      examples: ['Aluminum cans', 'Tin containers', 'Scrap hardware', 'Foil trays'],
      pricePerKg: 80,
      artworkKey: 'metal',
      active: true,
      createdAt: now,
    },
    {
      id: 'cat-ewaste',
      name: 'Electronic Waste',
      slug: 'e-waste',
      description: 'Used electronics, cables, small appliances, and circuit boards for safe recovery.',
      examples: ['Old laptops', 'Chargers & cables', 'Keyboards & mice', 'Small appliances'],
      pricePerKg: 150,
      artworkKey: 'ewaste',
      active: true,
      createdAt: now,
    },
    {
      id: 'cat-organic',
      name: 'Organic & Compost',
      slug: 'organic',
      description: 'Kitchen scraps, vegetable peelings, and garden waste processed into compost.',
      examples: ['Vegetable peelings', 'Fruit scraps', 'Tea & coffee grounds', 'Garden leaves'],
      pricePerKg: 15,
      artworkKey: 'organic',
      active: true,
      createdAt: now,
    },
  ];

  const areas: ServiceArea[] = [
    {
      id: 'area-dhanmondi',
      name: 'Dhanmondi',
      city: 'Dhaka',
      description: 'Residential roads, apartments, clinics, and commercial blocks around Dhanmondi Lake.',
      active: true,
      createdAt: now,
    },
    {
      id: 'area-gulshan',
      name: 'Gulshan & Banani',
      city: 'Dhaka',
      description: 'Corporate offices, diplomatic zone homes, restaurants, and retail avenues.',
      active: true,
      createdAt: now,
    },
    {
      id: 'area-uttara',
      name: 'Uttara Sector 7',
      city: 'Dhaka',
      description: 'Planned residential sectors, schools, and local markets in North Dhaka.',
      active: true,
      createdAt: now,
    },
    {
      id: 'area-mirpur',
      name: 'Mirpur DOHS',
      city: 'Dhaka',
      description: 'Housing blocks, family apartments, and neighborhood shopping centers.',
      active: true,
      createdAt: now,
    },
    {
      id: 'area-agrabad',
      name: 'Agrabad',
      city: 'Chattogram',
      description: 'Commercial hub, offices, and residential areas near Agrabad Access Road.',
      active: true,
      createdAt: now,
    },
    {
      id: 'area-zindabazar',
      name: 'Zindabazar',
      city: 'Sylhet',
      description: 'Central market lanes, restaurants, and residential buildings in Sylhet city.',
      active: true,
      createdAt: now,
    },
  ];

  const recyclingCenters: RecyclingCenter[] = [
    {
      id: 'ctr-matuail',
      name: 'Matuail Recycling Hub',
      city: 'Dhaka',
      address: 'Matuail Industrial Link Road, Demra, Dhaka 1362',
      acceptedTypes: ['Plastic & Polymers', 'Paper & Cardboard', 'Glass Containers', 'Scrap Metal & Cans'],
      active: true,
      createdAt: now,
    },
    {
      id: 'ctr-tejgaon',
      name: 'Tejgaon E-Waste Recovery Center',
      city: 'Dhaka',
      address: '142 Tejgaon Industrial Area, Dhaka 1208',
      acceptedTypes: ['Electronic Waste', 'Scrap Metal & Cans'],
      active: true,
      createdAt: now,
    },
    {
      id: 'ctr-hemayetpur',
      name: 'Hemayetpur Compost & Organics Plant',
      city: 'Savar, Dhaka',
      address: 'Hemayetpur Bus Stand Road, Savar, Dhaka 1340',
      acceptedTypes: ['Organic & Compost', 'Paper & Cardboard'],
      active: true,
      createdAt: now,
    },
  ];

  return {
    users: [],
    categories,
    areas,
    recyclingCenters,
    requests: [],
    payments: [],
    notifications: [],
    requestSeq: 1000,
  };
}

let dbCache: DatabaseSchema | null = null;

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function syncEnvAdmin(db: DatabaseSchema): boolean {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD?.trim();
  if (!email || !password) return false;

  const existing = db.users.find((u) => u.email.toLowerCase() === email);
  if (existing) {
    existing.role = 'ADMIN';
    existing.active = true;
    existing.passwordHash = hashPassword(password);
    existing.isHistoricalOnly = false;
  } else {
    db.users.push({
      id: 'admin-env',
      name: 'Platform Administrator',
      email,
      phone: '+880 1700-000000',
      role: 'ADMIN',
      address: 'Road 11, Dhanmondi, Dhaka 1209, Bangladesh',
      active: true,
      createdAt: new Date().toISOString(),
      passwordHash: hashPassword(password),
    });
  }
  return true;
}

export function loadDb(): DatabaseSchema {
  if (dbCache) return dbCache;
  ensureDataDir();
  if (fs.existsSync(DB_FILE)) {
    try {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      dbCache = JSON.parse(raw) as DatabaseSchema;
    } catch {
      dbCache = buildSeedDatabase();
      saveDb(dbCache);
    }
  } else {
    dbCache = buildSeedDatabase();
    saveDb(dbCache);
  }

  if (syncEnvAdmin(dbCache)) {
    saveDb(dbCache);
  }

  return dbCache;
}

export async function initDatabase(): Promise<DatabaseSchema> {
  const localSeed = loadDb();
  const connected = await connectMongo();
  if (connected) {
    const hydrated = await hydrateFromMongo(localSeed);
    if (hydrated) {
      dbCache = hydrated;
      if (syncEnvAdmin(dbCache)) {
        saveDb(dbCache);
      }
    }
  }
  return dbCache ?? localSeed;
}

export function saveDb(next?: DatabaseSchema): void {
  ensureDataDir();
  const target = next ?? dbCache;
  if (!target) return;
  dbCache = target;
  const tmpFile = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(target, null, 2), 'utf8');
  fs.renameSync(tmpFile, DB_FILE);
  scheduleMongoSync(target);
}

export function generateId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(6).toString('hex')}`;
}

export function sanitizeUser(user: StoredUser): User {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
    address: user.address,
    avatarUrl: user.avatarUrl,
    active: user.active,
    createdAt: user.createdAt,
  };
}

export function createNotification(
  db: DatabaseSchema,
  userId: string,
  title: string,
  message: string,
  type: AppNotification['type'] = 'info',
  requestId?: string
): void {
  const user = db.users.find((u) => u.id === userId && !u.isHistoricalOnly);
  if (!user) return;
  db.notifications.unshift({
    id: generateId('ntf'),
    userId,
    title,
    message,
    type,
    requestId,
    read: false,
    createdAt: new Date().toISOString(),
  });
}

export function notifyAllAdmins(
  db: DatabaseSchema,
  title: string,
  message: string,
  type: AppNotification['type'] = 'info',
  requestId?: string
): void {
  for (const admin of db.users) {
    if (admin.role === 'ADMIN' && admin.active && !admin.isHistoricalOnly) {
      createNotification(db, admin.id, title, message, type, requestId);
    }
  }
}

export function nextRequestNumber(db: DatabaseSchema): string {
  db.requestSeq += 1;
  const year = new Date().getFullYear();
  return `REQ-${year}-${db.requestSeq}`;
}
