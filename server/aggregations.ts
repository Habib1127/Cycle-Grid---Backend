/**
 * In-Memory Analytics Aggregations
 * --------------------------------
 * Computes dashboard KPIs, monthly trends, category splits, area stats,
 * and recycling center performance when running on the local JSON fallback.
 */

import type {
  AdminAnalytics,
  CustomerAnalytics,
  OperatorAnalytics,
} from '../src/types';
import type { DatabaseSchema } from './db';

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function getLastSixMonths(): Array<{ key: string; label: string }> {
  const out: Array<{ key: string; label: string }> = [];
  const now = new Date();
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    out.push({ key, label: `${MONTH_LABELS[d.getMonth()]}` });
  }
  return out;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function computePublicStats(db: DatabaseSchema) {
  let totalCollectedKg = 0;
  let totalRecycledKg = 0;
  let completedPickups = 0;

  for (const req of db.requests) {
    if (req.requestStatus === 'COMPLETED') completedPickups += 1;
    for (const item of req.items) {
      if (typeof item.actualWeightKg === 'number') totalCollectedKg += item.actualWeightKg;
      if (typeof item.recyclableWeightKg === 'number') totalRecycledKg += item.recyclableWeightKg;
    }
  }

  const diversionRate = totalCollectedKg > 0 ? Math.round((totalRecycledKg / totalCollectedKg) * 100) : 0;

  return {
    totalCollectedKg: round2(totalCollectedKg),
    totalRecycledKg: round2(totalRecycledKg),
    completedPickups,
    activeCategories: db.categories.filter((c) => c.active).length,
    activeAreas: db.areas.filter((a) => a.active).length,
    recyclingCenters: db.recyclingCenters.filter((c) => c.active).length,
    diversionRate,
  };
}

