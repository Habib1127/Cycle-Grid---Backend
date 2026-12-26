/**
 * CycleGrid Express API Server
 * ----------------------------
 * Main backend entry point handling REST API endpoints, JWT & role-based access
 * control, MongoDB persistence (with local JSON fallback), Better Auth mounting,
 * Stripe checkout / HMAC sandbox payment verification, Cloudinary uploads,
 * Gemini recycling assistant proxying, and standalone health check endpoint.
 */

import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { z } from 'zod';
import { GoogleGenAI } from '@google/genai';
import {
  hashPassword,
  verifyPassword,
  requireRole,
  signPaymentToken,
  type AuthedRequest,
} from './server/auth';
import { requireAuth } from './server/requireAuth';
import {
  initDatabase,
  loadDb,
  saveDb,
  generateId,
  sanitizeUser,
  createNotification,
  notifyAllAdmins,
  nextRequestNumber,
} from './server/db';
import { getMongoStatus, isMongoConnected } from './server/mongo';
import { computeAdminAnalyticsMongo } from './server/mongoAggregations';
import { isBetterAuthConfigured, issueToken, mountBetterAuth } from './server/betterAuth';
import {
  computeAdminAnalytics,
  computeCustomerAnalytics,
  computeOperatorAnalytics,
  computePublicStats,
} from './server/aggregations';
import type { CategoryArtworkKey, CollectionRequest, RequestCategoryItem } from './src/types';

const app = express();
const PORT = Number(process.env.PORT || 3000);

// CORS support when Next.js frontend runs on a separate origin (e.g. localhost:3001 or Vercel)
app.use((req, res, next) => {
  const allowedOrigins = new Set(
    [process.env.FRONTEND_ORIGIN?.trim(), process.env.APP_URL?.trim(), 'http://localhost:3001', 'http://localhost:3000'].filter(
      Boolean
    ) as string[]
  );
  const origin = req.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

const parseJson = express.json({ limit: '5mb' });
app.use((req, res, next) => (req.path.startsWith('/api/better-auth') ? next() : parseJson(req, res, next)));

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function validateSafeImageUrl(val?: string | null): string | undefined {
  if (!val) return undefined;
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('data:image/png;base64,') || trimmed.startsWith('data:image/jpeg;base64,') || trimmed.startsWith('data:image/webp;base64,')) {
    if (trimmed.length > 2_800_000) {
      throw new Error('Image exceeds the 2 MB size limit.');
    }
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return trimmed;
    }
  } catch {
    // Reject invalid URLs
  }
  throw new Error('Invalid image format. Upload a PNG, JPG, or WebP image (max 2 MB) or use a valid https:// URL.');
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function paginate<T>(items: T[], pageRaw: unknown, pageSizeRaw: unknown) {
  const page = Math.max(1, Number.parseInt(String(pageRaw ?? '1'), 10) || 1);
  const pageSize = Math.min(50, Math.max(1, Number.parseInt(String(pageSizeRaw ?? '8'), 10) || 8));
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * pageSize;
  return {
    items: items.slice(start, start + pageSize),
    total,
    page: safePage,
    pageSize,
    totalPages,
  };
}

// ==========================================
// 1. AUTHENTICATION & BOOTSTRAP
// ==========================================

const registerSchema = z.object({
  name: z.string().trim().min(2, 'Full name is required').max(100),
  email: z.string().trim().email('Enter a valid email address').max(150),
  password: z.string().min(6, 'Password must be at least 6 characters').max(128),
  phone: z.string().trim().min(7, 'Phone number is required').max(30),
  address: z.string().trim().max(240).optional(),
});

const loginSchema = z.object({
  email: z.string().trim().email('Enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
});


// ==================== Authentication & Profile Routes ====================
app.get('/api/auth/bootstrap-status', (_req, res) => {
  const db = loadDb();
  const hasAdmin = db.users.some((u) => u.role === 'ADMIN' && !u.isHistoricalOnly);
  const envAdminConfigured = Boolean(process.env.ADMIN_EMAIL?.trim() && process.env.ADMIN_PASSWORD?.trim());
  res.json({
    adminExists: hasAdmin,
    envAdminConfigured,
    googleOAuthConfigured: Boolean(process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim()),
    stripeConfigured: Boolean(process.env.STRIPE_SECRET_KEY?.trim()),
    cloudinaryConfigured: Boolean(
      process.env.CLOUDINARY_CLOUD_NAME?.trim() &&
        process.env.CLOUDINARY_API_KEY?.trim() &&
        process.env.CLOUDINARY_API_SECRET?.trim()
    ),
    aiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    ...getMongoStatus(),
    betterAuthConfigured: isBetterAuthConfigured(),
  });
});

app.post('/api/auth/setup-admin', (_req, res) => {
  res.status(403).json({
    error: 'Public admin setup is disabled. Configure ADMIN_EMAIL and ADMIN_PASSWORD in .env and run "npm run seed".',
  });
});

app.post('/api/auth/register', async (req, res) => {
  const db = loadDb();
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid registration details.' });
    return;
  }

  const email = parsed.data.email.toLowerCase();
  if (db.users.some((u) => u.email.toLowerCase() === email)) {
    res.status(409).json({ error: 'An account with this email address already exists.' });
    return;
  }

  // Strictly enforce CUSTOMER role on public registration regardless of payload
  const customerUser = {
    id: generateId('usr'),
    name: parsed.data.name,
    email,
    phone: parsed.data.phone,
    role: 'CUSTOMER' as const,
    address: parsed.data.address ?? '',
    active: true,
    createdAt: new Date().toISOString(),
    passwordHash: hashPassword(parsed.data.password),
  };

  db.users.push(customerUser);
  createNotification(
    db,
    customerUser.id,
    'Welcome to CycleGrid',
    'Your customer account is active. You can now request a waste pickup from active service areas.',
    'success'
  );
  saveDb(db);

  const token = await issueToken(customerUser, parsed.data.password);
  res.status(201).json({
    token,
    user: sanitizeUser(customerUser),
  });
});

app.post('/api/auth/login', async (req, res) => {
  const db = loadDb();
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid credentials.' });
    return;
  }

  const email = parsed.data.email.toLowerCase();
  const user = db.users.find((u) => u.email.toLowerCase() === email && !u.isHistoricalOnly);
  if (!user || !verifyPassword(parsed.data.password, user.passwordHash)) {
    res.status(401).json({ error: 'Invalid email address or password.' });
    return;
  }
  if (!user.active) {
    res.status(403).json({ error: 'This account has been deactivated. Please contact an administrator.' });
    return;
  }

  const token = await issueToken(user, parsed.data.password);
  res.json({
    token,
    user: sanitizeUser(user),
  });
});

app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res) => {
  const db = loadDb();
  const user = db.users.find((u) => u.id === req.auth!.userId);
  if (!user || !user.active) {
    res.status(401).json({ error: 'Account not found or inactive.' });
    return;
  }
  res.json({ user: sanitizeUser(user) });
});

app.patch('/api/auth/profile', requireAuth, (req: AuthedRequest, res) => {
  const db = loadDb();
  const user = db.users.find((u) => u.id === req.auth!.userId);
  if (!user) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }

  const profileSchema = z.object({
    name: z.string().trim().min(2, 'Name must be at least 2 characters').max(100),
    phone: z.string().trim().min(7, 'Phone number is required').max(30),
    address: z.string().trim().max(240).optional(),
    avatarUrl: z.string().optional().nullable(),
  });

  const parsed = profileSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid profile data.' });
    return;
  }

  try {
    user.name = parsed.data.name;
    user.phone = parsed.data.phone;
    user.address = parsed.data.address ?? user.address;
    if (parsed.data.avatarUrl !== undefined) {
      user.avatarUrl = validateSafeImageUrl(parsed.data.avatarUrl);
    }
    // Role and email changes are strictly prohibited from self-update
    saveDb(db);
    res.json({ user: sanitizeUser(user) });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid profile image.' });
  }
});

