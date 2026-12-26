/**
 * MongoDB Aggregation Pipelines
 * -----------------------------
 * Native Mongoose aggregation pipelines powering Admin and Operator dashboard
 * charts, revenue totals, recycled vs. non-recycled splits, and area stats.
 */

import type { AdminAnalytics } from '../src/types';
import {
  CollectionRequestModel,
  PaymentModel,
  UserModel,
} from './models';

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function buildLastMonths(count = 6) {
  const result: Array<{ key: string; label: string }> = [];
  const now = new Date();
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    result.push({ key, label: MONTH_LABELS[d.getMonth()] });
  }
  return result;
}

function round2(n: number): number {
  return Math.round((n || 0) * 100) / 100;
}

// Challenge 3: Real MongoDB Aggregation Pipelines executed directly via Mongoose
export async function computeAdminAnalyticsMongo(): Promise<AdminAnalytics> {
  const [
    totalCustomers,
    totalOperators,
    summaryAgg,
    monthlyReqAgg,
    monthlyRevAgg,
    categoryAgg,
    statusAgg,
    areaAgg,
    centerAgg,
    paidRevAgg,
  ] = await Promise.all([
    UserModel.countDocuments({ role: 'CUSTOMER', isHistoricalOnly: { $ne: true } }),
    UserModel.countDocuments({ role: 'OPERATOR', isHistoricalOnly: { $ne: true } }),

    CollectionRequestModel.aggregate([
      {
        $group: {
          _id: null,
          totalRequests: { $sum: 1 },
          pendingRequests: { $sum: { $cond: [{ $eq: ['$requestStatus', 'REQUESTED'] }, 1, 0] } },
          scheduledPickups: { $sum: { $cond: [{ $eq: ['$requestStatus', 'SCHEDULED'] }, 1, 0] } },
          completedRequests: { $sum: { $cond: [{ $eq: ['$requestStatus', 'COMPLETED'] }, 1, 0] } },
          totalWasteCollectedKg: { $sum: { $sum: '$items.actualWeightKg' } },
          totalRecycledWasteKg: { $sum: { $sum: '$items.recyclableWeightKg' } },
          totalNonRecycledWasteKg: { $sum: { $sum: '$items.nonRecyclableWeightKg' } },
        },
      },
    ]),

    CollectionRequestModel.aggregate([
      {
        $project: {
          month: { $substrBytes: ['$createdAt', 0, 7] },
          collectedKg: { $sum: '$items.actualWeightKg' },
        },
      },
      {
        $group: {
          _id: '$month',
          requests: { $sum: 1 },
          collectedKg: { $sum: '$collectedKg' },
        },
      },
    ]),

    PaymentModel.aggregate([
      { $match: { status: 'PAID' } },
      {
        $project: {
          month: { $substrBytes: [{ $ifNull: ['$verifiedAt', '$createdAt'] }, 0, 7] },
          amount: 1,
        },
      },
      { $group: { _id: '$month', revenue: { $sum: '$amount' } } },
    ]),

    CollectionRequestModel.aggregate([
      { $unwind: '$items' },
      { $match: { 'items.actualWeightKg': { $gt: 0 } } },
      {
        $group: {
          _id: '$items.categoryName',
          weightKg: { $sum: '$items.actualWeightKg' },
          recyclableKg: { $sum: { $ifNull: ['$items.recyclableWeightKg', 0] } },
        },
      },
      { $project: { _id: 0, name: '$_id', weightKg: 1, recyclableKg: 1 } },
      { $sort: { weightKg: -1 } },
    ]),

    CollectionRequestModel.aggregate([
      { $group: { _id: '$requestStatus', count: { $sum: 1 } } },
      { $project: { _id: 0, status: '$_id', count: 1 } },
      { $sort: { count: -1 } },
    ]),

    CollectionRequestModel.aggregate([
      {
        $group: {
          _id: '$areaName',
          requests: { $sum: 1 },
          weightKg: { $sum: { $sum: '$items.actualWeightKg' } },
          revenue: {
            $sum: {
              $cond: [{ $eq: ['$paymentStatus', 'PAID'] }, { $ifNull: ['$finalFee', 0] }, 0],
            },
          },
        },
      },
      { $project: { _id: 0, area: '$_id', requests: 1, weightKg: 1, revenue: 1 } },
      { $sort: { weightKg: -1 } },
    ]),

    CollectionRequestModel.aggregate([
      { $unwind: '$items' },
      { $match: { 'items.recyclingCenterName': { $exists: true, $ne: null } } },
      {
        $group: {
          _id: '$items.recyclingCenterName',
          processedKg: {
            $sum: {
              $add: [
                { $ifNull: ['$items.recyclableWeightKg', 0] },
                { $ifNull: ['$items.nonRecyclableWeightKg', 0] },
              ],
            },
          },
          recyclableKg: { $sum: { $ifNull: ['$items.recyclableWeightKg', 0] } },
        },
      },
      { $sort: { processedKg: -1 } },
    ]),

    PaymentModel.aggregate([
      { $match: { status: 'PAID' } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]),
  ]);

  const s = summaryAgg[0] ?? {
    totalRequests: 0,
    pendingRequests: 0,
    scheduledPickups: 0,
    completedRequests: 0,
    totalWasteCollectedKg: 0,
    totalRecycledWasteKg: 0,
    totalNonRecycledWasteKg: 0,
  };

  const months = buildLastMonths(6);
  const reqMap = new Map(monthlyReqAgg.map((m: { _id: string; requests: number; collectedKg: number }) => [m._id, m]));
  const revMap = new Map(monthlyRevAgg.map((m: { _id: string; revenue: number }) => [m._id, m.revenue]));

  const monthlyRequests = months.map((m) => {
    const found = reqMap.get(m.key) as { requests: number; collectedKg: number } | undefined;
    return {
      month: m.label,
      requests: found?.requests ?? 0,
      collectedKg: round2(found?.collectedKg ?? 0),
    };
  });

  const monthlyRevenue = months.map((m) => ({
    month: m.label,
    revenue: round2(Number(revMap.get(m.key) ?? 0)),
  }));

  const recycledTotal = round2(s.totalRecycledWasteKg);
  const nonRecycledTotal = round2(s.totalNonRecycledWasteKg);

  return {
    summary: {
      totalCustomers,
      totalOperators,
      totalRequests: s.totalRequests,
      pendingRequests: s.pendingRequests,
      scheduledPickups: s.scheduledPickups,
      completedRequests: s.completedRequests,
      totalWasteCollectedKg: round2(s.totalWasteCollectedKg),
      totalRecycledWasteKg: recycledTotal,
      totalNonRecycledWasteKg: nonRecycledTotal,
      totalRevenue: round2(paidRevAgg[0]?.total ?? 0),
    },
    monthlyRequests,
    monthlyRevenue,
    categoryDistribution: categoryAgg.map((c: { name: string; weightKg: number; recyclableKg: number }) => ({
      name: c.name,
      weightKg: round2(c.weightKg),
      recyclableKg: round2(c.recyclableKg),
    })),
    recycledSplit: [
      { name: 'Recycled', value: recycledTotal },
      { name: 'Non-recycled', value: nonRecycledTotal },
    ],
    statusDistribution: statusAgg,
    areaStats: areaAgg.map((a: { area: string; requests: number; weightKg: number; revenue: number }) => ({
      area: a.area,
      requests: a.requests,
      weightKg: round2(a.weightKg),
      revenue: round2(a.revenue),
    })),
    centerPerformance: centerAgg.map((c: { _id: string; processedKg: number; recyclableKg: number }) => ({
      center: c._id,
      city: 'Active Hub',
      processedKg: round2(c.processedKg),
      recyclableKg: round2(c.recyclableKg),
      rate: c.processedKg > 0 ? Math.round((c.recyclableKg / c.processedKg) * 100) : 0,
    })),
  };
}