export function computeAdminAnalytics(db: DatabaseSchema): AdminAnalytics {
  const totalCustomers = db.users.filter((u) => u.role === 'CUSTOMER').length;
  const totalOperators = db.users.filter((u) => u.role === 'OPERATOR' && !u.isHistoricalOnly).length;
  const totalRequests = db.requests.length;
  const pendingRequests = db.requests.filter((r) => r.requestStatus === 'REQUESTED').length;
  const scheduledPickups = db.requests.filter((r) => r.requestStatus === 'SCHEDULED').length;
  const completedRequests = db.requests.filter((r) => r.requestStatus === 'COMPLETED').length;

  let totalWasteCollectedKg = 0;
  let totalRecycledWasteKg = 0;
  let totalNonRecycledWasteKg = 0;

  const categoryMap = new Map<string, { name: string; weightKg: number; recyclableKg: number }>();
  const statusMap = new Map<string, number>();
  const areaMap = new Map<string, { area: string; requests: number; weightKg: number; revenue: number }>();
  const centerMap = new Map<string, { center: string; city: string; processedKg: number; recyclableKg: number }>();

  for (const center of db.recyclingCenters) {
    centerMap.set(center.id, { center: center.name, city: center.city, processedKg: 0, recyclableKg: 0 });
  }

  const months = getLastSixMonths();
  const monthlyReqMap = new Map<string, { month: string; requests: number; collectedKg: number }>();
  const monthlyRevMap = new Map<string, { month: string; revenue: number }>();
  for (const m of months) {
    monthlyReqMap.set(m.key, { month: m.label, requests: 0, collectedKg: 0 });
    monthlyRevMap.set(m.key, { month: m.label, revenue: 0 });
  }

  for (const req of db.requests) {
    statusMap.set(req.requestStatus, (statusMap.get(req.requestStatus) ?? 0) + 1);
    const monthKey = req.createdAt.slice(0, 7);
    const mReq = monthlyReqMap.get(monthKey);
    if (mReq) mReq.requests += 1;

    let reqWeight = 0;
    for (const item of req.items) {
      const actual = typeof item.actualWeightKg === 'number' ? item.actualWeightKg : 0;
      const recycled = typeof item.recyclableWeightKg === 'number' ? item.recyclableWeightKg : 0;
      const nonRecycled = typeof item.nonRecyclableWeightKg === 'number' ? item.nonRecyclableWeightKg : 0;

      totalWasteCollectedKg += actual;
      totalRecycledWasteKg += recycled;
      totalNonRecycledWasteKg += nonRecycled;
      reqWeight += actual;

      if (mReq) mReq.collectedKg += actual;

      const catEntry = categoryMap.get(item.categoryName) ?? {
        name: item.categoryName,
        weightKg: 0,
        recyclableKg: 0,
      };
      catEntry.weightKg += actual;
      catEntry.recyclableKg += recycled;
      categoryMap.set(item.categoryName, catEntry);

      if (item.recyclingCenterId) {
        const ctr = centerMap.get(item.recyclingCenterId) ?? {
          center: item.recyclingCenterName ?? 'Recycling Facility',
          city: 'Metro',
          processedKg: 0,
          recyclableKg: 0,
        };
        ctr.processedKg += recycled + nonRecycled;
        ctr.recyclableKg += recycled;
        centerMap.set(item.recyclingCenterId, ctr);
      }
    }

    const areaEntry = areaMap.get(req.areaName) ?? { area: req.areaName, requests: 0, weightKg: 0, revenue: 0 };
    areaEntry.requests += 1;
    areaEntry.weightKg += reqWeight;
    if (req.paymentStatus === 'PAID' && typeof req.finalFee === 'number') {
      areaEntry.revenue += req.finalFee;
    }
    areaMap.set(req.areaName, areaEntry);
  }

  let totalRevenue = 0;
  for (const pay of db.payments) {
    if (pay.status === 'PAID') {
      totalRevenue += pay.amount;
      const monthKey = (pay.verifiedAt ?? pay.createdAt).slice(0, 7);
      const mRev = monthlyRevMap.get(monthKey);
      if (mRev) mRev.revenue += pay.amount;
    }
  }

  return {
    summary: {
      totalCustomers,
      totalOperators,
      totalRequests,
      pendingRequests,
      scheduledPickups,
      completedRequests,
      totalWasteCollectedKg: round2(totalWasteCollectedKg),
      totalRecycledWasteKg: round2(totalRecycledWasteKg),
      totalNonRecycledWasteKg: round2(totalNonRecycledWasteKg),
      totalRevenue: round2(totalRevenue),
    },
    monthlyRequests: Array.from(monthlyReqMap.values()).map((r) => ({
      ...r,
      collectedKg: round2(r.collectedKg),
    })),
    monthlyRevenue: Array.from(monthlyRevMap.values()).map((r) => ({
      ...r,
      revenue: round2(r.revenue),
    })),
    categoryDistribution: Array.from(categoryMap.values())
      .map((c) => ({
        name: c.name.split(' ')[0],
        weightKg: round2(c.weightKg),
        recyclableKg: round2(c.recyclableKg),
      }))
      .sort((a, b) => b.weightKg - a.weightKg),
    recycledSplit: [
      { name: 'Recycled', value: round2(totalRecycledWasteKg) },
      { name: 'Non-Recycled', value: round2(totalNonRecycledWasteKg) },
    ],
    statusDistribution: Array.from(statusMap.entries()).map(([status, count]) => ({
      status: status.replace('_', ' '),
      count,
    })),
    areaStats: Array.from(areaMap.values())
      .map((a) => ({ ...a, weightKg: round2(a.weightKg), revenue: round2(a.revenue) }))
      .sort((a, b) => b.requests - a.requests),
    centerPerformance: Array.from(centerMap.values()).map((c) => ({
      ...c,
      processedKg: round2(c.processedKg),
      recyclableKg: round2(c.recyclableKg),
      rate: c.processedKg > 0 ? Math.round((c.recyclableKg / c.processedKg) * 100) : 0,
    })),
  };
}