// ==========================================
// 2. PUBLIC CATALOG & STATS
// ==========================================

// ==================== Public Catalog & Stats Routes ====================
app.get('/api/public/stats', (_req, res) => {
  const db = loadDb();
  res.json(computePublicStats(db));
});

app.get('/api/categories', (req, res) => {
  const db = loadDb();
  const activeOnly = req.query.activeOnly === 'true';
  const items = (activeOnly ? db.categories.filter((c) => c.active) : db.categories).map((cat) => ({
    ...cat,
    usageCount: db.requests.filter((r) => r.items.some((i) => i.categoryId === cat.id)).length,
  }));
  res.json({ categories: items });
});

app.get('/api/areas', (req, res) => {
  const db = loadDb();
  const activeOnly = req.query.activeOnly === 'true';
  const items = (activeOnly ? db.areas.filter((a) => a.active) : db.areas).map((area) => ({
    ...area,
    requestCount: db.requests.filter((r) => r.areaId === area.id).length,
  }));
  res.json({ areas: items });
});

app.get('/api/recycling-centers', (req, res) => {
  const db = loadDb();
  const activeOnly = req.query.activeOnly === 'true';
  const items = activeOnly ? db.recyclingCenters.filter((c) => c.active) : db.recyclingCenters;
  res.json({ centers: items });
});

