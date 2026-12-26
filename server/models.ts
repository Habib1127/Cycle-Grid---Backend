/**
 * Mongoose Schemas & Data Models
 * ------------------------------
 * Defines MongoDB collections for Users, WasteCategories, ServiceAreas,
 * RecyclingCenters, CollectionRequests, Payments, Notifications, and Counters.
 */

import mongoose, { Schema, type Model } from 'mongoose';
import type {
  AppNotification,
  CollectionRequest,
  PaymentRecord,
  RecyclingCenter,
  RequestCategoryItem,
  ServiceArea,
  StatusEvent,
  WasteCategory,
} from '../src/types';
import type { StoredUser } from './db';

export interface CounterDoc {
  key: string;
  seq: number;
}

const userSchema = new Schema<StoredUser>(
  {
    id: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    phone: { type: String, required: true, trim: true },
    role: { type: String, enum: ['ADMIN', 'OPERATOR', 'CUSTOMER'], required: true, default: 'CUSTOMER', index: true },
    address: { type: String, default: '' },
    avatarUrl: { type: String },
    active: { type: Boolean, default: true, index: true },
    createdAt: { type: String, required: true },
    passwordHash: { type: String, default: '' },
    isHistoricalOnly: { type: Boolean, default: false },
  },
  { versionKey: false, collection: 'users' }
);

const categorySchema = new Schema<WasteCategory>(
  {
    id: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, trim: true },
    description: { type: String, required: true },
    examples: { type: [String], default: [] },
    pricePerKg: { type: Number, required: true, min: 0 },
    imageUrl: { type: String },
    artworkKey: {
      type: String,
      enum: ['plastic', 'paper', 'glass', 'metal', 'ewaste', 'organic', 'textile', 'general'],
      default: 'general',
    },
    active: { type: Boolean, default: true, index: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false, collection: 'waste_categories' }
);

const areaSchema = new Schema<ServiceArea>(
  {
    id: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true, trim: true },
    city: { type: String, required: true, trim: true },
    description: { type: String, required: true },
    active: { type: Boolean, default: true, index: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false, collection: 'service_areas' }
);

const centerSchema = new Schema<RecyclingCenter>(
  {
    id: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true, trim: true },
    city: { type: String, required: true, trim: true },
    address: { type: String, required: true, trim: true },
    acceptedTypes: { type: [String], default: [] },
    active: { type: Boolean, default: true, index: true },
    createdAt: { type: String, required: true },
  },
  { versionKey: false, collection: 'recycling_centers' }
);

const requestItemSchema = new Schema<RequestCategoryItem>(
  {
    categoryId: { type: String, required: true },
    categoryName: { type: String, required: true },
    unitPrice: { type: Number, required: true },
    estimatedWeightKg: { type: Number, required: true },
    description: { type: String },
    imageUrl: { type: String },
    actualWeightKg: { type: Number },
    recyclableWeightKg: { type: Number },
    nonRecyclableWeightKg: { type: Number },
    recyclingCenterId: { type: String },
    recyclingCenterName: { type: String },
    processingNotes: { type: String },
    processingStatus: { type: String, enum: ['PENDING', 'PROCESSED'], default: 'PENDING' },
  },
  { _id: false }
);

const timelineEventSchema = new Schema<StatusEvent>(
  {
    status: { type: String, required: true },
    timestamp: { type: String, required: true },
    note: { type: String, required: true },
    actorName: { type: String, required: true },
  },
  { _id: false }
);