export function computeOperatorAnalytics(db: DatabaseSchema, operatorId: string): OperatorAnalytics {
  const assigned = db.requests.filter((r) => r.operatorId === operatorId);
  const months = getLastSixMonths();
  const monthlyMap = new Map<string, { month: string; count: number; weightKg: number }>();
  for (const m of months) {
    monthlyMap.set(m.key, { month: m.label, count: 0, weightKg: 0 });
  }

  let totalCollectedWeightKg = 0;
  let totalRecycledWeightKg = 0;
  const catMap = new Map<string, number>();
  const statusMap = new Map<string, number>();

  for (const req of assigned) {
    statusMap.set(req.requestStatus, (statusMap.get(req.requestStatus) ?? 0) + 1);
    const mKey = (req.collectedDate ?? req.createdAt).slice(0, 7);
    const mEntry = monthlyMap.get(mKey);
    if (mEntry) mEntry.count += 1;

    for (const item of req.items) {
      const w = typeof item.actualWeightKg === 'number' ? item.actualWeightKg : 0;
      const r = typeof item.recyclableWeightKg === 'number' ? item.recyclableWeightKg : 0;
      totalCollectedWeightKg += w;
      totalRecycledWeightKg += r;
      if (mEntry) mEntry.weightKg += w;
      const shortName = item.categoryName.split(' ')[0];
      catMap.set(shortName, (catMap.get(shortName) ?? 0) + w);
    }
  }

  return {
    summary: {
      totalAssigned: assigned.length,
      newAssigned: assigned.filter((r) => r.requestStatus === 'APPROVED').length,
      scheduledPickups: assigned.filter((r) => r.requestStatus === 'SCHEDULED').length,
      collectedRequests: assigned.filter((r) =>
        ['COLLECTED', 'AWAITING_PAYMENT', 'PAID'].includes(r.requestStatus)
      ).length,
      completedRequests: assigned.filter((r) => r.requestStatus === 'COMPLETED').length,
      totalCollectedWeightKg: round2(totalCollectedWeightKg),
      totalRecycledWeightKg: round2(totalRecycledWeightKg),
    },
    monthlyCollections: Array.from(monthlyMap.values()).map((x) => ({
      ...x,
      weightKg: round2(x.weightKg),
    })),
    categoryDistribution: Array.from(catMap.entries()).map(([name, weightKg]) => ({
      name,
      weightKg: round2(weightKg),
    })),
    statusBreakdown: Array.from(statusMap.entries()).map(([status, count]) => ({
      status: status.replace('_', ' '),
      count,
    })),
  };
}

export function computeCustomerAnalytics(db: DatabaseSchema, customerId: string): CustomerAnalytics {
  const mine = db.requests
    .filter((r) => r.customerId === customerId)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  let totalWasteCollectedKg = 0;
  let totalRecycledKg = 0;
  const statusMap = new Map<string, number>();

  for (const req of mine) {
    statusMap.set(req.requestStatus, (statusMap.get(req.requestStatus) ?? 0) + 1);
    for (const item of req.items) {
      if (typeof item.actualWeightKg === 'number') totalWasteCollectedKg += item.actualWeightKg;
      if (typeof item.recyclableWeightKg === 'number') totalRecycledKg += item.recyclableWeightKg;
    }
  }

  const totalAmountPaid = db.payments
    .filter((p) => p.customerId === customerId && p.status === 'PAID')
    .reduce((acc, p) => acc + p.amount, 0);

  return {
    summary: {
      totalRequests: mine.length,
      pendingRequests: mine.filter((r) => r.requestStatus === 'REQUESTED').length,
      scheduledPickups: mine.filter((r) => ['APPROVED', 'SCHEDULED'].includes(r.requestStatus)).length,
      completedCollections: mine.filter((r) => r.requestStatus === 'COMPLETED').length,
      totalWasteCollectedKg: round2(totalWasteCollectedKg),
      totalRecycledKg: round2(totalRecycledKg),
      totalAmountPaid: round2(totalAmountPaid),
    },
    statusOverview: Array.from(statusMap.entries()).map(([status, count]) => ({
      status: status.replace('_', ' '),
      count,
    })),
    recentRequests: mine.slice(0, 5),
  };
}