// Validated image upload route (uses Cloudinary when configured, otherwise safe validated data URL)
// ==================== Authenticated Image Upload (Cloudinary / Local) ====================
app.post('/api/uploads/image', requireAuth, async (req, res) => {
  const dataUrl = typeof req.body?.dataUrl === 'string' ? req.body.dataUrl.trim() : '';
  let validated: string | undefined;
  try {
    validated = validateSafeImageUrl(dataUrl);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid image upload.' });
    return;
  }
  if (!validated || !validated.startsWith('data:image/')) {
    res.status(400).json({ error: 'Upload a PNG, JPG, or WebP image (max 2 MB).' });
    return;
  }

  const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
  const apiKey = process.env.CLOUDINARY_API_KEY?.trim();
  const apiSecret = process.env.CLOUDINARY_API_SECRET?.trim();

  if (cloudName && apiKey && apiSecret) {
    try {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const folder = 'cyclegrid';
      const sigBase = `folder=${folder}&timestamp=${timestamp}${apiSecret}`;
      const signature = crypto.createHash('sha1').update(sigBase).digest('hex');

      const form = new URLSearchParams({
        file: validated,
        api_key: apiKey,
        timestamp,
        folder,
        signature,
      });

      const uploadRes = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/image/upload`, {
        method: 'POST',
        body: form,
      });
      const json = (await uploadRes.json()) as { secure_url?: string; error?: { message?: string } };
      if (!uploadRes.ok || !json.secure_url) {
        res.status(502).json({ error: json.error?.message ?? 'Cloudinary upload failed.' });
        return;
      }
      res.json({ url: json.secure_url, provider: 'cloudinary' });
      return;
    } catch {
      res.status(502).json({ error: 'Unable to reach Cloudinary upload service.' });
      return;
    }
  }

  res.json({ url: validated, provider: 'local' });
});

// ==========================================
// 3. NOTIFICATIONS
// ==========================================

// ==================== In-App Notification Routes ====================
app.get('/api/notifications', requireAuth, (req: AuthedRequest, res) => {
  const db = loadDb();
  const notifications = db.notifications
    .filter((n) => n.userId === req.auth!.userId)
    .slice(0, 40);
  const unreadCount = notifications.filter((n) => !n.read).length;
  res.json({ notifications, unreadCount });
});

app.patch('/api/notifications/:id/read', requireAuth, (req: AuthedRequest, res) => {
  const db = loadDb();
  const ntf = db.notifications.find((n) => n.id === req.params.id && n.userId === req.auth!.userId);
  if (!ntf) {
    res.status(404).json({ error: 'Notification not found.' });
    return;
  }
  ntf.read = true;
  saveDb(db);
  res.json({ notification: ntf });
});

app.patch('/api/notifications/read-all', requireAuth, (req: AuthedRequest, res) => {
  const db = loadDb();
  for (const ntf of db.notifications) {
    if (ntf.userId === req.auth!.userId) {
      ntf.read = true;
    }
  }
  saveDb(db);
  res.json({ ok: true });
});

// ==========================================
// 4. ANALYTICS ENDPOINTS
// ==========================================

// ==================== Role-Based Dashboard Analytics ====================
app.get('/api/admin/analytics', requireAuth, requireRole('ADMIN'), async (_req, res) => {
  if (isMongoConnected()) {
    try {
      const data = await computeAdminAnalyticsMongo();
      res.json(data);
      return;
    } catch (err) {
      console.error('[MongoDB] Aggregation fallback:', err instanceof Error ? err.message : err);
    }
  }
  const db = loadDb();
  res.json(computeAdminAnalytics(db));
});

app.get('/api/operator/analytics', requireAuth, requireRole('OPERATOR'), (req: AuthedRequest, res) => {
  const db = loadDb();
  res.json(computeOperatorAnalytics(db, req.auth!.userId));
});

app.get('/api/customer/analytics', requireAuth, requireRole('CUSTOMER'), (req: AuthedRequest, res) => {
  const db = loadDb();
  res.json(computeCustomerAnalytics(db, req.auth!.userId));
});

// ==========================================
// 5. ADMIN CRUD: CATEGORIES, AREAS, CENTERS, OPERATORS
// ==========================================

const categorySchema = z.object({
  name: z.string().trim().min(2, 'Category name is required').max(80),
  description: z.string().trim().min(10, 'Description must be at least 10 characters').max(400),
  examples: z.array(z.string().trim().min(1).max(60)).min(1, 'Add at least one accepted waste example').max(12),
  pricePerKg: z.coerce.number().positive('Price per kg must be positive').max(50000),
  artworkKey: z.enum(['plastic', 'paper', 'glass', 'metal', 'ewaste', 'organic', 'textile', 'general']).default('general'),
  imageUrl: z.string().optional().nullable(),
  active: z.boolean().default(true),
});

// ==================== Admin Catalog CRUD (Categories, Areas, Centers) ====================
app.post('/api/admin/categories', requireAuth, requireRole('ADMIN'), (req, res) => {
  const db = loadDb();
  const parsed = categorySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid category data.' });
    return;
  }

  try {
    const slug = parsed.data.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const imageUrl = validateSafeImageUrl(parsed.data.imageUrl);
    if (!imageUrl) {
      res.status(400).json({ error: 'Category image is required.' });
      return;
    }
    const category = {
      id: generateId('cat'),
      name: parsed.data.name,
      slug,
      description: parsed.data.description,
      examples: parsed.data.examples,
      pricePerKg: round2(parsed.data.pricePerKg),
      artworkKey: parsed.data.artworkKey as CategoryArtworkKey,
      imageUrl,
      active: parsed.data.active,
      createdAt: new Date().toISOString(),
    };
    db.categories.push(category);
    saveDb(db);
    res.status(201).json({ category });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid category image.' });
  }
});

app.patch('/api/admin/categories/:id', requireAuth, requireRole('ADMIN'), (req, res) => {
  const db = loadDb();
  const cat = db.categories.find((c) => c.id === req.params.id);
  if (!cat) {
    res.status(404).json({ error: 'Category not found.' });
    return;
  }
  const parsed = categorySchema.partial().safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid category update.' });
    return;
  }
  try {
    if (parsed.data.name !== undefined) cat.name = parsed.data.name;
    if (parsed.data.description !== undefined) cat.description = parsed.data.description;
    if (parsed.data.examples !== undefined) cat.examples = parsed.data.examples;
    if (parsed.data.pricePerKg !== undefined) cat.pricePerKg = round2(parsed.data.pricePerKg);
    if (parsed.data.artworkKey !== undefined) cat.artworkKey = parsed.data.artworkKey as CategoryArtworkKey;
    if (parsed.data.active !== undefined) cat.active = parsed.data.active;
    if (parsed.data.imageUrl !== undefined) {
      cat.imageUrl = validateSafeImageUrl(parsed.data.imageUrl);
    }
    saveDb(db);
    res.json({ category: cat });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid category image.' });
  }
});

app.delete('/api/admin/categories/:id', requireAuth, requireRole('ADMIN'), (req, res) => {
  const db = loadDb();
  const idx = db.categories.findIndex((c) => c.id === req.params.id);
  if (idx === -1) {
    res.status(404).json({ error: 'Category not found.' });
    return;
  }
  const used = db.requests.some((r) => r.items.some((i) => i.categoryId === req.params.id));
  if (used) {
    res.status(409).json({ error: 'This category is referenced by existing collection requests. Deactivate it instead.' });
    return;
  }
  db.categories.splice(idx, 1);
  saveDb(db);
  res.json({ ok: true });
});

const areaSchema = z.object({
  name: z.string().trim().min(2, 'Area name is required').max(100),
  city: z.string().trim().min(2, 'City or district is required').max(100),
  description: z.string().trim().min(5, 'Short description is required').max(300),
  active: z.boolean().default(true),
});

app.post('/api/admin/areas', requireAuth, requireRole('ADMIN'), (req, res) => {
  const db = loadDb();
  const parsed = areaSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid area data.' });
    return;
  }
  const area = {
    id: generateId('area'),
    name: parsed.data.name,
    city: parsed.data.city,
    description: parsed.data.description,
    active: parsed.data.active,
    createdAt: new Date().toISOString(),
  };
  db.areas.push(area);
  saveDb(db);
  res.status(201).json({ area });
});

app.patch('/api/admin/areas/:id', requireAuth, requireRole('ADMIN'), (req, res) => {
  const db = loadDb();
  const area = db.areas.find((a) => a.id === req.params.id);
  if (!area) {
    res.status(404).json({ error: 'Service area not found.' });
    return;
  }
  const parsed = areaSchema.partial().safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid area update.' });
    return;
  }
  if (parsed.data.name !== undefined) area.name = parsed.data.name;
  if (parsed.data.city !== undefined) area.city = parsed.data.city;
  if (parsed.data.description !== undefined) area.description = parsed.data.description;
  if (parsed.data.active !== undefined) area.active = parsed.data.active;
  saveDb(db);
  res.json({ area });
});

app.delete('/api/admin/areas/:id', requireAuth, requireRole('ADMIN'), (req, res) => {
  const db = loadDb();
  const idx = db.areas.findIndex((a) => a.id === req.params.id);
  if (idx === -1) {
    res.status(404).json({ error: 'Service area not found.' });
    return;
  }
  const used = db.requests.some((r) => r.areaId === req.params.id);
  if (used) {
    res.status(409).json({ error: 'This service area has existing collection requests. Deactivate it instead.' });
    return;
  }
  db.areas.splice(idx, 1);
  saveDb(db);
  res.json({ ok: true });
});

const centerSchema = z.object({
  name: z.string().trim().min(2).max(120),
  city: z.string().trim().min(2).max(100),
  address: z.string().trim().min(5).max(200),
  acceptedTypes: z.array(z.string().trim().min(1)).min(1),
  active: z.boolean().default(true),
});

app.post('/api/admin/recycling-centers', requireAuth, requireRole('ADMIN'), (req, res) => {
  const db = loadDb();
  const parsed = centerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid center data.' });
    return;
  }
  const center = {
    id: generateId('ctr'),
    ...parsed.data,
    createdAt: new Date().toISOString(),
  };
  db.recyclingCenters.push(center);
  saveDb(db);
  res.status(201).json({ center });
});

app.patch('/api/admin/recycling-centers/:id', requireAuth, requireRole('ADMIN'), (req, res) => {
  const db = loadDb();
  const center = db.recyclingCenters.find((c) => c.id === req.params.id);
  if (!center) {
    res.status(404).json({ error: 'Recycling center not found.' });
    return;
  }
  const parsed = centerSchema.partial().safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid update.' });
    return;
  }
  Object.assign(center, parsed.data);
  saveDb(db);
  res.json({ center });
});

app.delete('/api/admin/recycling-centers/:id', requireAuth, requireRole('ADMIN'), (req, res) => {
  const db = loadDb();
  const idx = db.recyclingCenters.findIndex((c) => c.id === req.params.id);
  if (idx === -1) {
    res.status(404).json({ error: 'Recycling center not found.' });
    return;
  }
  const used = db.requests.some((r) => r.items.some((i) => i.recyclingCenterId === req.params.id));
  if (used) {
    res.status(409).json({ error: 'This recycling center is linked to existing records. Deactivate it instead.' });
    return;
  }
  db.recyclingCenters.splice(idx, 1);
  saveDb(db);
  res.json({ ok: true });
});

// Operators Management
// ==================== Admin Operator Management ====================
app.get('/api/admin/operators/:id/details', requireAuth, requireRole('ADMIN'), (req, res) => {
  const db = loadDb();
  const op = db.users.find((u) => u.id === req.params.id && u.role === 'OPERATOR' && !u.isHistoricalOnly);
  if (!op) {
    res.status(404).json({ error: 'Operator not found.' });
    return;
  }
  const assignedRequests = db.requests
    .filter((r) => r.operatorId === op.id)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  const totalCollectedKg = assignedRequests.reduce(
    (sum, r) => sum + r.items.reduce((s, i) => s + (i.actualWeightKg ?? 0), 0),
    0
  );
  res.json({
    operator: sanitizeUser(op),
    assignedRequests,
    stats: {
      assignedCount: assignedRequests.length,
      completedCount: assignedRequests.filter((r) => r.requestStatus === 'COMPLETED').length,
      totalCollectedKg: round2(totalCollectedKg),
    },
  });
});

app.get('/api/admin/operators', requireAuth, requireRole('ADMIN'), (_req, res) => {
  const db = loadDb();
  const operators = db.users
    .filter((u) => u.role === 'OPERATOR' && !u.isHistoricalOnly)
    .map((op) => {
      const assigned = db.requests.filter((r) => r.operatorId === op.id);
      const completed = assigned.filter((r) => r.requestStatus === 'COMPLETED');
      const totalWeight = assigned.reduce(
        (sum, r) => sum + r.items.reduce((s, i) => s + (i.actualWeightKg ?? 0), 0),
        0
      );
      return {
        ...sanitizeUser(op),
        stats: {
          assignedCount: assigned.length,
          completedCount: completed.length,
          totalCollectedKg: round2(totalWeight),
        },
      };
    });
  res.json({ operators });
});

const createOperatorSchema = z.object({
  name: z.string().trim().min(2, 'Full name is required').max(100),
  email: z.string().trim().email('Valid email is required').max(150),
  phone: z.string().trim().min(7, 'Phone number is required').max(30),
  password: z.string().min(6, 'Temporary password must be at least 6 characters').max(128),
  address: z.string().trim().max(200).optional(),
});

app.post('/api/admin/operators', requireAuth, requireRole('ADMIN'), (req, res) => {
  const db = loadDb();
  const parsed = createOperatorSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid operator details.' });
    return;
  }
  const email = parsed.data.email.toLowerCase();
  if (db.users.some((u) => u.email.toLowerCase() === email)) {
    res.status(409).json({ error: 'An account with this email already exists.' });
    return;
  }
  const operator = {
    id: generateId('op'),
    name: parsed.data.name,
    email,
    phone: parsed.data.phone,
    role: 'OPERATOR' as const,
    address: parsed.data.address ?? '',
    active: true,
    createdAt: new Date().toISOString(),
    passwordHash: hashPassword(parsed.data.password),
  };
  db.users.push(operator);
  createNotification(
    db,
    operator.id,
    'Operator Account Ready',
    'An administrator created your operator account. Assigned pickups will appear in your dashboard.',
    'info'
  );
  saveDb(db);
  res.status(201).json({ operator: sanitizeUser(operator) });
});

app.patch('/api/admin/operators/:id', requireAuth, requireRole('ADMIN'), (req, res) => {
  const db = loadDb();
  const op = db.users.find((u) => u.id === req.params.id && u.role === 'OPERATOR' && !u.isHistoricalOnly);
  if (!op) {
    res.status(404).json({ error: 'Operator not found.' });
    return;
  }
  const schema = z.object({
    name: z.string().trim().min(2).max(100).optional(),
    phone: z.string().trim().min(7).max(30).optional(),
    address: z.string().trim().max(200).optional(),
    active: z.boolean().optional(),
    newPassword: z.string().min(6).max(128).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid update.' });
    return;
  }
  if (parsed.data.name !== undefined) op.name = parsed.data.name;
  if (parsed.data.phone !== undefined) op.phone = parsed.data.phone;
  if (parsed.data.address !== undefined) op.address = parsed.data.address;
  if (parsed.data.active !== undefined) op.active = parsed.data.active;
  if (parsed.data.newPassword) op.passwordHash = hashPassword(parsed.data.newPassword);
  saveDb(db);
  res.json({ operator: sanitizeUser(op) });
});

app.delete('/api/admin/operators/:id', requireAuth, requireRole('ADMIN'), (req, res) => {
  const db = loadDb();
  const idx = db.users.findIndex((u) => u.id === req.params.id && u.role === 'OPERATOR' && !u.isHistoricalOnly);
  if (idx === -1) {
    res.status(404).json({ error: 'Operator not found.' });
    return;
  }
  const hasRecords = db.requests.some((r) => r.operatorId === req.params.id);
  if (hasRecords) {
    res.status(409).json({ error: 'This operator has assigned collection records. Deactivate the account instead.' });
    return;
  }
  db.users.splice(idx, 1);
  saveDb(db);
  res.json({ ok: true });
});

// ==========================================
// 6. COLLECTION REQUESTS WORKFLOW
// ==========================================

// ==================== Collection Request Workflow Routes ====================
app.get('/api/requests', requireAuth, (req: AuthedRequest, res) => {
  const db = loadDb();
  const { userId, role } = req.auth!;

  let list: CollectionRequest[] = [...db.requests];
  if (role === 'CUSTOMER') {
    list = list.filter((r) => r.customerId === userId);
  } else if (role === 'OPERATOR') {
    list = list.filter((r) => r.operatorId === userId);
  }

  const search = String(req.query.search ?? '').trim().toLowerCase();
  if (search) {
    list = list.filter(
      (r) =>
        r.requestNumber.toLowerCase().includes(search) ||
        r.customerName.toLowerCase().includes(search) ||
        r.areaName.toLowerCase().includes(search)
    );
  }

  const status = String(req.query.status ?? '').trim().toUpperCase();
  if (status && status !== 'ALL') {
    list = list.filter((r) => r.requestStatus === status);
  }

  const paymentStatus = String(req.query.paymentStatus ?? '').trim().toUpperCase();
  if (paymentStatus && paymentStatus !== 'ALL') {
    list = list.filter((r) => r.paymentStatus === paymentStatus);
  }

  const sort = String(req.query.sort ?? 'newest');
  list.sort((a, b) => {
    const tA = new Date(a.createdAt).getTime();
    const tB = new Date(b.createdAt).getTime();
    if (sort === 'oldest') return tA - tB;
    if (sort === 'preferred_asc') return a.preferredDate.localeCompare(b.preferredDate);
    if (sort === 'preferred_desc') return b.preferredDate.localeCompare(a.preferredDate);
    if (sort === 'fee_desc') return (b.finalFee ?? b.estimatedFee) - (a.finalFee ?? a.estimatedFee);
    if (sort === 'fee_asc') return (a.finalFee ?? a.estimatedFee) - (b.finalFee ?? b.estimatedFee);
    return tB - tA;
  });

  res.json(paginate(list, req.query.page, req.query.pageSize));
});

app.get('/api/requests/:id', requireAuth, (req: AuthedRequest, res) => {
  const db = loadDb();
  const record = db.requests.find((r) => r.id === req.params.id);
  if (!record) {
    res.status(404).json({ error: 'Collection request not found.' });
    return;
  }
  const { userId, role } = req.auth!;
  if (role === 'CUSTOMER' && record.customerId !== userId) {
    res.status(403).json({ error: 'Access denied to this request.' });
    return;
  }
  if (role === 'OPERATOR' && record.operatorId !== userId) {
    res.status(403).json({ error: 'This request is not assigned to you.' });
    return;
  }
  const payments = db.payments.filter((p) => p.requestId === record.id);
  res.json({ request: record, payments });
});

const createRequestSchema = z.object({
  items: z
    .array(
      z.object({
        categoryId: z.string().min(1),
        estimatedWeightKg: z.coerce.number().positive('Estimated weight must be greater than 0').max(10000),
        description: z.string().trim().max(250).optional(),
        imageUrl: z.string().optional().nullable(),
      })
    )
    .min(1, 'Select at least one waste category'),
  pickupAddress: z.string().trim().min(5, 'Pickup address is required').max(250),
  areaId: z.string().min(1, 'Select an active service area'),
  preferredDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a valid preferred date'),
  preferredTimeSlot: z.string().trim().min(3, 'Select a time slot').max(60),
  instructions: z.string().trim().max(300).optional(),
});

app.post('/api/requests', requireAuth, requireRole('CUSTOMER'), (req: AuthedRequest, res) => {
  const db = loadDb();
  const parsed = createRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid pickup request.' });
    return;
  }

  const customer = db.users.find((u) => u.id === req.auth!.userId);
  if (!customer) {
    res.status(404).json({ error: 'Customer account not found.' });
    return;
  }

  const area = db.areas.find((a) => a.id === parsed.data.areaId && a.active);
  if (!area) {
    res.status(400).json({ error: 'Selected service area is inactive or unavailable.' });
    return;
  }

  const todayStr = new Date().toISOString().slice(0, 10);
  if (parsed.data.preferredDate < todayStr) {
    res.status(400).json({ error: 'Preferred pickup date cannot be in the past.' });
    return;
  }

  try {
    const uniqueIds = new Set<string>();
    const savedItems: RequestCategoryItem[] = [];
    let estimatedFee = 0;

    for (const rawItem of parsed.data.items) {
      if (uniqueIds.has(rawItem.categoryId)) {
        res.status(400).json({ error: 'Duplicate waste categories are not allowed in one request.' });
        return;
      }
      uniqueIds.add(rawItem.categoryId);

      const category = db.categories.find((c) => c.id === rawItem.categoryId && c.active);
      if (!category) {
        res.status(400).json({ error: 'One or more selected categories are inactive or unavailable.' });
        return;
      }
      const weight = round2(rawItem.estimatedWeightKg);
      estimatedFee += weight * category.pricePerKg;
      savedItems.push({
        categoryId: category.id,
        categoryName: category.name,
        unitPrice: category.pricePerKg,
        estimatedWeightKg: weight,
        description: rawItem.description,
        imageUrl: validateSafeImageUrl(rawItem.imageUrl),
        processingStatus: 'PENDING',
      });
    }

    const now = new Date().toISOString();
    const requestNumber = nextRequestNumber(db);
    const created: CollectionRequest = {
      id: generateId('req'),
      requestNumber,
      customerId: customer.id,
      customerName: customer.name,
      customerEmail: customer.email,
      customerPhone: customer.phone,
      items: savedItems,
      pickupAddress: parsed.data.pickupAddress,
      areaId: area.id,
      areaName: area.name,
      preferredDate: parsed.data.preferredDate,
      preferredTimeSlot: parsed.data.preferredTimeSlot,
      instructions: parsed.data.instructions,
      estimatedFee: round2(estimatedFee),
      requestStatus: 'REQUESTED',
      paymentStatus: 'UNPAID',
      timeline: [
        {
          status: 'REQUESTED',
          timestamp: now,
          note: 'Pickup request submitted and awaiting admin review.',
          actorName: customer.name,
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    db.requests.unshift(created);
    notifyAllAdmins(
      db,
      `New Request ${requestNumber}`,
      `${customer.name} requested pickup in ${area.name} (est. ${created.estimatedFee.toFixed(2)}).`,
      'info',
      created.id
    );
    createNotification(
      db,
      customer.id,
      `Request ${requestNumber} Submitted`,
      'Your collection request has been received and is awaiting admin approval.',
      'success',
      created.id
    );
    saveDb(db);
    res.status(201).json({ request: created });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create request.' });
  }
});

// Customer or Admin cancel before collection starts
app.post('/api/requests/:id/cancel', requireAuth, (req: AuthedRequest, res) => {
  const db = loadDb();
  const record = db.requests.find((r) => r.id === req.params.id);
  if (!record) {
    res.status(404).json({ error: 'Request not found.' });
    return;
  }
  const user = db.users.find((u) => u.id === req.auth!.userId);
  if (!user) {
    res.status(401).json({ error: 'User not found.' });
    return;
  }
  if (user.role === 'CUSTOMER' && record.customerId !== user.id) {
    res.status(403).json({ error: 'You can only cancel your own requests.' });
    return;
  }
  if (user.role === 'OPERATOR') {
    res.status(403).json({ error: 'Operators cannot cancel requests.' });
    return;
  }
  if (!['REQUESTED', 'APPROVED', 'SCHEDULED'].includes(record.requestStatus)) {
    res.status(400).json({ error: 'Cannot cancel a request after collection has started.' });
    return;
  }

  record.requestStatus = 'CANCELLED';
  record.updatedAt = new Date().toISOString();
  record.timeline.push({
    status: 'CANCELLED',
    timestamp: record.updatedAt,
    note: req.body?.reason ? String(req.body.reason).slice(0, 200) : 'Cancelled prior to collection.',
    actorName: user.name,
  });
  if (record.operatorId) {
    createNotification(db, record.operatorId, `Request ${record.requestNumber} Cancelled`, 'This assigned pickup was cancelled before collection.', 'warning', record.id);
  }
  notifyAllAdmins(db, `Request ${record.requestNumber} Cancelled`, `Cancelled by ${user.name}.`, 'warning', record.id);
  saveDb(db);
  res.json({ request: record });
});

// Admin approve & assign operator
app.patch('/api/requests/:id/approve', requireAuth, requireRole('ADMIN'), (req: AuthedRequest, res) => {
  const db = loadDb();
  const record = db.requests.find((r) => r.id === req.params.id);
  if (!record) {
    res.status(404).json({ error: 'Request not found.' });
    return;
  }
  if (!['REQUESTED', 'APPROVED', 'SCHEDULED'].includes(record.requestStatus)) {
    res.status(400).json({ error: 'Only pending, approved, or scheduled requests can be assigned.' });
    return;
  }

  const operatorId = String(req.body?.operatorId ?? '').trim();
  const operator = db.users.find((u) => u.id === operatorId && u.role === 'OPERATOR' && u.active && !u.isHistoricalOnly);
  if (!operator) {
    res.status(400).json({ error: 'Select an active Operator account to assign.' });
    return;
  }

  const admin = db.users.find((u) => u.id === req.auth!.userId);
  const wasReassign = record.requestStatus !== 'REQUESTED';
  record.operatorId = operator.id;
  record.operatorName = operator.name;
  record.operatorPhone = operator.phone;
  if (!wasReassign) {
    record.requestStatus = 'APPROVED';
  }
  record.updatedAt = new Date().toISOString();
  record.timeline.push({
    status: record.requestStatus,
    timestamp: record.updatedAt,
    note: wasReassign
      ? `Reassigned to operator ${operator.name}.`
      : `Approved and assigned to operator ${operator.name}.`,
    actorName: admin?.name ?? 'Admin',
  });

  createNotification(
    db,
    record.customerId,
    `Request ${record.requestNumber} Approved`,
    `Your pickup has been assigned to ${operator.name}.`,
    'success',
    record.id
  );
  createNotification(
    db,
    operator.id,
    `New Assignment: ${record.requestNumber}`,
    `Pickup in ${record.areaName} for ${record.customerName} is ready to schedule.`,
    'info',
    record.id
  );
  saveDb(db);
  res.json({ request: record });
});

// Admin reject request
app.patch('/api/requests/:id/reject', requireAuth, requireRole('ADMIN'), (req: AuthedRequest, res) => {
  const db = loadDb();
  const record = db.requests.find((r) => r.id === req.params.id);
  if (!record) {
    res.status(404).json({ error: 'Request not found.' });
    return;
  }
  if (!['REQUESTED', 'APPROVED', 'SCHEDULED'].includes(record.requestStatus)) {
    res.status(400).json({ error: 'Cannot reject a request after collection has started.' });
    return;
  }
  const reason = String(req.body?.reason ?? '').trim();
  if (reason.length < 5) {
    res.status(400).json({ error: 'Provide a clear rejection reason (at least 5 characters).' });
    return;
  }
  const admin = db.users.find((u) => u.id === req.auth!.userId);
  record.rejectionReason = reason;
  record.requestStatus = 'REJECTED';
  record.updatedAt = new Date().toISOString();
  record.timeline.push({
    status: 'REJECTED',
    timestamp: record.updatedAt,
    note: `Rejected: ${reason}`,
    actorName: admin?.name ?? 'Admin',
  });
  createNotification(
    db,
    record.customerId,
    `Request ${record.requestNumber} Rejected`,
    `Reason: ${reason}`,
    'error',
    record.id
  );
  saveDb(db);
  res.json({ request: record });
});

// Admin safe delete (blocked if collection/payment records exist)
app.delete('/api/requests/:id', requireAuth, requireRole('ADMIN'), (req, res) => {
  const db = loadDb();
  const idx = db.requests.findIndex((r) => r.id === req.params.id);
  if (idx === -1) {
    res.status(404).json({ error: 'Request not found.' });
    return;
  }
  const record = db.requests[idx];
  const hasPayments = db.payments.some((p) => p.requestId === record.id);
  const hasCollection = record.items.some((i) => typeof i.actualWeightKg === 'number');
  if (hasPayments || hasCollection) {
    res.status(409).json({ error: 'Cannot delete a request that contains collection or payment records.' });
    return;
  }
  db.requests.splice(idx, 1);
  saveDb(db);
  res.json({ ok: true });
});

// Operator Step 2: Schedule Pickup
app.patch('/api/requests/:id/schedule', requireAuth, requireRole('OPERATOR'), (req: AuthedRequest, res) => {
  const db = loadDb();
  const record = db.requests.find((r) => r.id === req.params.id);
  if (!record) {
    res.status(404).json({ error: 'Request not found.' });
    return;
  }
  if (record.operatorId !== req.auth!.userId) {
    res.status(403).json({ error: 'This request is not assigned to you.' });
    return;
  }
  if (!['APPROVED', 'SCHEDULED'].includes(record.requestStatus)) {
    res.status(400).json({ error: 'Only approved or scheduled requests can be scheduled.' });
    return;
  }

  const schema = z.object({
    scheduledDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a valid pickup date'),
    scheduledTimeSlot: z.string().trim().min(3).max(60),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid schedule details.' });
    return;
  }

  record.scheduledDate = parsed.data.scheduledDate;
  record.scheduledTimeSlot = parsed.data.scheduledTimeSlot;
  record.requestStatus = 'SCHEDULED';
  record.updatedAt = new Date().toISOString();
  record.timeline.push({
    status: 'SCHEDULED',
    timestamp: record.updatedAt,
    note: `Scheduled for ${record.scheduledDate} (${record.scheduledTimeSlot}).`,
    actorName: record.operatorName ?? 'Operator',
  });
  createNotification(
    db,
    record.customerId,
    `Pickup Scheduled: ${record.requestNumber}`,
    `Scheduled for ${record.scheduledDate} during ${record.scheduledTimeSlot}.`,
    'info',
    record.id
  );
  saveDb(db);
  res.json({ request: record });
});

// Operator Step 3: Record Actual Collection Weights
app.patch('/api/requests/:id/collect', requireAuth, requireRole('OPERATOR'), (req: AuthedRequest, res) => {
  const db = loadDb();
  const record = db.requests.find((r) => r.id === req.params.id);
  if (!record) {
    res.status(404).json({ error: 'Request not found.' });
    return;
  }
  if (record.operatorId !== req.auth!.userId) {
    res.status(403).json({ error: 'This request is not assigned to you.' });
    return;
  }
  if (!['SCHEDULED', 'COLLECTED'].includes(record.requestStatus)) {
    res.status(400).json({ error: 'Confirm pickup schedule before recording collected waste.' });
    return;
  }

  const schema = z.object({
    collectedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Valid collection date required'),
    notes: z.string().trim().max(400).optional(),
    proofImageUrl: z.string().optional().nullable(),
    weights: z.array(
      z.object({
        categoryId: z.string().min(1),
        actualWeightKg: z.coerce.number().positive('Actual weight must be greater than 0').max(20000),
      })
    ),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid collection data.' });
    return;
  }

  try {
    let totalActual = 0;
    for (const item of record.items) {
      const match = parsed.data.weights.find((w) => w.categoryId === item.categoryId);
      if (!match) {
        res.status(400).json({ error: `Enter actual collected weight for ${item.categoryName}.` });
        return;
      }
      item.actualWeightKg = round2(match.actualWeightKg);
      totalActual += item.actualWeightKg;
    }

    record.collectedDate = parsed.data.collectedDate;
    record.collectionNotes = parsed.data.notes ?? record.collectionNotes;
    if (parsed.data.proofImageUrl !== undefined) {
      record.proofImageUrl = validateSafeImageUrl(parsed.data.proofImageUrl);
    }
    record.requestStatus = 'COLLECTED';
    record.updatedAt = new Date().toISOString();
    record.timeline.push({
      status: 'COLLECTED',
      timestamp: record.updatedAt,
      note: `Collected ${round2(totalActual)} kg across ${record.items.length} categories.`,
      actorName: record.operatorName ?? 'Operator',
    });

    createNotification(
      db,
      record.customerId,
      `Waste Collected: ${record.requestNumber}`,
      `Total actual weight recorded: ${round2(totalActual)} kg.`,
      'info',
      record.id
    );
    saveDb(db);
    res.json({ request: record });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid collection image.' });
  }
});

// Operator Step 4: Backend Final Fee Calculation (strictly immutable saved unit prices)
app.patch('/api/requests/:id/finalize-fee', requireAuth, requireRole('OPERATOR'), (req: AuthedRequest, res) => {
  const db = loadDb();
  const record = db.requests.find((r) => r.id === req.params.id);
  if (!record) {
    res.status(404).json({ error: 'Request not found.' });
    return;
  }
  if (record.operatorId !== req.auth!.userId) {
    res.status(403).json({ error: 'This request is not assigned to you.' });
    return;
  }
  if (record.requestStatus !== 'COLLECTED') {
    res.status(400).json({ error: 'Record actual collected weights before finalizing the collection fee.' });
    return;
  }

  let finalFee = 0;
  for (const item of record.items) {
    if (typeof item.actualWeightKg !== 'number' || item.actualWeightKg <= 0) {
      res.status(400).json({ error: `Missing actual weight for ${item.categoryName}.` });
      return;
    }
    finalFee += item.actualWeightKg * item.unitPrice;
  }

  record.finalFee = round2(finalFee);
  record.requestStatus = 'AWAITING_PAYMENT';
  record.updatedAt = new Date().toISOString();
  record.timeline.push({
    status: 'AWAITING_PAYMENT',
    timestamp: record.updatedAt,
    note: `Final collection fee calculated on backend: ${record.finalFee.toFixed(2)}.`,
    actorName: 'CycleGrid Billing',
  });

  createNotification(
    db,
    record.customerId,
    `Invoice Ready: ${record.requestNumber}`,
    `Final collection fee is ${record.finalFee.toFixed(2)}. Please complete payment to proceed with recycling.`,
    'warning',
    record.id
  );
  saveDb(db);
  res.json({ request: record });
});

// Operator Step 7: Record Sorting & Recycling
app.patch('/api/requests/:id/recycle', requireAuth, requireRole('OPERATOR'), (req: AuthedRequest, res) => {
  const db = loadDb();
  const record = db.requests.find((r) => r.id === req.params.id);
  if (!record) {
    res.status(404).json({ error: 'Request not found.' });
    return;
  }
  if (record.operatorId !== req.auth!.userId) {
    res.status(403).json({ error: 'This request is not assigned to you.' });
    return;
  }
  if (record.paymentStatus !== 'PAID' || !['PAID', 'COMPLETED'].includes(record.requestStatus)) {
    res.status(400).json({ error: 'Recycling can only be recorded after payment is verified as PAID.' });
    return;
  }

  const schema = z.object({
    categoryId: z.string().min(1),
    recyclableWeightKg: z.coerce.number().min(0, 'Recyclable weight cannot be negative'),
    nonRecyclableWeightKg: z.coerce.number().min(0, 'Non-recyclable weight cannot be negative'),
    recyclingCenterId: z.string().optional().nullable(),
    processingNotes: z.string().trim().max(300).optional(),
    processingStatus: z.enum(['PENDING', 'PROCESSED']).default('PROCESSED'),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid recycling entry.' });
    return;
  }

  const item = record.items.find((i) => i.categoryId === parsed.data.categoryId);
  if (!item || typeof item.actualWeightKg !== 'number') {
    res.status(404).json({ error: 'Waste category item not found in this request.' });
    return;
  }

  const sum = round2(parsed.data.recyclableWeightKg + parsed.data.nonRecyclableWeightKg);
  if (Math.abs(sum - item.actualWeightKg) > 0.01) {
    res.status(400).json({
      error: `Recyclable (${parsed.data.recyclableWeightKg} kg) + Non-recyclable (${parsed.data.nonRecyclableWeightKg} kg) must equal actual collected weight (${item.actualWeightKg} kg).`,
    });
    return;
  }

  let centerName: string | undefined;
  let centerId: string | undefined;
  if (parsed.data.recyclingCenterId) {
    const center = db.recyclingCenters.find((c) => c.id === parsed.data.recyclingCenterId && c.active);
    if (!center) {
      res.status(400).json({ error: 'Selected recycling center is inactive or invalid.' });
      return;
    }
    centerId = center.id;
    centerName = center.name;
  }

  item.recyclableWeightKg = round2(parsed.data.recyclableWeightKg);
  item.nonRecyclableWeightKg = round2(parsed.data.nonRecyclableWeightKg);
  item.recyclingCenterId = centerId;
  item.recyclingCenterName = centerName;
  item.processingNotes = parsed.data.processingNotes ?? '';
  item.processingStatus = parsed.data.processingStatus;

  record.updatedAt = new Date().toISOString();
  saveDb(db);
  res.json({ request: record });
});

// Operator Step 8: Mark Request Completed
app.patch('/api/requests/:id/complete', requireAuth, requireRole('OPERATOR'), (req: AuthedRequest, res) => {
  const db = loadDb();
  const record = db.requests.find((r) => r.id === req.params.id);
  if (!record) {
    res.status(404).json({ error: 'Request not found.' });
    return;
  }
  if (record.operatorId !== req.auth!.userId) {
    res.status(403).json({ error: 'This request is not assigned to you.' });
    return;
  }
  if (record.requestStatus !== 'PAID' || record.paymentStatus !== 'PAID') {
    res.status(400).json({ error: 'Request must be paid before marking as completed.' });
    return;
  }
  const allProcessed = record.items.every((i) => i.processingStatus === 'PROCESSED');
  if (!allProcessed) {
    res.status(400).json({ error: 'Mark every waste category as PROCESSED before completing the request.' });
    return;
  }

  record.requestStatus = 'COMPLETED';
  record.updatedAt = new Date().toISOString();
  record.timeline.push({
    status: 'COMPLETED',
    timestamp: record.updatedAt,
    note: 'All collected categories sorted and recycled.',
    actorName: record.operatorName ?? 'Operator',
  });

  createNotification(
    db,
    record.customerId,
    `Recycling Complete: ${record.requestNumber}`,
    'Your recycling summary is now available in your request details.',
    'success',
    record.id
  );
  notifyAllAdmins(
    db,
    `Request ${record.requestNumber} Completed`,
    `Sorting and recycling finalized by ${record.operatorName}.`,
    'success',
    record.id
  );
  saveDb(db);
  res.json({ request: record });
});

// ==========================================
// 7. PAYMENTS (SERVER-VERIFIED & IDEMPOTENT)
// ==========================================

// ==================== Payment Session & Verification Routes ====================
app.get('/api/payments', requireAuth, (req: AuthedRequest, res) => {
  const db = loadDb();
  let list = [...db.payments];
  if (req.auth!.role === 'CUSTOMER') {
    list = list.filter((p) => p.customerId === req.auth!.userId);
  } else if (req.auth!.role !== 'ADMIN') {
    res.status(403).json({ error: 'Access denied to payment records.' });
    return;
  }
  list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  res.json({ payments: list });
});

app.post('/api/payments/create-session', requireAuth, requireRole('CUSTOMER'), async (req: AuthedRequest, res) => {
  const db = loadDb();
  const requestId = String(req.body?.requestId ?? '').trim();
  const method = String(req.body?.method ?? 'Card').trim().slice(0, 40);

  const record = db.requests.find((r) => r.id === requestId);
  if (!record) {
    res.status(404).json({ error: 'Collection request not found.' });
    return;
  }
  if (record.customerId !== req.auth!.userId) {
    res.status(403).json({ error: 'You can only pay for your own requests.' });
    return;
  }
  if (record.paymentStatus === 'PAID' || record.requestStatus === 'PAID' || record.requestStatus === 'COMPLETED') {
    res.status(409).json({ error: 'This collection request has already been paid.' });
    return;
  }
  if (record.requestStatus !== 'AWAITING_PAYMENT' || typeof record.finalFee !== 'number' || record.finalFee <= 0) {
    res.status(400).json({ error: 'Final fee is not ready for payment yet.' });
    return;
  }

  const existingPaid = db.payments.find((p) => p.requestId === record.id && p.status === 'PAID');
  if (existingPaid) {
    res.status(409).json({ error: 'A verified successful payment already exists for this request.' });
    return;
  }

  const transactionId = `TXN-${new Date().getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;
  const stripeKey = process.env.STRIPE_SECRET_KEY?.trim();

  // Live Stripe Checkout Session when STRIPE_SECRET_KEY is configured
  if (stripeKey) {
    try {
      const origin = process.env.FRONTEND_ORIGIN?.trim() || process.env.APP_URL?.trim() || `${req.protocol}://${req.get('host')}`;
      const amountCents = Math.round(round2(record.finalFee) * 100);
      const body = new URLSearchParams({
        mode: 'payment',
        success_url: `${origin}/dashboard/payments/result?session_id={CHECKOUT_SESSION_ID}&status=success`,
        cancel_url: `${origin}/dashboard/payments/result?request_id=${encodeURIComponent(record.id)}&status=cancelled`,
        'line_items[0][price_data][currency]': 'bdt',
        'line_items[0][price_data][unit_amount]': String(amountCents),
        'line_items[0][price_data][product_data][name]': `CycleGrid Pickup ${record.requestNumber}`,
        'line_items[0][quantity]': '1',
        'metadata[requestId]': record.id,
        'metadata[transactionId]': transactionId,
      });

      const stripeRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${stripeKey}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      });
      const stripeJson = (await stripeRes.json()) as { id?: string; url?: string; error?: { message?: string } };
      if (!stripeRes.ok || !stripeJson.id || !stripeJson.url) {
        res.status(502).json({ error: stripeJson.error?.message ?? 'Unable to initiate Stripe checkout.' });
        return;
      }

      const payment = {
        id: generateId('pay'),
        requestId: record.id,
        requestNumber: record.requestNumber,
        customerId: record.customerId,
        customerName: record.customerName,
        amount: round2(record.finalFee),
        currency: 'BDT',
        method,
        gateway: 'Stripe Checkout',
        sessionId: stripeJson.id,
        transactionId,
        status: 'PENDING' as const,
        createdAt: new Date().toISOString(),
      };
      db.payments.unshift(payment);
      record.paymentStatus = 'PENDING';
      record.updatedAt = payment.createdAt;
      saveDb(db);

      res.status(201).json({
        session: {
          paymentId: payment.id,
          sessionId: payment.sessionId,
          transactionId: payment.transactionId,
          amount: payment.amount,
          currency: payment.currency,
          gateway: payment.gateway,
          requestNumber: record.requestNumber,
          checkoutUrl: stripeJson.url,
          verificationSignature: signPaymentToken(payment.sessionId, payment.transactionId, payment.amount),
        },
      });
      return;
    } catch {
      res.status(502).json({ error: 'Failed to reach Stripe payment gateway.' });
      return;
    }
  }

  res.status(503).json({ error: 'Online payment is not configured. Set STRIPE_SECRET_KEY on the server.' });
});

app.post('/api/payments/cancel', requireAuth, requireRole('CUSTOMER'), (req: AuthedRequest, res) => {
  const db = loadDb();
  const record = db.requests.find((r) => r.id === req.body?.requestId && r.customerId === req.auth!.userId);
  if (!record || record.paymentStatus !== 'PENDING') {
    res.json({ ok: true });
    return;
  }
  for (const payment of db.payments) {
    if (payment.requestId === record.id && payment.status === 'PENDING') {
      payment.status = 'FAILED';
      payment.failureReason = 'Checkout cancelled by customer.';
    }
  }
  record.paymentStatus = 'FAILED';
  saveDb(db);
  res.json({ ok: true });
});

app.post('/api/payments/verify-stripe', requireAuth, requireRole('CUSTOMER'), async (req: AuthedRequest, res) => {
  const stripeKey = process.env.STRIPE_SECRET_KEY?.trim();
  const sessionId = String(req.body?.sessionId ?? '').trim();
  if (!stripeKey || !sessionId) {
    res.status(400).json({ error: 'Stripe session verification is unavailable.' });
    return;
  }

  const db = loadDb();
  const payment = db.payments.find((p) => p.sessionId === sessionId);
  if (!payment || payment.customerId !== req.auth!.userId) {
    res.status(404).json({ error: 'Payment session not found.' });
    return;
  }
  if (payment.status === 'PAID') {
    const existingReq = db.requests.find((r) => r.id === payment.requestId);
    res.json({ payment, request: existingReq });
    return;
  }

  try {
    const stripeRes = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
      headers: { Authorization: `Bearer ${stripeKey}` },
    });
    const sessionData = (await stripeRes.json()) as { payment_status?: string; amount_total?: number };
    const record = db.requests.find((r) => r.id === payment.requestId);
    if (!record) {
      res.status(404).json({ error: 'Linked collection request not found.' });
      return;
    }

    const expectedCents = Math.round(payment.amount * 100);
    if (stripeRes.ok && sessionData.payment_status === 'paid' && sessionData.amount_total === expectedCents) {
      const now = new Date().toISOString();
      payment.status = 'PAID';
      payment.verifiedAt = now;
      record.paymentStatus = 'PAID';
      record.requestStatus = 'PAID';
      record.updatedAt = now;
      record.timeline.push({
        status: 'PAID',
        timestamp: now,
        note: `Stripe payment verified (${payment.transactionId}).`,
        actorName: record.customerName,
      });
      createNotification(db, record.customerId, `Payment Confirmed: ${record.requestNumber}`, `Transaction ${payment.transactionId} verified.`, 'success', record.id);
      if (record.operatorId) {
        createNotification(db, record.operatorId, `Ready to Recycle: ${record.requestNumber}`, 'Payment verified. You can record sorting and recycling weights.', 'success', record.id);
      }
      notifyAllAdmins(db, `Payment Received: ${record.requestNumber}`, `${payment.amount.toFixed(2)} verified via Stripe.`, 'success', record.id);
      saveDb(db);
      res.json({ payment, request: record });
      return;
    }

    payment.status = 'FAILED';
    payment.failureReason = 'Stripe session was not paid.';
    record.paymentStatus = 'FAILED';
    saveDb(db);
    res.status(400).json({ error: 'Payment could not be verified as paid.' });
  } catch {
    res.status(502).json({ error: 'Unable to verify Stripe payment status.' });
  }
});