const collectionRequestSchema = new Schema<CollectionRequest>(
  {
    id: { type: String, required: true, unique: true, index: true },
    requestNumber: { type: String, required: true, unique: true, index: true },
    customerId: { type: String, required: true, index: true },
    customerName: { type: String, required: true },
    customerEmail: { type: String, required: true },
    customerPhone: { type: String, required: true },
    operatorId: { type: String, index: true },
    operatorName: { type: String },
    operatorPhone: { type: String },
    items: { type: [requestItemSchema], default: [] },
    pickupAddress: { type: String, required: true },
    areaId: { type: String, required: true, index: true },
    areaName: { type: String, required: true },
    preferredDate: { type: String, required: true, index: true },
    preferredTimeSlot: { type: String, required: true },
    instructions: { type: String },
    scheduledDate: { type: String },
    scheduledTimeSlot: { type: String },
    collectedDate: { type: String },
    proofImageUrl: { type: String },
    collectionNotes: { type: String },
    rejectionReason: { type: String },
    estimatedFee: { type: Number, required: true },
    finalFee: { type: Number },
    requestStatus: {
      type: String,
      enum: [
        'REQUESTED',
        'APPROVED',
        'REJECTED',
        'SCHEDULED',
        'COLLECTED',
        'AWAITING_PAYMENT',
        'PAID',
        'COMPLETED',
        'CANCELLED',
      ],
      required: true,
      default: 'REQUESTED',
      index: true,
    },
    paymentStatus: {
      type: String,
      enum: ['UNPAID', 'PENDING', 'PAID', 'FAILED'],
      required: true,
      default: 'UNPAID',
      index: true,
    },
    timeline: { type: [timelineEventSchema], default: [] },
    createdAt: { type: String, required: true, index: true },
    updatedAt: { type: String, required: true },
  },
  { versionKey: false, collection: 'collection_requests' }
);

const paymentSchema = new Schema<PaymentRecord>(
  {
    id: { type: String, required: true, unique: true, index: true },
    requestId: { type: String, required: true, index: true },
    requestNumber: { type: String, required: true },
    customerId: { type: String, required: true, index: true },
    customerName: { type: String, required: true },
    amount: { type: Number, required: true },
    currency: { type: String, default: 'BDT' },
    method: { type: String, required: true },
    gateway: { type: String, required: true },
    sessionId: { type: String, required: true, unique: true, index: true },
    transactionId: { type: String, required: true, unique: true, index: true },
    status: { type: String, enum: ['UNPAID', 'PENDING', 'PAID', 'FAILED'], required: true, index: true },
    verifiedAt: { type: String },
    failureReason: { type: String },
    createdAt: { type: String, required: true, index: true },
  },
  { versionKey: false, collection: 'payments' }
);

const notificationSchema = new Schema<AppNotification>(
  {
    id: { type: String, required: true, unique: true, index: true },
    userId: { type: String, required: true, index: true },
    title: { type: String, required: true },
    message: { type: String, required: true },
    type: { type: String, enum: ['info', 'success', 'warning', 'error'], default: 'info' },
    requestId: { type: String },
    read: { type: Boolean, default: false, index: true },
    createdAt: { type: String, required: true, index: true },
  },
  { versionKey: false, collection: 'notifications' }
);

const counterSchema = new Schema<CounterDoc>(
  {
    key: { type: String, required: true, unique: true },
    seq: { type: Number, required: true, default: 1000 },
  },
  { versionKey: false, collection: 'counters' }
);

export const UserModel = (mongoose.models.User as Model<StoredUser>) || mongoose.model<StoredUser>('User', userSchema);
export const WasteCategoryModel =
  (mongoose.models.WasteCategory as Model<WasteCategory>) ||
  mongoose.model<WasteCategory>('WasteCategory', categorySchema);
export const ServiceAreaModel =
  (mongoose.models.ServiceArea as Model<ServiceArea>) || mongoose.model<ServiceArea>('ServiceArea', areaSchema);
export const RecyclingCenterModel =
  (mongoose.models.RecyclingCenter as Model<RecyclingCenter>) ||
  mongoose.model<RecyclingCenter>('RecyclingCenter', centerSchema);
export const CollectionRequestModel =
  (mongoose.models.CollectionRequest as Model<CollectionRequest>) ||
  mongoose.model<CollectionRequest>('CollectionRequest', collectionRequestSchema);
export const PaymentModel =
  (mongoose.models.Payment as Model<PaymentRecord>) || mongoose.model<PaymentRecord>('Payment', paymentSchema);
export const NotificationModel =
  (mongoose.models.Notification as Model<AppNotification>) ||
  mongoose.model<AppNotification>('Notification', notificationSchema);
export const CounterModel =
  (mongoose.models.Counter as Model<CounterDoc>) || mongoose.model<CounterDoc>('Counter', counterSchema);
