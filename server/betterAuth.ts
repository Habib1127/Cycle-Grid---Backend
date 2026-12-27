/**
 * Better Auth Integration (MongoDB Adapter + JWT + Bearer)
 * --------------------------------------------------------
 * Mounts Better Auth at /api/better-auth/* when MongoDB and BETTER_AUTH_SECRET
 * are configured. Supports email/password and optional Google OAuth sign-in.
 */

import mongoose from 'mongoose';
import { betterAuth } from 'better-auth';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { jwt } from 'better-auth/plugins/jwt';
import { bearer } from 'better-auth/plugins/bearer';
import { toNodeHandler } from 'better-auth/node';
import type { Express } from 'express';
import type { Db, MongoClient } from 'mongodb';
import { isMongoConnected } from './mongo';
import { hashPassword, verifyPassword } from './auth';

let authInstance: any = null;

export function isBetterAuthConfigured(): boolean {
  return Boolean(
    isMongoConnected() &&
      process.env.BETTER_AUTH_SECRET?.trim() &&
      process.env.BETTER_AUTH_SECRET.trim().length >= 16
  );
}

export function mountBetterAuth(app: Express): boolean {
  if (!isBetterAuthConfigured()) {
    return false;
  }

  const client = mongoose.connection.getClient() as unknown as MongoClient;
  const db = mongoose.connection.db as unknown as Db;
  if (!client || !db) {
    return false;
  }

  const googleId = process.env.GOOGLE_CLIENT_ID?.trim();
  const googleSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const appUrl = process.env.FRONTEND_ORIGIN?.trim() || process.env.APP_URL?.trim() || 'http://localhost:3000';
  const frontendOrigin = process.env.FRONTEND_ORIGIN?.trim();

  const instance = betterAuth({
    database: mongodbAdapter(db, { client, transaction: false }),
    secret: process.env.BETTER_AUTH_SECRET!.trim(),
    baseURL: appUrl,
    basePath: '/api/better-auth',
    trustedOrigins: [appUrl, ...(frontendOrigin ? [frontendOrigin] : []), 'http://localhost:3001'],
    account: { accountLinking: { enabled: true, trustedProviders: ['google'], requireLocalEmailVerified: false } },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 6,
      password: {
        hash: async (password: string) => hashPassword(password),
        verify: async ({ hash, password }: { hash: string; password: string }) => verifyPassword(password, hash),
      },
    },
    ...(googleId && googleSecret
      ? {
          socialProviders: {
            google: {
              clientId: googleId,
              clientSecret: googleSecret,
              disableImplicitSignUp: true,
            },
          },
        }
      : {}),
    user: {
      additionalFields: {
        role: {
          type: 'string',
          required: false,
          defaultValue: 'CUSTOMER',
          input: false,
        },
        phone: {
          type: 'string',
          required: false,
          defaultValue: '',
        },
        address: {
          type: 'string',
          required: false,
          defaultValue: '',
        },
        active: {
          type: 'boolean',
          required: false,
          defaultValue: true,
          input: false,
        },
      },
    },
    plugins: [jwt({ jwt: { expirationTime: '12h' } }), bearer()],
  });

  authInstance = instance;
  app.all('/api/better-auth/*', toNodeHandler(instance));
  console.log('[Better Auth] Mounted with MongoDB adapter + JWT + Bearer plugins at /api/better-auth/*');
  return true;
}

export function getBetterAuth() {
  return authInstance;
}

export async function issueToken(
  user: { name: string; email: string; passwordHash: string },
  password: string
): Promise<string> {
  const ctx = await authInstance.$context;
  const found = await ctx.internalAdapter.findUserByEmail(user.email, { includeAccounts: true });
  const authUser = found?.user ?? (await ctx.internalAdapter.createUser({ name: user.name, email: user.email, emailVerified: false }));
  if (found?.accounts.some((a: { providerId: string }) => a.providerId === 'credential')) {
    await ctx.internalAdapter.updatePassword(authUser.id, user.passwordHash);
  } else {
    await ctx.internalAdapter.linkAccount({ userId: authUser.id, providerId: 'credential', accountId: authUser.id, password: user.passwordHash });
  }
  const session = await authInstance.api.signInEmail({ body: { email: user.email, password } });
  const result = await authInstance.api.getToken({ headers: new Headers({ authorization: `Bearer ${session.token}` }) });
  return result.token;
}

export async function verifyToken(token: string): Promise<{ email: string; name: string; emailVerified: boolean } | null> {
  if (!authInstance) return null;
  const result = await authInstance.api.verifyJWT({ body: { token } });
  return result?.payload ?? null;
}