// ==========================================
// 8. GEMINI AI RECYCLING ASSISTANT
// ==========================================

// ==================== Gemini Recycling AI Assistant ====================
app.post('/api/ai/chat', async (req, res) => {
  const ai = getGeminiClient();
  if (!ai) {
    res.status(503).json({
      error: 'The AI recycling assistant is unavailable because GEMINI_API_KEY is not configured in Settings > Secrets.',
    });
    return;
  }

  const schema = z.object({
    messages: z
      .array(
        z.object({
          role: z.enum(['user', 'assistant']),
          text: z.string().trim().min(1).max(2000),
        })
      )
      .min(1)
      .max(20),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Enter a valid message for the assistant.' });
    return;
  }

  const db = loadDb();
  const activeCategories = db.categories.filter((c) => c.active);
  const categorySummary = activeCategories
    .map((c) => `- ${c.name} (${c.pricePerKg.toFixed(2)} per kg): ${c.description} Examples: ${c.examples.join(', ')}`)
    .join('\n');

  const systemInstruction = `You are the CycleGrid Waste Management & Recycling Assistant.
Your job is to help households and businesses understand recycling, sort materials correctly, choose suitable waste categories, and walk through the CycleGrid pickup request process.

Active Waste Categories currently accepted by CycleGrid:
${categorySummary}

CycleGrid Pickup Process:
1. Customer submits a collection request choosing active waste categories, estimated weights, address, active service area, and preferred date/time.
2. Admin reviews, approves, and assigns an active Operator.
3. Operator schedules the pickup, collects the waste, and records actual weights.
4. Backend calculates the final collection fee using saved unit prices.
5. Customer pays the verified invoice, and the Operator records recyclable vs. non-recyclable sorting and completes the request.

Strict rules:
- Answer in under 80 words.
- Be concise, practical, clear, and well-structured using short plain paragraphs or brief bullet lists.
- Never invent or claim access to personal collection records, payment histories, invoice numbers, or live platform statistics.
- If a user asks about their specific request status or payment, explain how to check "My Collection Requests" or "Payment History" inside their Customer Dashboard.`;

  const conversationInput = parsed.data.messages.slice(-5).map((m) => ({
    type: m.role === 'user' ? ('user_input' as const) : ('model_output' as const),
    content: [{ type: 'text' as const, text: m.text }],
  }));

  try {
    const stream = await ai.interactions.create({
      model: process.env.GEMINI_MODEL?.trim() || 'gemini-3.8-flash',
      input: conversationInput,
      system_instruction: systemInstruction,
      store: false,
      generation_config: { thinking_level: 'minimal' },
      stream: true,
    });

    for await (const event of stream) {
      if (event.event_type === 'step.delta' && event.delta.type === 'text') {
        if (!res.headersSent) res.type('text/plain; charset=utf-8');
        res.write(event.delta.text);
      }
    }
    if (!res.headersSent) {
      res.status(502).json({ error: 'Received an empty response from the assistant. Please try again.' });
      return;
    }
    res.end();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unable to reach AI assistant.';
    console.error('AI chat error:', message);
    if (res.headersSent) {
      res.end();
      return;
    }
    if (message.includes('API_KEY_INVALID') || message.includes('PERMISSION_DENIED')) {
      res.status(502).json({ error: 'Invalid Gemini API key. Please check Settings > Secrets.' });
      return;
    }
    if (message.includes('RESOURCE_EXHAUSTED') || message.includes('429')) {
      res.status(429).json({ error: 'AI assistant rate limit reached. Please wait a moment and try again.' });
      return;
    }
    res.status(502).json({ error: 'Unable to get a response from the AI assistant right now. Please try again.' });
  }
});

// ==================== Backend Health Check & Startup ====================
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'cyclegrid-backend' });
});

/**
 * Initializes MongoDB (or local JSON fallback) and mounts Better Auth routes.
 * Exported so the unified root preview server can reuse this exact backend
 * without duplicating any API code.
 */
export async function initBackend() {
  await initDatabase();
  if (!mountBetterAuth(app)) throw new Error('Set MONGODB_URI and BETTER_AUTH_SECRET in backend/.env');
}

export { app, PORT };

/** Starts standalone Express API server when executed directly. */
async function startServer() {
  await initBackend();

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`CycleGrid API backend listening on http://localhost:${PORT}`);
  });
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  startServer();
}