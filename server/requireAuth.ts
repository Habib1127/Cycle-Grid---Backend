import type { Response, NextFunction } from 'express';
import type { AuthedRequest } from './auth';
import { verifyToken } from './betterAuth';
import { generateId, loadDb, saveDb } from './db';

export async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  const payload = header?.startsWith('Bearer ') ? await verifyToken(header.slice(7).trim()).catch(() => null) : null;
  if (!payload) {
    res.status(401).json({ error: 'Authentication required. Please log in.' });
    return;
  }
  const db = loadDb();
  const email = payload.email.toLowerCase();
  let user = db.users.find((u) => u.email.toLowerCase() === email && !u.isHistoricalOnly);
  if (!user && payload.emailVerified) {
    user = { id: generateId('usr'), name: payload.name, email, phone: '', role: 'CUSTOMER', address: '', active: true, createdAt: new Date().toISOString(), passwordHash: '' };
    db.users.push(user);
    saveDb(db);
  }
  if (!user || !user.active) {
    res.status(401).json({ error: 'Account not found or inactive.' });
    return;
  }
  req.auth = { userId: user.id, role: user.role, email: user.email };
  next();
}
