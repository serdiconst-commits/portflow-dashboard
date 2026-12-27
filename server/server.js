import { driverLocationAccess, validateDriverFix } from './services/driverLocation.js';
import { mountDynamicRoutes } from './services/dynamicRoute.js';
import { dbGet as routeGet, dbRun as routeRun } from './services/dbUtils.js';
import { driverLoadPayload } from '../shared/driverLoadPayload.js';
import { mountPerDiemRoutes, capturePortOutDay, markPerDiemRestored } from './services/perDiem.js';
import { prepareDropPickCreationPay } from '../shared/dropPickPay.js';
import { mountEmptyYardRoutes } from './services/emptyYard.js';
import { prepareDuplicateForSave } from '../shared/duplicateLoads.js';
import { createLoadExtraChargesHandler } from './services/loadExtraCharges.js';
import { saveLoadWithDropDate } from './services/dropDateEdit.js';
import { driverCompletedDisplay } from '../shared/driverCompletedDisplay.js';
import { validateBookingNumber } from './portHoustonBookings.js';
import { formatDocumentDate, formatDocumentAppointment } from '../shared/documentDates.js';
import createDriverAppRoutes from './routes/driverApp.js';
import { startDriverNotifications } from './services/driverNotifications.js';
import { prepareDocumentImage } from './services/documentImage.js';
import { reconcileLoadMoves, movementPickupOrigin } from './loadMovePlan.js';
import { normalizeScac, requirePortHoustonScac, matchesPortHoustonScope, portHoustonDocumentMetadata, isPortHoustonDocumentVisible, portHoustonDocumentScopeColumns } from './portHoustonScope.js';
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import sharp from 'sharp';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
const customerPacketOrder = [
  'Rate Confirmation',
  'BOL',
  'POD',
  'OUT EIR',
  'IN EIR',
  'Lumper Receipt',
  'Scale Ticket',
];
const getMimeTypeFromName = (fileName = '') => {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  return 'application/octet-stream';
};
const normalizePacketCategory = (value = '') =>
  String(value || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ');
const getCompanyLogoUrl = (company = {}) =>
  company.logoPath ? `/api/company-logo/${encodeURIComponent(path.basename(company.logoPath))}` : '';
const portHoustonCredentialKeys = [
  'bayportContainerTracking',
  'bayportAppointmentScheduling',
  'barboursCutContainerTracking',
  'barboursCutAppointmentScheduling',
  'bnsfHouston',
  'upHouston',
];
const parsePortHoustonCredentials = (company = {}) => {
  let parsed = {};
  try {
    parsed = company.portHoustonCredentialsJson ? JSON.parse(company.portHoustonCredentialsJson) : {};
  } catch {
    parsed = {};
  }

  const credentials = portHoustonCredentialKeys.reduce((result, key) => {
    result[key] = {
      username: String(parsed?.[key]?.username || '').trim(),
      password: decrypt(parsed?.[key]?.password || ''),
    };
    return result;
  }, {});

  if (company.portHoustonUsername || company.portHoustonPassword) {
    const legacy = {
      username: company.portHoustonUsername || '',
      password: decrypt(company.portHoustonPassword || ''),
    };
    if (!credentials.bayportContainerTracking.username && !credentials.bayportContainerTracking.password) {
      credentials.bayportContainerTracking = legacy;
    }
    if (!credentials.barboursCutContainerTracking.username && !credentials.barboursCutContainerTracking.password) {
      credentials.barboursCutContainerTracking = legacy;
    }
  }

  return credentials;
};
const getSanitizedPortHoustonCredentials = (company = {}) => {
  const credentials = parsePortHoustonCredentials(company);
  return Object.fromEntries(
    portHoustonCredentialKeys.map((key) => [
      key,
      {
        username: credentials[key]?.username || '',
        configured: Boolean(credentials[key]?.username && credentials[key]?.password),
      },
    ])
  );
};
const defaultPodSettings = {
  showCompanyInfo: false,
  showCustomerInfo: true,
  showPickup: true,
  showDelivery: true,
  showReturn: true,
  showDriverTruck: true,
  showSignatures: true,
};
const parsePodSettings = (company = {}) => {
  try {
    const parsed = company.podSettingsJson ? JSON.parse(company.podSettingsJson) : {};
    return { ...defaultPodSettings, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch {
    return defaultPodSettings;
  }
};
const defaultInvoiceSettings = {
  template: 'modern',
  primaryColor: '#0F2744',
  accentColor: '#1677FF',
  paymentTerms: 'Due upon receipt',
  footerMessage: 'Thank you for your business.',
  showPoNumber: true,
  showReferenceNumber: true,
  showLoadId: true,
  showRouteDetails: true,
  showNotes: true,
};
const normalizeInvoiceColor = (value, fallback) => {
  const color = String(value || '').trim().toUpperCase();
  return /^#[0-9A-F]{6}$/.test(color) ? color : fallback;
};
const normalizeInvoiceSettings = (settings = {}) => {
  const source = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {};
  const allowedTemplates = new Set(['modern', 'classic', 'compact']);
  return {
    template: allowedTemplates.has(source.template) ? source.template : defaultInvoiceSettings.template,
    primaryColor: normalizeInvoiceColor(source.primaryColor, defaultInvoiceSettings.primaryColor),
    accentColor: normalizeInvoiceColor(source.accentColor, defaultInvoiceSettings.accentColor),
    paymentTerms: String(source.paymentTerms ?? defaultInvoiceSettings.paymentTerms).trim().slice(0, 160),
    footerMessage: String(source.footerMessage ?? defaultInvoiceSettings.footerMessage).trim().slice(0, 240),
    showPoNumber: source.showPoNumber !== false,
    showReferenceNumber: source.showReferenceNumber !== false,
    showLoadId: source.showLoadId !== false,
    showRouteDetails: source.showRouteDetails !== false,
    showNotes: source.showNotes !== false,
  };
};
const parseInvoiceSettings = (company = {}) => {
  try {
    return normalizeInvoiceSettings(JSON.parse(company.invoiceSettingsJson || '{}'));
  } catch {
    return { ...defaultInvoiceSettings };
  }
};
const invoicePdfColor = (hex, fallback = '#0F2744') => {
  const normalized = normalizeInvoiceColor(hex, fallback).slice(1);
  return rgb(
    Number.parseInt(normalized.slice(0, 2), 16) / 255,
    Number.parseInt(normalized.slice(2, 4), 16) / 255,
    Number.parseInt(normalized.slice(4, 6), 16) / 255
  );
};
const getCompanyPayload = (company = {}) => ({
  id: company.id,
  name: company.name,
  email: company.email,
  invoiceName: company.invoiceName || company.name || '',
  invoiceAddress: company.invoiceAddress || '',
  settlementCompanyName: company.settlementCompanyName || company.invoiceName || company.name || '',
  invoiceSettings: parseInvoiceSettings(company),
  podSettings: parsePodSettings(company),
  logoUrl: getCompanyLogoUrl(company),
  portHoustonScac: normalizeScac(company.portHoustonScac),
  portHoustonUsername: company.portHoustonUsername || '',
  portHoustonConfigured: Object.values(getSanitizedPortHoustonCredentials(company)).some((item) => item.configured),
  portHoustonCredentials: getSanitizedPortHoustonCredentials(company),
  companyTimezone: company.companyTimezone || 'America/Chicago',
  allowAiAnalytics: Number(company.allowAiAnalytics || 0) === 1,
});

const companyProfileSelect =
  'id, name, email, logoPath, invoiceName, invoiceAddress, invoiceSettingsJson, settlementCompanyName, podSettingsJson, portHoustonScac, portHoustonUsername, portHoustonPassword, portHoustonCredentialsJson, companyTimezone, allowAiAnalytics';

const parseNumericField = (value, fallback = 0) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  const parsed = Number.parseFloat(String(value ?? '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(parsed) ? parsed : fallback;
};
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import cron from 'node-cron';
import { db, initDatabase } from './database.js';
import { createAccountAuthenticator } from './accountSession.js';
import { accountAccessSchema } from './accountAccess.js';
import createAccountAccessRoutes from './routes/accountAccess.js';
import createAnalyticsRoutes from './routes/analyticsRoutes.js';
import createAiAnalyticsRoutes from './routes/aiAnalyticsRoutes.js';
import { runBackup } from './backup-database.js';
import { encrypt, decrypt, safeCompare } from './encryption.js';
import createDriverSettlementRoutes from './routes/driverSettlements.js';
import createDriverPodRoutes from './routes/driverPods.js';
import createInvoiceRoutes from './routes/invoices.js';
import createPayrollRoutes from './routes/payrollRoutes.js';
import {
  DRIVER_EXPIRATION_REMINDER_DAYS,
  isDriverReminderEmailConfigured,
  normalizeExpirationDate,
  startDriverExpirationReminderChecks,
} from './driverCompliance.js';
import {
  downloadGateTransactionDocument,
  extractGateTransactionNumbersFromHistory,
  getBolAvailability,
  getBookingInquiry,
  getContainerAvailability,
  getGateHistory,
  getGateTransactionsByContainer,
  getGateTransactionsByNumbers,
  getPortHoustonEirCategoryFromSubType,
  getPortHoustonFacilityCode,
  PORT_HOUSTON_IN_GATE_SUBTYPES,
  PORT_HOUSTON_OUT_GATE_SUBTYPES,
} from './integrations/portHouston.js';

const isProduction = process.env.NODE_ENV === 'production' || process.env.APP_ENV === 'production';
const DEV_JWT_SECRET = 'portflow-dev-secret-change-before-production';
const JWT_SECRET = process.env.JWT_SECRET || (!isProduction ? DEV_JWT_SECRET : '');
const PORTFLOW_OWNER_EMAIL = String(process.env.PORTFLOW_OWNER_EMAIL || 'oliver@portflow-net.com').trim().toLowerCase();
const PORTFLOW_OWNER_RESET_CODE = String(process.env.PORTFLOW_OWNER_RESET_CODE || '').trim();

const app = express();
app.locals.requireDriverLocation = process.env.DRIVER_REQUIRE_LOCATION !== 'false';

if (!JWT_SECRET) {
  throw new Error('JWT_SECRET is required when NODE_ENV=production');
}

app.use(cors({
  origin: process.env.CORS_ORIGIN || '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), geolocation=(self), microphone=()');
  if (isProduction) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});


app.use('/api/driver-pods', express.json({ limit: '512kb' }));
app.use(express.json());

const PORT = process.env.PORT || 4000;

app.disable('etag');

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    environment: process.env.NODE_ENV || 'development',
  });
});

const normalizeDriverAssignment = (companyId, value, callback) => {
  const raw = String(value || '').trim();
  if (!raw || /^(-+\s*)?(no driver|assign later|select driver)$/i.test(raw)) {
    callback(null, '');
    return;
  }

  const idMatch = raw.match(/\bDRV-\d+\b/i);
  if (idMatch) {
    callback(null, idMatch[0].toUpperCase());
    return;
  }

  const cleaned = raw.replace(/^[^a-z0-9]+/i, '').trim();
  db.get(
    `SELECT id FROM drivers
     WHERE companyId = ?
       AND (
         TRIM(LOWER(id)) = TRIM(LOWER(?))
         OR TRIM(LOWER(name)) = TRIM(LOWER(?))
       )`,
    [companyId, cleaned, cleaned],
    (err, driver) => {
      if (err) {
        callback(err);
        return;
      }

      callback(null, driver?.id || '');
    }
  );
};

const shouldAutoDispatchLoad = (driver, status) => {
  const hasDriver = Boolean(String(driver || '').trim());
  const currentStatus = String(status || '').trim().toLowerCase();
  return hasDriver && (!currentStatus || ['pending', 'available', 'not available'].includes(currentStatus));
};

const getStatusAfterDriverAssignment = (driver, status, fallback = 'Pending') =>
  shouldAutoDispatchLoad(driver, status) ? 'Dispatched' : status || fallback;

const isTruthy = (value) =>
  value === true ||
  value === 1 ||
  String(value || '').trim().toLowerCase() === 'true' ||
  String(value || '').trim() === '1' ||
  String(value || '').trim().toLowerCase() === 'yes';

const findDuplicateContainerLoad = (companyId, containerNumber, excludeLoadId, callback) => {
  const normalizedContainer = String(containerNumber || '').trim().toUpperCase();
  if (!normalizedContainer) {
    callback(null, null);
    return;
  }

  db.get(
    `SELECT id, containerNumber
     FROM loads
     WHERE companyId = ?
       AND UPPER(TRIM(containerNumber)) = ?
       AND (? = '' OR id != ?)
     LIMIT 1`,
    [companyId, normalizedContainer, excludeLoadId || '', excludeLoadId || ''],
    callback
  );
};

const getNextDriverId = (companyId, callback) => {
  db.all(
    `SELECT id
     FROM drivers
     WHERE companyId = ?
       AND id LIKE 'DRV-%'
     ORDER BY id ASC`,
    [companyId],
    (err, rows = []) => {
      if (err) {
        callback(err);
        return;
      }

      const usedNumbers = new Set(
        rows
          .map((row) => String(row.id || '').match(/^DRV-(\d+)$/i)?.[1])
          .filter(Boolean)
          .map((value) => Number.parseInt(value, 10))
          .filter((value) => Number.isFinite(value))
      );

      let nextNumber = 1;
      while (usedNumbers.has(nextNumber)) {
        nextNumber += 1;
      }

      callback(null, `DRV-${String(nextNumber).padStart(3, '0')}`);
    }
  );
};

const normalizeDriverIdInput = (value = '') => {
  const raw = String(value || '').trim().toUpperCase();
  if (!raw) return '';

  const numberMatch = raw.match(/^(?:DRV[-\s]*)?(\d+)$/);
  if (numberMatch) {
    return `DRV-${String(Number.parseInt(numberMatch[1], 10)).padStart(3, '0')}`;
  }

  return raw;
};

const attachDocumentsToLoads = (loads, callback) => {
  if (!Array.isArray(loads) || loads.length === 0) {
    callback(null, []);
    return;
  }

  const loadIds = loads.map((load) => load.id);
  const placeholders = loadIds.map(() => '?').join(',');

  db.all(
    `SELECT d.*, ${portHoustonDocumentScopeColumns} FROM documents d JOIN loads l ON l.id = d.loadId JOIN companies c ON c.id = l.companyId WHERE d.loadId IN (${placeholders}) ORDER BY d.uploadedAt DESC`,
    loadIds,
    (err, documents = []) => {
      if (err) {
        callback(err);
        return;
      }

      const unverifiedByLoad = documents.filter(doc => !isPortHoustonDocumentVisible(doc)).reduce((counts, doc) => {
        counts[doc.loadId] = (counts[doc.loadId] || 0) + 1;
        return counts;
      }, {});
      const documentsByLoad = documents.filter(isPortHoustonDocumentVisible).reduce((groups, doc) => {
        const isExternalUrl = /^https?:\/\//i.test(String(doc.filePath || ''));
        const normalizedDoc = {
          ...doc,
          url: doc.filePath
            ? isExternalUrl
              ? `/api/documents/${doc.id}/file`
              : `/uploads/${path.basename(doc.filePath)}`
            : '',
        };
        groups[doc.loadId] = groups[doc.loadId] || [];
        groups[doc.loadId].push(normalizedDoc);
        return groups;
      }, {});

      callback(
        null,
        loads.map((load) => ({
          ...load,
          documents: documentsByLoad[load.id] || [],
          unverifiedPortHoustonEirCount: unverifiedByLoad[load.id] || 0,
        }))
      );
    }
  );
};

const flattenPortHoustonValues = (value, pathKey = '') => {
  if (value === null || value === undefined) return [];
  if (typeof value !== 'object') return [{ key: pathKey, value }];
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => flattenPortHoustonValues(item, `${pathKey}.${index}`));
  }
  return Object.entries(value).flatMap(([key, child]) =>
    flattenPortHoustonValues(child, pathKey ? `${pathKey}.${key}` : key)
  );
};

const findPortHoustonEirUrl = (source, direction) => {
  const directionWords = direction === 'OUT EIR'
    ? ['out', 'outgate', 'gateout', 'depart', 'pickup', 'ro', 'rm', 'dm']
    : ['in', 'ingate', 'gatein', 'return', 'ri'];
  const documentWords = ['eir', 'document', 'documents', 'receipt', 'ticket', 'pdf', 'image'];
  const urlEntries = flattenPortHoustonValues(source)
    .filter(({ value }) => typeof value === 'string' && /^https?:\/\//i.test(value));

  const exactMatch = urlEntries.find(({ key, value }) => {
    const haystack = `${key} ${value}`.toLowerCase();
    return haystack.includes('eir') && directionWords.some((word) => haystack.includes(word));
  })?.value;

  if (exactMatch) return exactMatch;

  const documentMatch = urlEntries.find(({ key, value }) => {
    const haystack = `${key} ${value}`.toLowerCase();
    return documentWords.some((word) => haystack.includes(word)) &&
      directionWords.some((word) => haystack.includes(word));
  })?.value;

  if (documentMatch) return documentMatch;

  const documentUrls = urlEntries.filter(({ key, value }) => {
      const haystack = `${key} ${value}`.toLowerCase();
      return documentWords.some((word) => haystack.includes(word));
    });

  return documentUrls.length === 1 ? documentUrls[0].value : '';
};

const getPortHoustonDocumentSignals = (source) => {
  const flattened = flattenPortHoustonValues(source);
  const hasDocuments = flattened.some(({ key, value }) =>
    String(key || '').toLowerCase().includes('hasdocuments') &&
    (value === true || String(value || '').toLowerCase() === 'true')
  );
  const transactionNumbers = [...new Set(flattened
    .filter(({ key, value }) =>
      /(nbr|gkey|transaction|transnbr|trangkey)$/i.test(String(key || '')) &&
      value !== undefined &&
      value !== null &&
      String(value).trim() !== ''
    )
    .map(({ value }) => String(value).trim()))];
  const documentUrls = [...new Set(flattened
    .filter(({ key, value }) => {
      if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return false;
      const haystack = `${key} ${value}`.toLowerCase();
      return ['eir', 'document', 'receipt', 'ticket', 'pdf', 'image'].some((word) => haystack.includes(word));
    })
    .map(({ value }) => value))];

  return {
    hasDocuments,
    transactionNumbers,
    documentUrls,
  };
};

const getExternalDocumentName = (category, loadId, url = '') => {
  const cleanName = String(url).split('/').pop()?.split('?')[0] || '';
  return cleanName || `${loadId}-${category.replace(/\s+/g, '-').toLowerCase()}.pdf`;
};

const sanitizePdfFilename = (value, fallback = 'document') => {
  const safe = String(value || fallback)
    .trim()
    .replace(/[^a-z0-9._-]+/gi, '-')
    .replace(/^-+|-+$/g, '');
  return safe || fallback;
};

const ensureExternalDocumentRecord = ({
  loadId,
  companyId,
  category,
  url,
}) =>
  new Promise((resolve, reject) => {
    if (!url) {
      resolve(null);
      return;
    }

    db.get(
      `SELECT d.*
       FROM documents d
       JOIN loads l ON l.id = d.loadId
       WHERE d.loadId = ?
         AND l.companyId = ?
         AND UPPER(TRIM(d.category)) = ?
         AND d.filePath = ?`,
      [loadId, companyId, category, url],
      (findErr, existingDoc) => {
        if (findErr) {
          reject(findErr);
          return;
        }

        if (existingDoc) {
          resolve(existingDoc);
          return;
        }

        const id = uuidv4();
        const uploadedAt = new Date().toISOString();
        const name = getExternalDocumentName(category, loadId, url);

        db.run(
          `INSERT INTO documents (id, loadId, name, size, type, category, filePath, uploadedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, loadId, name, 'External', 'application/pdf', category, url, uploadedAt],
          (insertErr) => {
            if (insertErr) {
              reject(insertErr);
              return;
            }

            resolve({
              id,
              loadId,
              name,
              size: 'External',
              type: 'application/pdf',
              category,
              filePath: url,
              uploadedAt,
              url,
            });
          }
        );
      }
    );
  });

const getPortHoustonTransactionId = (transaction = {}) => {
  const safeTransaction = transaction || {};
  return String(safeTransaction.nbr || safeTransaction.gkey || '').trim();
};

const getPortHoustonEirCategory = (transaction = {}) => {
  const safeTransaction = transaction || {};
  return getPortHoustonEirCategoryFromSubType(safeTransaction.subType);
};

const mergePortHoustonGateTransactions = (...results) => {
  const validResults = results.filter(Boolean);
  const transactions = [];
  const seen = new Set();

  validResults.flatMap((result) => result.transactions || []).forEach((transaction) => {
    const transactionId = getPortHoustonTransactionId(transaction);
    const key = `${transactionId}|${String(transaction.subType || '').trim().toUpperCase()}`;
    if (!transactionId || seen.has(key)) return;
    seen.add(key);
    transactions.push(transaction);
  });

  const findTransaction = (subtypes) =>
    transactions.find((transaction) =>
      subtypes.includes(String(transaction.subType || '').trim().toUpperCase()) &&
      transaction.hasDocuments === true
    ) || transactions.find((transaction) =>
      subtypes.includes(String(transaction.subType || '').trim().toUpperCase())
    ) || null;

  return {
    transactions,
    outEirTransaction: findTransaction(PORT_HOUSTON_OUT_GATE_SUBTYPES),
    inEirTransaction: findTransaction(PORT_HOUSTON_IN_GATE_SUBTYPES),
    lookupMethod: validResults.map((result) => result.lookupMethod).filter(Boolean).join(' + '),
    errors: validResults.flatMap((result) => result.errors || []),
  };
};

const scopePortHoustonGateHistory = (history, transactions = []) => {
  const numbers = new Set(transactions.map(item => String(item.nbr || '')));
  const events = (history?.events || []).filter(event =>
    extractGateTransactionNumbersFromHistory({ events: [event] }).some(number => numbers.has(number)));
  return { events, lastGateMove: events[0] || null, raw: events };
};

const ensureDownloadedPortHoustonDocument = ({
  loadId,
  companyId,
  category,
  transaction,
  document,
}) =>
  new Promise((resolve, reject) => {
    const transactionId = getPortHoustonTransactionId(transaction);
    if (!transactionId || !document?.buffer?.length) {
      resolve(null);
      return;
    }

    db.get(
      `SELECT d.*
       FROM documents d
       JOIN loads l ON l.id = d.loadId
       WHERE d.loadId = ?
         AND l.companyId = ?
         AND UPPER(TRIM(d.category)) = ?
         AND (d.name LIKE ? OR d.name LIKE ?)`,
      [loadId, companyId, category, `%-${transactionId}.pdf`, `%-${transactionId}.jpg`],
      (findErr, existingDoc) => {
        if (findErr) {
          reject(findErr);
          return;
        }

        if (existingDoc) {
          // Re-download into a document-specific path; legacy paths may have been shared.
          const filePath = path.join(uploadsDir, `${existingDoc.id}.pdf`);
          const size = `${(document.buffer.length / 1024).toFixed(1)} KB`;
          try { fs.writeFileSync(filePath, document.buffer); }
          catch (error) { reject(error); return; }
          db.run('UPDATE documents SET filePath = ?, size = ?, type = ? WHERE id = ?',
            [filePath, size, document.contentType || 'application/pdf', existingDoc.id], (err) => {
              if (err) return reject(err);
              resolve({ ...existingDoc, filePath, size, type: document.contentType || 'application/pdf' });
            });
          return;
        }

        const id = uuidv4();
        const uploadedAt = new Date().toISOString();
        const extension = String(document.contentType || '').toLowerCase().includes('image') ? 'jpg' : 'pdf';
        const safeLoadId = String(loadId).replace(/[^a-z0-9_-]/gi, '-');
        const fileName = `${sanitizePdfFilename(companyId)}-${safeLoadId}-${category.replace(/\s+/g, '-').toLowerCase()}-${transactionId}.${extension}`;
        const filePath = path.join(uploadsDir, fileName);

        fs.writeFileSync(filePath, document.buffer);

        db.run(
          `INSERT INTO documents (id, loadId, name, size, type, category, filePath, uploadedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            loadId,
            fileName,
            `${(document.buffer.length / 1024).toFixed(1)} KB`,
            document.contentType || 'application/pdf',
            category,
            filePath,
            uploadedAt,
          ],
          (insertErr) => {
            if (insertErr) {
              reject(insertErr);
              return;
            }

            resolve({
              id,
              loadId,
              name: fileName,
              size: `${(document.buffer.length / 1024).toFixed(1)} KB`,
              type: document.contentType || 'application/pdf',
              category,
              filePath,
              uploadedAt,
              url: `/uploads/${path.basename(filePath)}`,
            });
          }
        );
      }
    );
  });

const saveScopedPortHoustonDocument = async (saveDocument, options) => {
  const load = await new Promise((resolve, reject) => db.get(
    'SELECT containerNumber FROM loads WHERE id = ? AND companyId = ?',
    [options.loadId, options.companyId], (err, row) => err ? reject(err) : resolve(row)));
  const credentials = await getCompanyPortHoustonCredentials(options.companyId);
  const metadata = portHoustonDocumentMetadata(options.transaction, credentials.scac, load?.containerNumber);
  const document = await saveDocument(options);
  if (!document) return null;
  await new Promise((resolve, reject) => db.run(
    'UPDATE documents SET portHoustonMetadataJson = ? WHERE id = ? AND loadId = ?',
    [metadata, document.id, options.loadId], err => err ? reject(err) : resolve()));
  return { ...document, portHoustonMetadataJson: metadata, url: `/api/documents/${document.id}/file` };
};

const formatPortHoustonDate = (value = '') => {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('en-US', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
};

const formatPortHoustonYesNo = (value) => {
  if (value === true) return 'Yes';
  if (value === false) return 'No';
  const normalized = String(value ?? '').trim();
  if (!normalized) return '';
  if (normalized.toLowerCase() === 'true') return 'Yes';
  if (normalized.toLowerCase() === 'false') return 'No';
  return normalized;
};

const buildGeneratedEirRows = ({ transaction = {}, load = {} }) => [
  ['Terminal', transaction.terminal || ''],
  ['Line', transaction.shipLine || ''],
  ['EIR #', transaction.nbr || transaction.gkey || ''],
  ['Type', transaction.subType || ''],
  ['Created', formatPortHoustonDate(transaction.created)],
  ['Handled', formatPortHoustonDate(transaction.handled || transaction.changed)],
  ['Truck Co.', transaction.truckingCompany || ''],
  ['Truck License #', transaction.truckLicenseNbr || ''],
  ['Driver', load.driver || load.driverName || ''],
  ['Container', transaction.containerNumber || load.containerNumber || ''],
  ['Container Size/Type', transaction.containerSize || transaction.containerType || load.containerSize || ''],
  ['Chassis', transaction.chassisNumber || load.chassisNumber || ''],
  ['Owner Chassis', formatPortHoustonYesNo(transaction.chassisIsOwner)],
  ['Release / Booking', transaction.bookingNumber || load.bookingNumber || load.referenceNumber || ''],
  ['BOL', transaction.billOfLading || load.referenceNumber || ''],
  ['Ticket Position', transaction.ticketPosition || ''],
  ['Scale WT', transaction.scaleWeight || ''],
  ['Gross WT', transaction.containerGrossWeight || ''],
  ['Seal', transaction.sealNumber || load.sealNumber || ''],
  ['Status', transaction.status || ''],
  ['Stage', transaction.stageId || ''],
];

const createGeneratedPortHoustonEirPdf = async ({ category, transaction, load }) => {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([792, 612]);
  const font = await pdfDoc.embedFont(StandardFonts.Courier);
  const boldFont = await pdfDoc.embedFont(StandardFonts.CourierBold);
  const black = rgb(0.04, 0.04, 0.04);
  const muted = rgb(0.3, 0.3, 0.3);
  const left = 24;
  const right = 768;
  const rightColumn = 396;
  const drawRule = (y) => page.drawLine({ start: { x: left, y }, end: { x: right, y }, thickness: 0.8, color: black });
  const value = (input) => String(input ?? '').trim();
  const drawField = (label, fieldValue, x, y, labelWidth = 118) => {
    page.drawText(`${label}:`, { x, y, size: 10, font: boldFont, color: black });
    if (value(fieldValue)) {
      page.drawText(value(fieldValue), { x: x + labelWidth, y, size: 10, font, color: muted, maxWidth: 245 });
    }
  };

  const terminal = value(transaction.terminal || load.pickup || 'Port Houston')
    .replace(/^BPT$/i, 'Bayport')
    .replace(/^BCT$/i, 'Barbours Cut');
  const eirNumber = transaction.nbr || transaction.gkey || '';
  const handledAt = transaction.handled || transaction.changed || '';
  const sizeType = [transaction.containerSize || load.containerSize, transaction.containerType]
    .map(value)
    .filter(Boolean)
    .join(' ');

  page.drawText('P R I N T   R E P L I C A', { x: 318, y: 584, size: 11, font: boldFont, color: black });
  drawRule(576);
  page.drawText(terminal || 'Port Houston', { x: left, y: 552, size: 18, font, color: black });
  page.drawText(`EIR: ${value(eirNumber) || '-'}`, { x: 590, y: 552, size: 18, font, color: black });
  page.drawText(`${value(transaction.shipLine || load.shipLine) || 'LINE'}: ${value(transaction.raw?.lineOperatorName || transaction.shipLine || load.shipLine)}`, {
    x: left,
    y: 522,
    size: 16,
    font,
    color: black,
  });
  drawField('Type', transaction.subType || category, left, 500, 50);
  drawField('Truck Co.', transaction.truckingCompany, left, 482, 82);
  drawField('Created', formatPortHoustonDate(transaction.created), 530, 500, 72);
  drawField('EIRDate', formatPortHoustonDate(handledAt), 530, 482, 72);

  drawRule(464);
  drawField('DRIVER NAME', load.driverName || load.driver, left, 446, 128);
  drawField('TRUCK LICENSE #', transaction.truckLicenseNbr, rightColumn, 446, 146);
  drawField('CONTAINER', transaction.containerNumber || load.containerNumber, left, 428, 128);
  drawField('SIZE/TYPE', sizeType, rightColumn, 428, 146);
  drawField('CHASSIS', transaction.chassisNumber || load.chassisNumber, left, 410, 128);
  drawField('SIZE/TYPE', '', rightColumn, 410, 146);
  drawField('OWNER CHASSIS', formatPortHoustonYesNo(transaction.chassisIsOwner), left, 392, 128);
  drawField('RELEASE', transaction.bookingNumber || load.bookingNumber || load.referenceNumber, rightColumn, 392, 146);
  drawField('VESSEL', transaction.raw?.vesselName || transaction.raw?.vesselId, left, 374, 128);
  drawField('TICKET POSITION', transaction.ticketPosition, rightColumn, 374, 146);
  drawField('PORT', terminal, left, 356, 128);

  drawRule(340);
  drawField('GENERATOR', transaction.raw?.generatorId, left, 322, 128);
  drawField('SCALE WT', transaction.scaleWeight, rightColumn, 322, 146);
  drawField('FUEL LEVEL', transaction.raw?.fuelLevel, left, 304, 128);
  drawField('GROSS WT', transaction.containerGrossWeight, rightColumn, 304, 146);
  drawField('TEMP', transaction.raw?.temperature, left, 286, 128);
  drawField('AIR EXCH', transaction.raw?.airExchange, left + 150, 286, 82);
  drawField('CARGO WT', transaction.raw?.cargoWeight, rightColumn, 286, 146);
  drawField('SEALS', transaction.sealNumber || load.sealNumber, left, 268, 128);
  drawRule(254);

  page.drawText(`PortFlow load ${load.loadNumber || load.id || ''} - generated from Port Houston gate transaction data`, {
    x: left,
    y: 30,
    size: 7,
    font,
    color: muted,
  });

  return Buffer.from(await pdfDoc.save());
};

const ensureGeneratedPortHoustonEirDocument = ({
  loadId,
  companyId,
  category,
  transaction,
  load,
}) =>
  new Promise((resolve, reject) => {
    const transactionId = getPortHoustonTransactionId(transaction);
    if (!transactionId || !category) {
      resolve(null);
      return;
    }

    db.get(
      `SELECT d.*
       FROM documents d
       JOIN loads l ON l.id = d.loadId
       WHERE d.loadId = ?
         AND l.companyId = ?
         AND UPPER(TRIM(d.category)) = ?
         AND d.name LIKE ?`,
      [loadId, companyId, category, `%-${transactionId}-portflow-summary.pdf`],
      async (findErr, existingDoc) => {
        if (findErr) {
          reject(findErr);
          return;
        }

        if (existingDoc) {
          try {
            const buffer = await createGeneratedPortHoustonEirPdf({ category, transaction, load });
            const filePath = path.join(uploadsDir, `${existingDoc.id}-portflow-summary.pdf`);
            const uploadedAt = new Date().toISOString();
            const size = `${(buffer.length / 1024).toFixed(1)} KB`;
            fs.writeFileSync(filePath, buffer);
            db.run(
              `UPDATE documents SET size = ?, type = ?, filePath = ?, uploadedAt = ? WHERE id = ?`,
              [size, 'application/pdf', filePath, uploadedAt, existingDoc.id],
              (updateErr) => {
                if (updateErr) {
                  reject(updateErr);
                  return;
                }
                resolve({ ...existingDoc, size, type: 'application/pdf', filePath, uploadedAt, generated: true });
              }
            );
          } catch (generateErr) {
            reject(generateErr);
          }
          return;
        }

        try {
          const id = uuidv4();
          const uploadedAt = new Date().toISOString();
          const safeContainer = sanitizePdfFilename(transaction.containerNumber || load.containerNumber || loadId, 'container');
          const safeCategory = category.replace(/\s+/g, '-').toLowerCase();
          const fileName = `${sanitizePdfFilename(companyId)}-${sanitizePdfFilename(loadId)}-${safeContainer}-${safeCategory}-${transactionId}-portflow-summary.pdf`;
          const filePath = path.join(uploadsDir, fileName);
          const buffer = await createGeneratedPortHoustonEirPdf({ category, transaction, load });

          fs.writeFileSync(filePath, buffer);

          db.run(
            `INSERT INTO documents (id, loadId, name, size, type, category, filePath, uploadedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              id,
              loadId,
              fileName,
              `${(buffer.length / 1024).toFixed(1)} KB`,
              'application/pdf',
              category,
              filePath,
              uploadedAt,
            ],
            (insertErr) => {
              if (insertErr) {
                reject(insertErr);
                return;
              }

              resolve({
                id,
                loadId,
                name: fileName,
                size: `${(buffer.length / 1024).toFixed(1)} KB`,
                type: 'application/pdf',
                category,
                filePath,
                uploadedAt,
                url: `/uploads/${path.basename(filePath)}`,
                generated: true,
              });
            }
          );
        } catch (generateErr) {
          reject(generateErr);
        }
      }
    );
  });

const updateLoadFromPortHoustonCheck = ({
  load,
  companyId,
  availability,
  eir,
}) =>
  new Promise((resolve, reject) => {
    const hasAvailability = typeof availability?.available === 'boolean';
    const holdStatus = String(availability?.holdStatus || '').trim();
    const nextAvailabilityStatus = hasAvailability
      ? availability.available
        ? 'Available'
        : holdStatus
          ? `Not Available - ${holdStatus}`
          : 'Not Available'
      : load.availabilityStatus || '';
    const nextLastFreeDay = availability?.lastFreeDay || load.lastFreeDay || '';

    db.run(
      `UPDATE loads
       SET availabilityStatus = ?,
           lastFreeDay = ?
       WHERE id = ? AND companyId = ?`,
      [nextAvailabilityStatus, nextLastFreeDay, load.id, companyId],
      async (updateErr) => {
        if (updateErr) {
          reject(updateErr);
          return;
        }

        try {
          await capturePortOutDay(db, {...load, companyId}, availability);
          const syncedDocuments = [
            ...(eir?.downloadedDocuments || []),
            ...(eir?.generatedDocuments || []),
          ];
          const outUrl = eir?.out?.url || '';
          const outDoc = /^https?:\/\//i.test(outUrl)
            ? await ensureExternalDocumentRecord({
                loadId: load.id,
                companyId,
                category: 'OUT EIR',
                url: outUrl,
              })
            : null;
          if (outDoc) syncedDocuments.push(outDoc);

          const inUrl = eir?.in?.url || '';
          const inDoc = /^https?:\/\//i.test(inUrl)
            ? await ensureExternalDocumentRecord({
                loadId: load.id,
                companyId,
                category: 'IN EIR',
                url: inUrl,
              })
            : null;
          if (inDoc) syncedDocuments.push(inDoc);

          db.get(
            `SELECT * FROM loads WHERE id = ? AND companyId = ?`,
            [load.id, companyId],
            (findErr, updatedLoad) => {
              if (findErr) {
                reject(findErr);
                return;
              }

              attachDocumentsToLoads([updatedLoad], (attachErr, rows) => {
                if (attachErr) {
                  reject(attachErr);
                  return;
                }
                resolve({
                  updatedLoad: rows[0] || updatedLoad,
                  syncedDocuments,
                  changedFields: {
                    availabilityStatus: {
                      oldValue: load.availabilityStatus || '',
                      newValue: nextAvailabilityStatus,
                    },
                    lastFreeDay: {
                      oldValue: load.lastFreeDay || '',
                      newValue: nextLastFreeDay,
                    },
                    syncedDocuments: {
                      oldValue: '',
                      newValue: syncedDocuments.map((doc) => `${doc.category}: ${doc.name}`).join(', '),
                    },
                  },
                });
              });
            }
          );
        } catch (syncErr) {
          reject(syncErr);
        }
      }
    );
  });

const hasRequiredCompletionDocuments = (documents = []) => {
  const uploaded = new Set(
    documents.map((doc) => String(doc.category || doc.type || '').trim().toUpperCase())
  );
  return ['POD'].every((category) => uploaded.has(category));
};

const sensitiveAuditFields = new Set(['password', 'passwordHash', 'token', 'jwt', 'secret']);
const auditLogSafeValue = (value) => {
  if (!value || typeof value !== 'object') return value ?? null;

  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !sensitiveAuditFields.has(String(key).trim()))
  );
};

const getChangedFields = (oldValue = {}, newValue = {}) => {
  const oldSafe = auditLogSafeValue(oldValue) || {};
  const newSafe = auditLogSafeValue(newValue) || {};
  const keys = new Set([...Object.keys(oldSafe), ...Object.keys(newSafe)]);
  const changed = {};

  keys.forEach((key) => {
    const before = oldSafe[key] ?? '';
    const after = newSafe[key] ?? '';
    if (String(before) !== String(after)) {
      changed[key] = { oldValue: before, newValue: after };
    }
  });

  return changed;
};

const writeAuditLog = (req, details = {}) => {
  const createdAt = new Date().toISOString();
  const oldValue = auditLogSafeValue(details.oldValue);
  const newValue = auditLogSafeValue(details.newValue);
  const changedFields =
    details.changedFields || getChangedFields(oldValue || {}, newValue || {});

  db.run(
    `INSERT INTO audit_logs (
      id, companyId, userId, userName, userRole, action, entityType, entityId,
      entityLabel, oldValue, newValue, changedFields, ipAddress, userAgent, createdAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      uuidv4(),
      req.company?.companyId || details.companyId || '',
      req.user?.id || '',
      req.user?.name || req.user?.email || '',
      req.user?.role || '',
      details.action,
      details.entityType,
      details.entityId || '',
      details.entityLabel || details.entityId || '',
      JSON.stringify(oldValue ?? null),
      JSON.stringify(newValue ?? null),
      JSON.stringify(changedFields ?? {}),
      req.ip || req.headers['x-forwarded-for'] || '',
      req.headers['user-agent'] || '',
      createdAt,
    ],
    (err) => {
      if (err) {
        console.error('Audit log write failed:', err.message);
      }
    }
  );
};

const insertPortCheckLog = ({
  companyId,
  loadId = '',
  containerNumber = '',
  terminal = '',
  requestType,
  status,
  response,
  checkedByUserId = '',
}) =>
  new Promise((resolve, reject) => {
    const id = uuidv4();
    const checkedAt = new Date().toISOString();
    db.run(
      `INSERT INTO port_check_logs (
        id, companyId, loadId, containerNumber, terminal, provider, requestType,
        status, responseJson, checkedByUserId, checkedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        companyId,
        loadId,
        containerNumber,
        terminal,
        'PORT_HOUSTON',
        requestType,
        status,
        JSON.stringify(response ?? null),
        checkedByUserId,
        checkedAt,
      ],
      (err) => {
        if (err) {
          reject(err);
          return;
        }

        resolve({ id, checkedAt });
      }
    );
  });

const getPreferredPortHoustonCredentialKey = (terminal = '') => {
  const normalized = String(terminal || '').toLowerCase();
  if (normalized.includes('barbours') || normalized.includes('barbour') || normalized.includes('bct')) {
    return 'barboursCutContainerTracking';
  }
  if (normalized.includes('bayport') || normalized.includes('bpt')) {
    return 'bayportContainerTracking';
  }
  return '';
};

const LOAD_WORKFLOWS = new Set(['LIVE_DELIVERY', 'PRE_PULL_LIVE', 'DROP_AND_PICK']);
const normalizeLoadWorkflow = (value) => {
  const normalized = String(value || 'LIVE_DELIVERY').trim().toUpperCase();
  return LOAD_WORKFLOWS.has(normalized) ? normalized : 'LIVE_DELIVERY';
};

const getLoadMoveTemplates = (load = {}) => {
  const workflowType = normalizeLoadWorkflow(load.workflowType);
  const yard = String(load.dropLocation || '').trim();
  const pickup = String(load.pickup || '').trim();
  const delivery = String(load.delivery || '').trim();
  const returnLocation = String(load.returnLocation || '').trim();
  const driverId = String(load.driver || '').trim();
  const driverRate = String(load.driverRate || '').trim();
  const assignedAt = driverId ? new Date().toISOString() : '';

  if (workflowType === 'PRE_PULL_LIVE') {
    return [
      { moveType: 'PRE_PULL', status: driverId ? 'Assigned' : 'Planned', origin: pickup, destination: yard, driverId, driverRate, assignedAt },
      { moveType: 'DELIVERY', status: 'Planned', origin: yard, destination: delivery, driverId: '', driverRate: '', assignedAt: '' },
      ...(returnLocation
        ? [{ moveType: 'RETURN', status: 'Planned', origin: delivery, destination: returnLocation, driverId: '', driverRate: '', assignedAt: '' }]
        : []),
    ];
  }

  if (workflowType === 'DROP_AND_PICK') {
    // A Drop & Pick ends the first move at the customer. That same address is
    // the origin of the later pickup/return move.
    const dropDestination = delivery || yard;
    return [
      { moveType: 'DROP', status: driverId ? 'Assigned' : 'Planned', origin: pickup, destination: dropDestination, driverId, driverRate, assignedAt },
      { moveType: 'PICKUP_RETURN', status: 'Waiting Customer', origin: dropDestination, destination: returnLocation, driverId: '', driverRate: load.upfrontDropPickPay || Number(load.pickupPay) > 0 ? String(load.pickupPay) : '', assignedAt: '' },
    ];
  }

  return [
    { moveType: 'LIVE_DELIVERY', status: driverId ? 'Assigned' : 'Planned', origin: pickup, destination: delivery, driverId, driverRate, assignedAt },
    ...(returnLocation
      ? [{ moveType: 'RETURN', status: 'Planned', origin: delivery, destination: returnLocation, driverId: '', driverRate: '', assignedAt: '' }]
      : []),
  ];
};

const syncLoadMoves = (load, callback, previousLoad) => {
  if (load.routeRevision) return callback(null);
  const now = new Date().toISOString();
  db.all(
    `SELECT * FROM load_moves WHERE companyId = ? AND loadId = ? ORDER BY sequence ASC`,
    [load.companyId, load.id],
    (readErr, existingMoves = []) => {
      if (readErr) return callback(readErr);
      const plan = reconcileLoadMoves(load, existingMoves, getLoadMoveTemplates(load), previousLoad);
      const retainedIds = new Set(plan.map((move) => move.id).filter(Boolean));
      const operations = [];
      for (const move of existingMoves) {
        if (retainedIds.has(move.id)) continue;
        operations.push([
          `DELETE FROM load_moves WHERE id = ? AND companyId = ?
           AND status IN ('Planned', 'Assigned', 'Waiting Customer', 'Ready for Pickup')
           AND NOT EXISTS (SELECT 1 FROM settlement_loads WHERE moveId = load_moves.id)`,
          [move.id, load.companyId],
        ]);
      }
      for (const move of plan) {
        const existing = existingMoves.find((row) => row.id === move.id);
        if (existing && JSON.stringify(existing) === JSON.stringify(move)) continue;
        if (existing) {
          operations.push([
            `UPDATE load_moves SET moveType = ?, status = ?, origin = ?, destination = ?,
             driverId = ?, driverRate = ?, assignedAt = ?, updatedAt = ?
             WHERE id = ? AND companyId = ? AND status NOT IN ('Completed', 'Cancelled')`,
            [move.moveType, move.status, move.origin, move.destination, move.driverId,
              move.driverRate, move.driverId ? (move.assignedAt || now) : '', now, move.id, load.companyId],
          ]);
        } else {
          operations.push([
            `INSERT INTO load_moves (id, companyId, loadId, sequence, moveType, status, origin, destination,
             driverId, driverRate, assignedAt, startedAt, completedAt, completedBy, readyAt, notes, createdAt, updatedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', '', '', ?, ?)`,
            [uuidv4(), load.companyId, load.id, move.sequence, move.moveType, move.status,
              move.origin, move.destination, move.driverId, move.driverRate, move.assignedAt || '', now, now],
          ]);
        }
      }
      const runNext = (index) => {
        if (index === operations.length) return callback(null);
        const [sql, params] = operations[index];
        db.run(sql, params, (err) => err ? callback(err) : runNext(index + 1));
      };
      runNext(0);
    }
  );
};

const attachMovesToLoads = (loads, callback) => {
  if (!loads.length) return callback(null, loads);
  const companyId = loads[0].companyId;
  const placeholders = loads.map(() => '?').join(',');
  db.all(
    `SELECT * FROM load_moves
     WHERE companyId = ? AND loadId IN (${placeholders})
     ORDER BY loadId, sequence`,
    [companyId, ...loads.map((load) => load.id)],
    (err, moves = []) => {
      if (err) return callback(err);
      const movesByLoad = moves.reduce((map, move) => {
        if (!map[move.loadId]) map[move.loadId] = [];
        map[move.loadId].push(move);
        return map;
      }, {});
      callback(null, loads.map((load) => {
        const storedMoves = movesByLoad[load.id] || [];
        const loadMoves = load.routeRevision ? storedMoves : storedMoves.map((move) => ({ ...move, origin: movementPickupOrigin(move, storedMoves) }));
        const currentMove =
          loadMoves.find((move) => ['Arrived at Pickup', 'Loaded', 'In Transit', 'Assigned'].includes(move.status)) ||
          loadMoves.find((move) => !['Completed', 'Cancelled'].includes(move.status)) ||
          null;
        return { ...load, workflowType: normalizeLoadWorkflow(load.workflowType), moves: loadMoves, currentMove };
      }));
    }
  );
};

const getLoadPortHoustonFacility = (load = {}) =>
  getPortHoustonFacilityCode([
    load.pickup,
    load.returnLocation,
    load.availabilityStatus,
    load.notes,
  ].filter(Boolean).join(' '));

const pickPortHoustonCredentials = (credentials = {}, preferredKey = '') => {
  const order = [
    preferredKey,
    'bayportContainerTracking',
    'barboursCutContainerTracking',
    'bayportAppointmentScheduling',
    'barboursCutAppointmentScheduling',
    'bnsfHouston',
    'upHouston',
  ].filter(Boolean);

  const key = order.find(
    (credentialKey) => credentials[credentialKey]?.username && credentials[credentialKey]?.password
  );

  return key ? credentials[key] : {};
};

const getCompanyPortHoustonCredentials = (companyId, terminal = '') =>
  new Promise((resolve, reject) => {
    db.get(
      `SELECT portHoustonScac, portHoustonUsername, portHoustonPassword, portHoustonCredentialsJson FROM companies WHERE id = ?`,
      [companyId],
      (err, company) => {
        if (err) {
          reject(err);
          return;
        }

        resolve(
          { ...pickPortHoustonCredentials(
            parsePortHoustonCredentials(company || {}),
            getPreferredPortHoustonCredentialKey(terminal)
          ), scac: normalizeScac(company?.portHoustonScac) }
        );
      }
    );
  });

const autoAvailabilityEnabled =
  String(process.env.PORT_HOUSTON_AUTO_AVAILABILITY_ENABLED || '').trim().toLowerCase() === 'true';
const autoAvailabilityIntervalMinutes = Math.max(
  5,
  Number.parseInt(process.env.PORT_HOUSTON_AUTO_AVAILABILITY_INTERVAL_MINUTES || '15', 10) || 15
);
const autoAvailabilityBatchSize = Math.max(
  1,
  Number.parseInt(process.env.PORT_HOUSTON_AUTO_AVAILABILITY_BATCH_SIZE || '100', 10) || 100
);
let autoAvailabilityCheckRunning = false;
let autoAvailabilityOffset = 0;

const queryLoadsForAutomaticAvailabilityCheck = (offset) =>
  new Promise((resolve, reject) => {
    db.all(
      `SELECT *
       FROM loads
       WHERE TRIM(COALESCE(containerNumber, '')) <> ''
         AND LOWER(TRIM(COALESCE(status, ''))) NOT IN ('in transit', 'picked up', 'dropped', 'delivered', 'completed')
       ORDER BY COALESCE(loadDate, '') ASC, id ASC
       LIMIT ? OFFSET ?`,
      [autoAvailabilityBatchSize, offset],
      (err, rows) => (err ? reject(err) : resolve(rows || []))
    );
  });

const getLoadsForAutomaticAvailabilityCheck = async () => {
  let loads = await queryLoadsForAutomaticAvailabilityCheck(autoAvailabilityOffset);
  if (!loads.length && autoAvailabilityOffset > 0) {
    autoAvailabilityOffset = 0;
    loads = await queryLoadsForAutomaticAvailabilityCheck(0);
  }

  autoAvailabilityOffset = loads.length < autoAvailabilityBatchSize
    ? 0
    : autoAvailabilityOffset + loads.length;
  return loads;
};

const syncLoadAutomaticAvailability = (load, availability) =>
  new Promise((resolve, reject) => {
    const nextLastFreeDay = availability?.lastFreeDay || load.lastFreeDay || '';
    const holdStatus = String(availability?.holdStatus || '').trim();
    const nextAvailabilityStatus = availability?.available === true
      ? 'Available'
      : holdStatus
        ? `Not Available - ${holdStatus}`
        : 'Not Available';
    db.run(
      `UPDATE loads
       SET availabilityStatus = ?,
           lastFreeDay = ?
       WHERE id = ?
         AND companyId = ?
         AND (COALESCE(availabilityStatus, '') <> ? OR COALESCE(lastFreeDay, '') <> ?)`,
      [nextAvailabilityStatus, nextLastFreeDay, load.id, load.companyId, nextAvailabilityStatus, nextLastFreeDay],
      function onUpdated(err) {
        if (err) {
          reject(err);
          return;
        }
        resolve(this.changes > 0);
      }
    );
  });

const runAutomaticPortHoustonAvailabilityCheck = async () => {
  if (!autoAvailabilityEnabled || autoAvailabilityCheckRunning) return;
  autoAvailabilityCheckRunning = true;

  try {
    const loads = await getLoadsForAutomaticAvailabilityCheck();
    let transitioned = 0;

    for (const load of loads) {
      const containerNumber = String(load.containerNumber || '').trim().toUpperCase();
      const facility = getLoadPortHoustonFacility(load);

      try {
        const credentials = { ...await getCompanyPortHoustonCredentials(load.companyId, facility), containerNumber };
        requirePortHoustonScac(credentials.scac);
        const availability = await getContainerAvailability(containerNumber, credentials, facility);
        if (typeof availability?.available !== 'boolean') continue;

        const changed = await syncLoadAutomaticAvailability(load, availability);
        if (!changed) continue;

        transitioned += 1;
        const log = await insertPortCheckLog({
          companyId: load.companyId,
          loadId: load.id,
          containerNumber,
          terminal: availability.terminal || facility || load.pickup || '',
          requestType: 'AUTO_AVAILABILITY_TRANSITION',
          status: 'SUCCESS',
          response: {
            available: availability.available,
            holdStatus: availability.holdStatus || '',
            statusReason: availability.statusReason || '',
            transitState: availability.transitState || '',
            stoppedRoad: availability.stoppedRoad ?? null,
            lastFreeDay: availability.lastFreeDay || '',
          },
        });

        writeAuditLog(
          {
            company: { companyId: load.companyId },
            user: { name: 'PortFlow Automation', role: 'system' },
            headers: {},
          },
          {
            action: 'PORT_HOUSTON_AUTO_AVAILABILITY',
            entityType: 'LOAD',
            entityId: load.id,
            entityLabel: containerNumber || load.id,
            oldValue: { availabilityStatus: load.availabilityStatus || '' },
            newValue: {
              availabilityStatus: availability.available
                ? 'Available'
                : availability.holdStatus
                  ? `Not Available - ${availability.holdStatus}`
                  : 'Not Available',
              checkedAt: log.checkedAt,
              statusReason: availability.statusReason || '',
            },
            changedFields: {
              availabilityStatus: {
                oldValue: load.availabilityStatus || '',
                newValue: availability.available
                  ? 'Available'
                  : availability.holdStatus
                    ? `Not Available - ${availability.holdStatus}`
                    : 'Not Available',
              },
            },
          }
        );
      } catch (error) {
        console.error(
          `[port-houston-auto-availability] ${containerNumber || load.id}: ${error.message}`
        );
      }
    }

    console.log(
      `[port-houston-auto-availability] Checked ${loads.length} load(s); updated ${transitioned} availability status(es).`
    );
  } catch (error) {
    console.error('[port-houston-auto-availability] Check failed:', error.message);
  } finally {
    autoAvailabilityCheckRunning = false;
  }
};

const startAutomaticPortHoustonAvailabilityChecks = () => {
  if (!autoAvailabilityEnabled) {
    console.log('[port-houston-auto-availability] Disabled.');
    return;
  }

  const intervalMs = autoAvailabilityIntervalMinutes * 60 * 1000;
  console.log(
    `[port-houston-auto-availability] Enabled every ${autoAvailabilityIntervalMinutes} minute(s), up to ${autoAvailabilityBatchSize} load(s) per run.`
  );
  setTimeout(runAutomaticPortHoustonAvailabilityCheck, 10_000);
  setInterval(runAutomaticPortHoustonAvailabilityCheck, intervalMs);
};

const autoEirEnabled =
  String(process.env.PORT_HOUSTON_AUTO_EIR_ENABLED || '').trim().toLowerCase() === 'true';
const autoEirIntervalMinutes = Math.max(
  5,
  Number.parseInt(process.env.PORT_HOUSTON_AUTO_EIR_INTERVAL_MINUTES || '15', 10) || 15
);
const autoEirBatchSize = Math.max(
  1,
  Number.parseInt(process.env.PORT_HOUSTON_AUTO_EIR_BATCH_SIZE || '100', 10) || 100
);
let autoEirCheckRunning = false;
let autoEirOffset = 0;

const queryLoadsForAutomaticEirCheck = (offset) =>
  new Promise((resolve, reject) => {
    db.all(
      `SELECT l.*
       FROM loads l
       WHERE TRIM(COALESCE(l.containerNumber, '')) <> ''
         AND EXISTS (
           SELECT 1 FROM companies c
           WHERE c.id = l.companyId
             AND TRIM(COALESCE(c.portHoustonScac, '')) <> ''
             AND (
               TRIM(COALESCE(c.portHoustonUsername, '')) <> ''
               OR TRIM(COALESCE(c.portHoustonCredentialsJson, '')) <> ''
             )
         )
         AND (
           NOT EXISTS (
             SELECT 1 FROM documents d
             WHERE d.loadId = l.id
               AND json_valid(d.portHoustonMetadataJson)
               AND json_extract(d.portHoustonMetadataJson, '$.scac') = (SELECT portHoustonScac FROM companies WHERE id = l.companyId)
               AND json_extract(d.portHoustonMetadataJson, '$.containerNumber') = UPPER(TRIM(l.containerNumber))
               AND UPPER(TRIM(COALESCE(d.category, ''))) = 'IN EIR'
           )
           OR NOT EXISTS (
             SELECT 1 FROM documents d
             WHERE d.loadId = l.id
               AND json_valid(d.portHoustonMetadataJson)
               AND json_extract(d.portHoustonMetadataJson, '$.scac') = (SELECT portHoustonScac FROM companies WHERE id = l.companyId)
               AND json_extract(d.portHoustonMetadataJson, '$.containerNumber') = UPPER(TRIM(l.containerNumber))
               AND UPPER(TRIM(COALESCE(d.category, ''))) = 'OUT EIR'
           )
         )
       ORDER BY COALESCE(l.loadDate, '') DESC, l.id DESC
       LIMIT ? OFFSET ?`,
      [autoEirBatchSize, offset],
      (err, rows) => (err ? reject(err) : resolve(rows || []))
    );
  });

const getLoadsForAutomaticEirCheck = async () => {
  let loads = await queryLoadsForAutomaticEirCheck(autoEirOffset);
  if (!loads.length && autoEirOffset > 0) {
    autoEirOffset = 0;
    loads = await queryLoadsForAutomaticEirCheck(0);
  }
  autoEirOffset = loads.length < autoEirBatchSize ? 0 : autoEirOffset + loads.length;
  return loads;
};

const runAutomaticPortHoustonEirCheck = async () => {
  if (!autoEirEnabled || autoEirCheckRunning) return;
  autoEirCheckRunning = true;

  try {
    const loads = await getLoadsForAutomaticEirCheck();
    let saved = 0;

    for (const load of loads) {
      const containerNumber = String(load.containerNumber || '').trim().toUpperCase();
      const facility = getLoadPortHoustonFacility(load);
      try {
        const credentials = { ...await getCompanyPortHoustonCredentials(load.companyId, facility), containerNumber };
        requirePortHoustonScac(credentials.scac);
        const gateHistory = await getGateHistory(containerNumber, credentials, facility);
        const transactionNumbers = extractGateTransactionNumbersFromHistory(gateHistory);

        const containerGateTransactions = await getGateTransactionsByContainer(
          containerNumber,
          credentials,
          facility
        );
        const gateTransactions = containerGateTransactions.transactions?.length
          ? containerGateTransactions
          : await getGateTransactionsByNumbers(transactionNumbers, credentials, facility);

        for (const transaction of gateTransactions.transactions || []) {
          if (String(transaction.status || '').trim().toUpperCase() !== 'COMPLETE') continue;
          const category = getPortHoustonEirCategory(transaction);
          const transactionId = getPortHoustonTransactionId(transaction);
          if (!category || !transactionId || transaction.hasDocuments !== true) continue;

          const document = await downloadGateTransactionDocument(transactionId, credentials, transaction);
          const savedDocument = await saveScopedPortHoustonDocument(ensureDownloadedPortHoustonDocument, {
            loadId: load.id,
            companyId: load.companyId,
            category,
            transaction,
            document,
          });
          if (savedDocument) saved += 1;
        }
      } catch (error) {
        console.error(
          `[port-houston-auto-eir] ${containerNumber || load.id}: ${error.message}`
        );
      }
    }

    console.log(
      `[port-houston-auto-eir] Checked ${loads.length} load(s); synced ${saved} EIR document(s).`
    );
  } catch (error) {
    console.error('[port-houston-auto-eir] Check failed:', error.message);
  } finally {
    autoEirCheckRunning = false;
  }
};

const startAutomaticPortHoustonEirChecks = () => {
  if (!autoEirEnabled) {
    console.log('[port-houston-auto-eir] Disabled.');
    return;
  }
  const intervalMs = autoEirIntervalMinutes * 60 * 1000;
  console.log(
    `[port-houston-auto-eir] Enabled every ${autoEirIntervalMinutes} minute(s), up to ${autoEirBatchSize} load(s) per run.`
  );
  setTimeout(runAutomaticPortHoustonEirCheck, 30_000);
  setInterval(runAutomaticPortHoustonEirCheck, intervalMs);
};

const getAuditAccessFilter = (role) => {
  const normalizedRole = normalizeRole(role);
  if (adminRoles.has(normalizedRole)) return { clause: '', params: [] };
  if (normalizedRole === 'manager') {
    return {
      clause: ` AND entityType IN ('LOAD', 'DRIVER', 'CUSTOMER', 'INVOICE', 'DOCUMENT')`,
      params: [],
    };
  }
  if (normalizedRole === 'dispatcher') {
    return { clause: ` AND entityType IN ('LOAD', 'DOCUMENT')`, params: [] };
  }
  if (normalizedRole === 'payroll') {
    return { clause: ` AND entityType IN ('INVOICE')`, params: [] };
  }
  return null;
};

/*app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', 'http://localhost:5173');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }

  next();
});*/

const seedCarrierUser = async () => {
  const email = 'carrier1@portflow.com';
  const plainPassword = '123456';
  const hashedPassword = await bcrypt.hash(plainPassword, 10);

  db.get(`SELECT * FROM users WHERE email = ?`, [email], (err, user) => {
    if (err) {
      console.error('Error checking test carrier user:', err.message);
      return;
    }

    if (!user) {
      db.run(
        `INSERT INTO users (id, companyId, name, email, password, role, isActive)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          uuidv4(),
          'COMP-001',
          'Carrier One',
          email,
          hashedPassword,
          'carrier',
          1,
        ],
        (insertErr) => {
          if (insertErr) {
            console.error('Error creating test carrier user:', insertErr.message);
          } else {
            console.log('Test carrier user created:', email);
          }
        }
      );
    } else {
      console.log('Test carrier user already exists:', email);
    }
  });
};

app.use(express.json());

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.join(__dirname, '..');
const uploadsDir = process.env.UPLOADS_DIR
  ? path.resolve(rootDir, process.env.UPLOADS_DIR)
  : path.join(rootDir, 'uploads');
const distDir = path.join(rootDir, 'dist');

if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

initDatabase();
// Fail startup rather than expose partially initialized account access routes.
await new Promise((resolve, reject) => db.exec(accountAccessSchema, (err) => err ? reject(err) : resolve()));

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (_req, file, cb) => {
    const uniqueName = `${Date.now()}-${file.originalname.replace(/\s+/g, '-')}`;
    cb(null, uniqueName);
  },
});

db.run(`ALTER TABLE loads ADD COLUMN pod TEXT`, (err) => {
  if (err && !err.message.includes('duplicate column name')) {
    console.error('Error adding pod column:', err.message);
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: Number(process.env.MAX_UPLOAD_MB || 25) * 1024 * 1024,
  },
  fileFilter: (_req, file, cb) => {
    const allowed = new Set([
      'application/pdf',
      'image/jpeg',
      'image/png',
      'image/webp',
    ]);

    if (allowed.has(file.mimetype)) {
      cb(null, true);
      return;
    }

    cb(new Error('Only PDF, JPG, PNG, and WebP files are allowed.'));
  },
});

const requirePortHoustonInternalToken = (req, res, next) => {
  const expectedToken = process.env.PORT_HOUSTON_INTERNAL_TOKEN || process.env.PORTFLOW_TMS_API_TOKEN || '';
  const authHeader = req.headers.authorization || '';
  const providedToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (!expectedToken) {
    return res.status(503).json({ error: 'Port Houston internal token is not configured.' });
  }

  if (!providedToken || !safeCompare(providedToken, expectedToken)) {
    return res.status(401).json({ error: 'Unauthorized Port Houston callback.' });
  }

  next();
};

const findLoadForPortHoustonMapping = ({ containerNumber = '', billOfLading = '', companyId = '', scac = '' }) =>
  new Promise((resolve, reject) => {
    const normalizedContainer = String(containerNumber || '').trim().toUpperCase();
    const normalizedBol = String(billOfLading || '').trim().toUpperCase();

    if (!companyId || !/^[A-Z]{2,4}$/.test(normalizeScac(scac))) {
      const error = new Error('Port Houston callbacks require companyId and that company SCAC.');
      error.status = 422;
      reject(error);
      return;
    }
    if (!normalizedContainer && !normalizedBol) {
      resolve(null);
      return;
    }

    db.all(
      `SELECT *
       FROM loads
       WHERE companyId = ?
         AND EXISTS (SELECT 1 FROM companies c WHERE c.id = loads.companyId AND c.portHoustonScac = ?)
         AND ((? <> '' AND UPPER(TRIM(containerNumber)) = ?)
          OR (? <> '' AND UPPER(TRIM(referenceNumber)) = ?)
          OR (? <> '' AND UPPER(TRIM(poNumber)) = ?))
       ORDER BY COALESCE(loadDate, '') DESC
       LIMIT 2`,
      [
        companyId,
        normalizeScac(scac),
        normalizedContainer,
        normalizedContainer,
        normalizedBol,
        normalizedBol,
        normalizedBol,
        normalizedBol,
      ],
      (err, rows) => {
        if (err) return reject(err);
        if (rows.length > 1) return reject(new Error('Multiple loads match this callback; no load was changed.'));
        resolve(rows[0] || null);
      }
    );
  });

app.post('/api/port-houston/events', requirePortHoustonInternalToken, async (req, res) => {
  const mapping = req.body?.mapping || {};
  const sourceEvent = req.body?.sourceEvent || {};

  try {
    const load = await findLoadForPortHoustonMapping(mapping);
    if (!load) {
      return res.status(404).json({
        ok: false,
        error: 'No matching load found for Port Houston event.',
        mapping,
      });
    }

    if (!matchesPortHoustonScope(sourceEvent, mapping.scac, load.containerNumber)) {
      return res.status(422).json({ ok: false, error: 'Event trucking company or container could not be verified.' });
    }

    const nextStatus = String(mapping.shipmentStatus || '').trim();
    const nextAvailability = nextStatus || load.availabilityStatus || '';

    await new Promise((resolve, reject) => {
      db.run(
        `UPDATE loads
         SET status = COALESCE(NULLIF(?, ''), status),
             availabilityStatus = COALESCE(NULLIF(?, ''), availabilityStatus),
             chassisNumber = COALESCE(NULLIF(?, ''), chassisNumber)
         WHERE id = ?`,
        [
          nextStatus,
          nextAvailability,
          sourceEvent.chsId || sourceEvent.chassisNumber || '',
          load.id,
        ],
        (err) => (err ? reject(err) : resolve())
      );
    });

    res.json({
      ok: true,
      loadId: load.id,
      containerNumber: load.containerNumber,
      status: nextStatus || load.status,
      availabilityStatus: nextAvailability,
    });
  } catch (error) {
    console.error('Port Houston event callback failed:', error.message);
    res.status(500).json({ ok: false, error: 'Failed to process Port Houston event.' });
  }
});

app.post('/api/port-houston/eir-upload', requirePortHoustonInternalToken, upload.single('file'), async (req, res) => {
  const category = String(req.body.category || 'Other').trim() || 'Other';
  const mapping = {
    containerNumber: req.body.containerNumber || '',
    billOfLading: req.body.billOfLading || '',
    companyId: req.body.companyId || '',
    scac: req.body.scac || '',
  };

  if (!req.file) {
    return res.status(400).json({ ok: false, error: 'No EIR file uploaded.' });
  }

  try {
    const load = await findLoadForPortHoustonMapping(mapping);
    if (!load) {
      fs.unlink(req.file.path, () => {});
      return res.status(404).json({
        ok: false,
        error: 'No matching load found for EIR upload.',
        mapping,
      });
    }

    const credentials = { ...await getCompanyPortHoustonCredentials(load.companyId), containerNumber: load.containerNumber };
    const requestedNumber = String(req.body.transactionNumber || '').trim();
    const verified = await getGateTransactionsByNumbers([requestedNumber], credentials);
    const transaction = verified.transactions.find(item => String(item.nbr) === requestedNumber && getPortHoustonEirCategory(item) === category);
    if (!transaction) {
      fs.unlink(req.file.path, () => {});
      return res.status(422).json({ ok: false, error: 'EIR transaction does not match this company and container.' });
    }
    const metadata = portHoustonDocumentMetadata(transaction, credentials.scac, load.containerNumber);
    const id = uuidv4();
    const uploadedAt = new Date().toISOString();
    const savedPath = req.file.path;
    const transactionNumber = String(req.body.transactionNumber || req.body.transactionGkey || '').trim();
    const savedName = req.file.originalname || `${category.replace(/\s+/g, '-').toLowerCase()}-${transactionNumber || id}.pdf`;
    const size = `${(fs.statSync(savedPath).size / 1024).toFixed(1)} KB`;

    if (transactionNumber) {
      const existing = await new Promise((resolve, reject) => {
        db.get(
          `SELECT * FROM documents
           WHERE loadId = ? AND category = ? AND json_valid(portHoustonMetadataJson) AND json_extract(portHoustonMetadataJson, '$.transactionNumber') = ?
           ORDER BY uploadedAt DESC LIMIT 1`,
          [load.id, category, transactionNumber],
          (err, row) => (err ? reject(err) : resolve(row || null))
        );
      });
      if (existing && isPortHoustonDocumentVisible({ ...existing, companyPortHoustonScac: credentials.scac, loadContainerNumber: load.containerNumber })) {
        fs.unlink(savedPath, () => {});
        return res.json({ ok: true, duplicate: true, document: existing });
      }
    }

    await new Promise((resolve, reject) => {
      db.run(
        `INSERT INTO documents (id, loadId, name, size, type, category, filePath, uploadedAt, portHoustonMetadataJson)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          load.id,
          savedName,
          size,
          req.file.mimetype || 'application/pdf',
          category,
          savedPath,
          uploadedAt,
          metadata,
        ],
        (err) => (err ? reject(err) : resolve())
      );
    });

    res.json({
      ok: true,
      document: {
        id,
        loadId: load.id,
        name: savedName,
        size,
        type: req.file.mimetype || 'application/pdf',
        category,
        url: `/uploads/${path.basename(savedPath)}`,
        uploadedAt,
      },
    });
  } catch (error) {
    console.error('Port Houston EIR upload failed:', error.message);
    if (req.file?.path) fs.unlink(req.file.path, () => {});
    res.status(error.status || 500).json({ ok: false, error: 'Failed to save verified Port Houston EIR.' });
  }
});

const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please try again later.' },
});

const ownerResetRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many password reset attempts. Please try again later.' },
});

const registerRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many registration attempts. Please try again later.' },
});

const authenticate = createAccountAuthenticator(db, JWT_SECRET, { ownerEmail: PORTFLOW_OWNER_EMAIL });

const normalizeRole = (role) => String(role || '').trim().toLowerCase();
const adminRoles = new Set(['admin', 'owner', 'carrier']);
const staffRoles = new Set(['dispatcher', 'payroll', 'admin', 'manager']);
const dispatchLocationRoles = new Set(['dispatcher', 'manager', ...adminRoles]);
const movePayRoles = new Set(['dispatcher', 'payroll', 'manager', ...adminRoles]);
const isPortFlowOwner = (user = {}) =>
  normalizeRole(user.role) === 'owner' || String(user.email || '').trim().toLowerCase() === PORTFLOW_OWNER_EMAIL;
const requireRoles = (allowedRoles) => (req, res, next) => {
  const role = normalizeRole(req.user?.role);
  if (allowedRoles.has(role)) {
    next();
    return;
  }

  res.status(403).json({ error: 'You do not have permission to access this area.' });
};
const requireTenantOwner = (req, res, next) => {
  if (isPortFlowOwner(req.user)) {
    next();
    return;
  }

  res.status(403).json({ error: 'Tenant Management is only available to the PortFlow owner.' });
};

// The configured owner email is a legacy owner identity; ordinary tenant users
// must not claim it through staff/driver creation or credential edits.
const protectOwnerEmail = (req, res, next) => {
  if (String(req.body?.email || '').trim().toLowerCase() === PORTFLOW_OWNER_EMAIL && !isPortFlowOwner(req.user)) {
    return res.status(403).json({ error: 'This email is reserved for the PortFlow owner.' });
  }
  next();
};

app.use('/api', createAccountAccessRoutes(db, { authenticate, requireTenantOwner }));

app.use('/api/invoices', authenticate, createInvoiceRoutes(db));
app.use('/api/driver-app', createDriverAppRoutes(db, authenticate));
app.use('/api/driver-settlements', authenticate, createDriverSettlementRoutes(db));
app.use('/api/driver-pods', authenticate, createDriverPodRoutes(db, { uploadsDir, audit: writeAuditLog }));
app.use('/api/analytics', authenticate, createAnalyticsRoutes(db));
app.use('/api/payroll', authenticate, createPayrollRoutes(db));
app.use('/api/ai', authenticate, createAiAnalyticsRoutes(db));

app.post('/api/demo-requests', registerRateLimiter, (req, res) => {
  const companyName = String(req.body?.companyName || '').trim();
  const contactName = String(req.body?.contactName || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const phone = String(req.body?.phone || '').trim();
  const message = String(req.body?.message || '').trim();

  if (!companyName || !email) {
    return res.status(400).json({ error: 'Company name and email are required.' });
  }

  const id = uuidv4();
  const createdAt = new Date().toISOString();
  db.run(
    `INSERT INTO demo_requests (id, companyName, contactName, email, phone, message, status, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, companyName, contactName, email, phone, message, 'New', createdAt, createdAt],
    (err) => {
      if (err) {
        console.error('Demo request insert error:', err.message);
        return res.status(500).json({ error: 'Failed to save demo request.' });
      }

      res.json({ ok: true, id, message: 'Demo request received.' });
    }
  );
});

app.get('/api/tenant-management/companies', authenticate, requireTenantOwner, (_req, res) => {
  db.all(
    `SELECT
       c.id,
       c.name,
       c.email,
       c.portHoustonScac,
       (SELECT CASE WHEN a.pending=0 THEN 'Activated'
         WHEN EXISTS (SELECT 1 FROM account_tokens t WHERE t.userId=a.userId AND t.purpose='invite' AND t.consumedAt IS NULL AND t.sentAt IS NOT NULL AND t.expiresAt > CAST(strftime('%s','now') AS INTEGER)*1000) THEN 'Invitation sent'
         ELSE 'Invitation needed' END
         FROM account_access a JOIN users au ON au.id=a.userId WHERE au.companyId=c.id AND a.invitedAt IS NOT NULL LIMIT 1) AS invitationStatus,
       COALESCE(c.serviceStatus, 'Active') AS serviceStatus,
       COALESCE(c.subscriptionPlan, 'Demo') AS subscriptionPlan,
       COALESCE(c.subscriptionNotes, '') AS subscriptionNotes,
       c.createdAt,
       c.tenantUpdatedAt,
       COUNT(DISTINCT u.id) AS usersCount,
       COUNT(DISTINCT l.id) AS loadsCount
     FROM companies c
     LEFT JOIN users u ON u.companyId = c.id
     LEFT JOIN loads l ON l.companyId = c.id
     GROUP BY c.id
     ORDER BY c.createdAt DESC`,
    [],
    (err, rows) => {
      if (err) {
        console.error('Tenant list error:', err.message);
        return res.status(500).json({ error: 'Failed to load tenants.' });
      }

      res.json(rows || []);
    }
  );
});

app.put('/api/tenant-management/companies/:id', authenticate, requireTenantOwner, (req, res) => {
  const { id } = req.params;
  const serviceStatus = String(req.body?.serviceStatus || 'Active').trim();
  const subscriptionPlan = String(req.body?.subscriptionPlan || 'Demo').trim();
  const subscriptionNotes = String(req.body?.subscriptionNotes || '').trim();
  const allowedStatuses = new Set(['Active', 'Trial', 'Past Due', 'Suspended', 'Canceled']);

  if (!allowedStatuses.has(serviceStatus)) {
    return res.status(400).json({ error: 'Invalid tenant status.' });
  }

  const tenantUpdatedAt = new Date().toISOString();
  db.run(
    `UPDATE companies
     SET serviceStatus = ?, subscriptionPlan = ?, subscriptionNotes = ?, tenantUpdatedAt = ?
     WHERE id = ?`,
    [serviceStatus, subscriptionPlan, subscriptionNotes, tenantUpdatedAt, id],
    function updateTenant(err) {
      if (err) {
        console.error('Tenant update error:', err.message);
        return res.status(500).json({ error: 'Failed to update tenant.' });
      }

      if (this.changes === 0) {
        return res.status(404).json({ error: 'Tenant not found.' });
      }

      const isEnabledStatus = serviceStatus === 'Active' || serviceStatus === 'Trial';
      db.run(
        `UPDATE users SET isActive = CASE WHEN EXISTS (SELECT 1 FROM account_access a WHERE a.userId=users.id AND a.pending=1) THEN 0 ELSE ? END WHERE companyId = ? AND role != 'owner'`,
        [isEnabledStatus ? 1 : 0, id],
        (userErr) => {
          if (userErr) {
            console.error('Tenant user status update error:', userErr.message);
            return res.status(500).json({ error: 'Tenant updated, but user access could not be synced.' });
          }

          res.json({ ok: true, id, serviceStatus, subscriptionPlan, subscriptionNotes, tenantUpdatedAt });
        }
      );
    }
  );
});

app.get('/api/tenant-management/demo-requests', authenticate, requireTenantOwner, (_req, res) => {
  db.all(
    `SELECT * FROM demo_requests ORDER BY createdAt DESC`,
    [],
    (err, rows) => {
      if (err) {
        console.error('Demo request list error:', err.message);
        return res.status(500).json({ error: 'Failed to load demo requests.' });
      }

      res.json(rows || []);
    }
  );
});

app.put('/api/tenant-management/demo-requests/:id', authenticate, requireTenantOwner, (req, res) => {
  const { id } = req.params;
  const status = String(req.body?.status || 'New').trim();
  const allowedStatuses = new Set(['New', 'Contacted', 'Approved', 'Closed']);

  if (!allowedStatuses.has(status)) {
    return res.status(400).json({ error: 'Invalid demo request status.' });
  }

  db.run(
    `UPDATE demo_requests SET status = ?, updatedAt = ? WHERE id = ?`,
    [status, new Date().toISOString(), id],
    function updateDemoRequest(err) {
      if (err) {
        console.error('Demo request update error:', err.message);
        return res.status(500).json({ error: 'Failed to update demo request.' });
      }

      if (this.changes === 0) {
        return res.status(404).json({ error: 'Demo request not found.' });
      }

      res.json({ ok: true, id, status });
    }
  );
});

const fuelAccessRoles = new Set(['dispatcher', 'payroll', 'manager', ...adminRoles]);
const getFuelReceiptUrl = (fuel = {}) =>
  fuel.receiptImagePath ? `/api/fuel/${encodeURIComponent(fuel.id)}/receipt` : '';
const mapFuelTransaction = (row = {}) => {
  const amountPaid = Number(row.amountPaid || 0);
  const gallons = Number(row.gallons || 0);
  return {
    id: row.id,
    companyId: row.companyId,
    driverId: row.driverId,
    truckId: row.truckId || '',
    dateTime: row.dateTime,
    amountPaid,
    gallons,
    pricePerGallon: gallons > 0 ? amountPaid / gallons : 0,
    fuelStation: row.fuelStation || '',
    loadNumber: row.loadNumber || '',
    receiptImageUrl: getFuelReceiptUrl(row),
    receiptOriginalName: row.receiptOriginalName || '',
    receiptMimeType: row.receiptMimeType || '',
    createdAt: row.createdAt,
    driverName: row.driverName || '',
  };
};
const parsePositiveFuelNumber = (value) => {
  const numeric = Number(String(value ?? '').replace(/[$,\s]/g, ''));
  return Number.isFinite(numeric) ? numeric : NaN;
};

app.post('/api/fuel', authenticate, upload.single('receipt'), (req, res) => {
  const role = normalizeRole(req.user?.role);
  const companyId = req.company.companyId;
  const driverId = String(req.body.driverId || req.user?.driverId || '').trim();
  const truckId = String(req.body.truckId || '').trim().slice(0, 80);
  const dateTime = String(req.body.dateTime || new Date().toISOString()).trim();
  const amountPaid = parsePositiveFuelNumber(req.body.amountPaid);
  const gallons = parsePositiveFuelNumber(req.body.gallons);
  const fuelStation = String(req.body.fuelStation || '').trim().slice(0, 180);
  const loadNumber = String(req.body.loadNumber || '').trim().slice(0, 80);

  if (role === 'driver' && driverId !== String(req.user?.driverId || '').trim()) {
    return res.status(403).json({ error: 'Drivers can only add fuel for their own account.' });
  }

  if (!driverId) {
    return res.status(400).json({ error: 'Driver is required.' });
  }

  if (!Number.isFinite(amountPaid) || amountPaid <= 0) {
    return res.status(400).json({ error: 'Total amount must be greater than zero.' });
  }

  if (!Number.isFinite(gallons) || gallons <= 0) {
    return res.status(400).json({ error: 'Gallons must be greater than zero.' });
  }

  const id = uuidv4();
  const createdAt = new Date().toISOString();
  const receiptPath = req.file?.path || '';
  const receiptOriginalName = req.file?.originalname || '';
  const receiptMimeType = req.file?.mimetype || '';

  db.get(
    `SELECT id, name FROM drivers WHERE id = ? AND companyId = ?`,
    [driverId, companyId],
    (driverErr, driver) => {
      if (driverErr) {
        console.error('Fuel driver lookup error:', driverErr.message);
        return res.status(500).json({ error: 'Failed to validate driver.' });
      }

      if (!driver) {
        return res.status(404).json({ error: 'Driver not found.' });
      }

      db.run(
        `INSERT INTO fuel_transactions (
           id, companyId, driverId, truckId, dateTime, amountPaid, gallons,
           fuelStation, loadNumber, receiptImagePath, receiptOriginalName,
           receiptMimeType, createdAt
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          companyId,
          driverId,
          truckId,
          dateTime,
          amountPaid,
          gallons,
          fuelStation,
          loadNumber,
          receiptPath,
          receiptOriginalName,
          receiptMimeType,
          createdAt,
        ],
        function (insertErr) {
          if (insertErr) {
            console.error('Fuel insert error:', insertErr.message);
            return res.status(500).json({ error: 'Failed to save fuel transaction.' });
          }

          const transaction = mapFuelTransaction({
            id,
            companyId,
            driverId,
            driverName: driver.name,
            truckId,
            dateTime,
            amountPaid,
            gallons,
            fuelStation,
            loadNumber,
            receiptImagePath: receiptPath,
            receiptOriginalName,
            receiptMimeType,
            createdAt,
          });

          writeAuditLog(req, {
            action: 'CREATE_FUEL_TRANSACTION',
            entityType: 'FUEL',
            entityId: id,
            entityLabel: `${driverId} ${fuelStation || ''}`.trim(),
            oldValue: null,
            newValue: transaction,
            changedFields: {
              amountPaid: { oldValue: '', newValue: amountPaid },
              gallons: { oldValue: '', newValue: gallons },
            },
          });

          return res.status(201).json(transaction);
        }
      );
    }
  );
});

app.get('/api/fuel/summary', authenticate, requireRoles(fuelAccessRoles), (req, res) => {
  const companyId = req.company.companyId;
  const { from = '', to = '', driverId = '', truckId = '' } = req.query;
  const clauses = ['f.companyId = ?'];
  const params = [companyId];

  if (from) {
    clauses.push('date(f.dateTime) >= date(?)');
    params.push(String(from));
  }
  if (to) {
    clauses.push('date(f.dateTime) <= date(?)');
    params.push(String(to));
  }
  if (driverId) {
    clauses.push('f.driverId = ?');
    params.push(String(driverId));
  }
  if (truckId) {
    clauses.push('LOWER(f.truckId) LIKE LOWER(?)');
    params.push(`%${String(truckId)}%`);
  }

  const where = clauses.join(' AND ');

  db.all(
    `SELECT f.*, d.name AS driverName
     FROM fuel_transactions f
     LEFT JOIN drivers d ON d.id = f.driverId AND d.companyId = f.companyId
     WHERE ${where}
     ORDER BY f.dateTime DESC`,
    params,
    (err, rows = []) => {
      if (err) {
        console.error('Fuel summary error:', err.message);
        return res.status(500).json({ error: 'Failed to load fuel summary.' });
      }

      const transactions = rows.map(mapFuelTransaction);
      const totalFuelSpend = transactions.reduce((sum, item) => sum + item.amountPaid, 0);
      const totalGallons = transactions.reduce((sum, item) => sum + item.gallons, 0);
      const weeklyTotalsMap = transactions.reduce((map, item) => {
        const transactionDate = new Date(item.dateTime);
        if (Number.isNaN(transactionDate.getTime())) return map;

        const weekStartDate = new Date(transactionDate);
        const day = weekStartDate.getDay();
        weekStartDate.setHours(0, 0, 0, 0);
        weekStartDate.setDate(weekStartDate.getDate() - day);

        const weekEndDate = new Date(weekStartDate);
        weekEndDate.setDate(weekStartDate.getDate() + 6);

        const weekStart = weekStartDate.toISOString().slice(0, 10);
        const weekEnd = weekEndDate.toISOString().slice(0, 10);
        const existing = map.get(weekStart) || {
          weekStart,
          weekEnd,
          totalFuelSpend: 0,
          totalGallons: 0,
          count: 0,
          dailyTotals: Array.from({ length: 7 }, (_, index) => {
            const date = new Date(weekStartDate);
            date.setDate(weekStartDate.getDate() + index);
            return {
              date: date.toISOString().slice(0, 10),
              dayName: date.toLocaleDateString('en-US', { weekday: 'long' }),
              totalFuelSpend: 0,
              totalGallons: 0,
              count: 0,
            };
          }),
        };

        existing.totalFuelSpend += item.amountPaid;
        existing.totalGallons += item.gallons;
        existing.count += 1;
        const dailyTotal = existing.dailyTotals[day];
        if (dailyTotal) {
          dailyTotal.totalFuelSpend += item.amountPaid;
          dailyTotal.totalGallons += item.gallons;
          dailyTotal.count += 1;
        }
        map.set(weekStart, existing);
        return map;
      }, new Map());

      const weeklyTotals = Array.from(weeklyTotalsMap.values())
        .map((week) => ({
          ...week,
          averagePricePerGallon: week.totalGallons > 0 ? week.totalFuelSpend / week.totalGallons : 0,
          dailyTotals: (week.dailyTotals || []).map((day) => ({
            ...day,
            averagePricePerGallon: day.totalGallons > 0 ? day.totalFuelSpend / day.totalGallons : 0,
          })),
        }))
        .sort((a, b) => String(b.weekStart).localeCompare(String(a.weekStart)));

      return res.json({
        totalFuelSpend,
        totalGallons,
        averagePricePerGallon: totalGallons > 0 ? totalFuelSpend / totalGallons : 0,
        count: transactions.length,
        weeklyTotals,
        transactions,
      });
    }
  );
});

app.get('/api/fuel/driver/:id', authenticate, (req, res) => {
  const companyId = req.company.companyId;
  const requestedDriverId = String(req.params.id || '').trim();
  const role = normalizeRole(req.user?.role);

  if (role === 'driver' && requestedDriverId !== String(req.user?.driverId || '').trim()) {
    return res.status(403).json({ error: 'Drivers can only view their own fuel history.' });
  }

  if (role !== 'driver' && !fuelAccessRoles.has(role)) {
    return res.status(403).json({ error: 'You do not have permission to view fuel history.' });
  }

  db.all(
    `SELECT f.*, d.name AS driverName
     FROM fuel_transactions f
     LEFT JOIN drivers d ON d.id = f.driverId AND d.companyId = f.companyId
     WHERE f.companyId = ? AND f.driverId = ?
     ORDER BY f.dateTime DESC`,
    [companyId, requestedDriverId],
    (err, rows = []) => {
      if (err) {
        console.error('Fuel driver history error:', err.message);
        return res.status(500).json({ error: 'Failed to load fuel history.' });
      }

      return res.json(rows.map(mapFuelTransaction));
    }
  );
});

app.get('/api/fuel/:id/receipt', authenticate, (req, res) => {
  const companyId = req.company.companyId;
  const fuelId = String(req.params.id || '').trim();
  const role = normalizeRole(req.user?.role);
  const driverId = String(req.user?.driverId || '').trim();
  const roleClause = role === 'driver' ? ' AND f.driverId = ?' : '';
  const params = role === 'driver' ? [fuelId, companyId, driverId] : [fuelId, companyId];

  if (role !== 'driver' && !fuelAccessRoles.has(role)) {
    return res.status(403).json({ error: 'You do not have permission to open this receipt.' });
  }

  db.get(
    `SELECT f.*
     FROM fuel_transactions f
     WHERE f.id = ? AND f.companyId = ?${roleClause}`,
    params,
    (err, fuel) => {
      if (err) {
        console.error('Fuel receipt lookup error:', err.message);
        return res.status(500).json({ error: 'Failed to open receipt.' });
      }

      if (!fuel?.receiptImagePath || !fs.existsSync(fuel.receiptImagePath)) {
        return res.status(404).json({ error: 'Receipt not found.' });
      }

      res.setHeader('Content-Type', fuel.receiptMimeType || getMimeTypeFromName(fuel.receiptOriginalName || 'receipt.jpg'));
      return res.sendFile(path.resolve(fuel.receiptImagePath));
    }
  );
});

app.get('/api/company-logo/:filename', (req, res) => {
  const filename = path.basename(req.params.filename);
  const logoPath = path.join(uploadsDir, filename);

  if (!fs.existsSync(logoPath)) {
    return res.status(404).json({ error: 'Logo not found' });
  }

  res.setHeader('Content-Type', getMimeTypeFromName(filename));
  res.setHeader('Cache-Control', 'public, max-age=3600');
  return res.sendFile(path.resolve(logoPath));
});

app.get('/uploads/:filename', authenticate, (req, res) => {
  const companyId = req.company.companyId;
  const filename = path.basename(req.params.filename);

  db.get(
    `SELECT d.*, ${portHoustonDocumentScopeColumns}
     FROM documents d
     JOIN loads l ON l.id = d.loadId
     JOIN companies c ON c.id = l.companyId
     WHERE l.companyId = ?
       AND d.filePath LIKE ?`,
    [companyId, `%${filename}`],
    (err, doc) => {
      if (err) {
        console.error('Error checking upload access:', err.message);
        return res.status(500).json({ error: 'Failed to open file' });
      }

      if (!doc || !isPortHoustonDocumentVisible(doc) || !doc.filePath || !fs.existsSync(doc.filePath)) {
        return res.status(404).json({ error: 'File not found' });
      }

      return res.sendFile(path.resolve(doc.filePath));
    }
  );
});

app.get('/api/company', authenticate, (req, res) => {
  const companyId = req.company.companyId;

  db.get(
    `SELECT ${companyProfileSelect} FROM companies WHERE id = ?`,
    [companyId],
    (err, company) => {
      if (err) {
        console.error('Company profile lookup error:', err.message);
        return res.status(500).json({ error: 'Failed to load company profile' });
      }

      if (!company) {
        return res.status(404).json({ error: 'Company not found' });
      }

      res.json(getCompanyPayload(company));
    }
  );
});

app.put('/api/company/profile', authenticate, requireRoles(adminRoles), (req, res) => {
  const companyId = req.company.companyId;
  const name = String(req.body.name || '').trim().slice(0, 120);
  const invoiceAddress = String(req.body.invoiceAddress || '').trim().slice(0, 500);

  if (!name) {
    return res.status(400).json({ error: 'Company name is required.' });
  }

  db.run(
    `UPDATE companies
     SET name = ?, invoiceAddress = ?
     WHERE id = ?`,
    [name, invoiceAddress, companyId],
    function (err) {
      if (err) {
        console.error('Company profile update error:', err.message);
        return res.status(500).json({ error: 'Failed to save company profile.' });
      }

      db.get(
        `SELECT ${companyProfileSelect} FROM companies WHERE id = ?`,
        [companyId],
        (lookupErr, company) => {
          if (lookupErr || !company) {
            console.error('Company profile refresh error:', lookupErr?.message);
            return res.status(500).json({ error: 'Profile saved, but profile refresh failed.' });
          }

          writeAuditLog(req, {
            action: 'UPDATE_COMPANY_PROFILE',
            entityType: 'COMPANY',
            entityId: companyId,
            entityLabel: company.name,
            oldValue: null,
            newValue: { name, invoiceAddress },
            changedFields: {
              name: { oldValue: '', newValue: name },
              invoiceAddress: { oldValue: '', newValue: invoiceAddress },
            },
          });

          res.json(getCompanyPayload(company));
        }
      );
    }
  );
});

app.put('/api/company/invoice-branding', authenticate, requireRoles(adminRoles), (req, res) => {
  const companyId = req.company.companyId;
  const invoiceName = String(req.body.invoiceName || '').trim().slice(0, 120);
  const invoiceAddress = String(req.body.invoiceAddress || '').trim().slice(0, 500);
  const settlementCompanyName = String(req.body.settlementCompanyName || invoiceName).trim().slice(0, 120);
  const invoiceSettings = normalizeInvoiceSettings(req.body.invoiceSettings);

  if (!invoiceName) {
    return res.status(400).json({ error: 'Invoice company name is required.' });
  }

  db.run(
    `UPDATE companies
     SET invoiceName = ?, invoiceAddress = ?, settlementCompanyName = ?, invoiceSettingsJson = ?
     WHERE id = ?`,
    [invoiceName, invoiceAddress, settlementCompanyName, JSON.stringify(invoiceSettings), companyId],
    function (err) {
      if (err) {
        console.error('Invoice branding update error:', err.message);
        return res.status(500).json({ error: 'Failed to save invoice branding.' });
      }

      db.get(
        `SELECT ${companyProfileSelect} FROM companies WHERE id = ?`,
        [companyId],
        (lookupErr, company) => {
          if (lookupErr || !company) {
            console.error('Invoice branding lookup error:', lookupErr?.message);
            return res.status(500).json({ error: 'Branding saved, but profile refresh failed.' });
          }

          writeAuditLog(req, {
            action: 'UPDATE_INVOICE_BRANDING',
            entityType: 'COMPANY',
            entityId: companyId,
            entityLabel: company.name,
            oldValue: null,
            newValue: { invoiceName, invoiceAddress, settlementCompanyName, invoiceSettings },
            changedFields: {
              invoiceName: { oldValue: '', newValue: invoiceName },
              invoiceAddress: { oldValue: '', newValue: invoiceAddress },
              settlementCompanyName: { oldValue: '', newValue: settlementCompanyName },
            },
          });

          res.json(getCompanyPayload(company));
        }
      );
    }
  );
});

app.put('/api/company/pod-settings', authenticate, requireRoles(adminRoles), (req, res) => {
  const companyId = req.company.companyId;
  const nextSettings = {
    ...defaultPodSettings,
    showCompanyInfo: isTruthy(req.body.showCompanyInfo),
    showCustomerInfo: req.body.showCustomerInfo === undefined ? true : isTruthy(req.body.showCustomerInfo),
    showPickup: req.body.showPickup === undefined ? true : isTruthy(req.body.showPickup),
    showDelivery: req.body.showDelivery === undefined ? true : isTruthy(req.body.showDelivery),
    showReturn: req.body.showReturn === undefined ? true : isTruthy(req.body.showReturn),
    showDriverTruck: req.body.showDriverTruck === undefined ? true : isTruthy(req.body.showDriverTruck),
    showSignatures: req.body.showSignatures === undefined ? true : isTruthy(req.body.showSignatures),
  };

  db.run(
    `UPDATE companies
     SET podSettingsJson = ?
     WHERE id = ?`,
    [JSON.stringify(nextSettings), companyId],
    function (err) {
      if (err) {
        console.error('POD settings update error:', err.message);
        return res.status(500).json({ error: 'Failed to save POD settings.' });
      }

      db.get(
        `SELECT ${companyProfileSelect} FROM companies WHERE id = ?`,
        [companyId],
        (lookupErr, company) => {
          if (lookupErr || !company) {
            console.error('POD settings lookup error:', lookupErr?.message);
            return res.status(500).json({ error: 'POD settings saved, but profile refresh failed.' });
          }

          writeAuditLog(req, {
            action: 'UPDATE_POD_SETTINGS',
            entityType: 'COMPANY',
            entityId: companyId,
            entityLabel: company.name,
            oldValue: null,
            newValue: nextSettings,
            changedFields: Object.fromEntries(
              Object.entries(nextSettings).map(([key, value]) => [key, { oldValue: '', newValue: value }])
            ),
          });

          res.json(getCompanyPayload(company));
        }
      );
    }
  );
});

app.put('/api/company/analytics-settings', authenticate, requireRoles(adminRoles), (req, res) => {
  const companyId = req.company.companyId;
  const companyTimezone = String(req.body?.companyTimezone || 'America/Chicago').trim() || 'America/Chicago';
  const allowAiAnalytics = isTruthy(req.body?.allowAiAnalytics) ? 1 : 0;

  db.run(
    `UPDATE companies
     SET companyTimezone = ?, allowAiAnalytics = ?
     WHERE id = ?`,
    [companyTimezone, allowAiAnalytics, companyId],
    function (err) {
      if (err) {
        console.error('Analytics settings update error:', err.message);
        return res.status(500).json({ error: 'Failed to save analytics settings.' });
      }
      if (this.changes === 0) {
        return res.status(404).json({ error: 'Company not found.' });
      }
      db.get(
        `SELECT ${companyProfileSelect} FROM companies WHERE id = ?`,
        [companyId],
        (lookupErr, company) => {
          if (lookupErr || !company) {
            console.error('Analytics settings lookup error:', lookupErr?.message);
            return res.status(500).json({ error: 'Settings saved, but profile refresh failed.' });
          }
          writeAuditLog(req, {
            action: 'ANALYTICS_SETTINGS_CHANGED',
            entityType: 'COMPANY',
            entityId: companyId,
            entityLabel: company.name,
            oldValue: null,
            newValue: { companyTimezone, allowAiAnalytics: Boolean(allowAiAnalytics) },
          });
          res.json(getCompanyPayload(company));
        }
      );
    }
  );
});

app.put('/api/company/port-houston/scac', authenticate, requireRoles(adminRoles), (req, res) => {
  let scac;
  try { scac = requirePortHoustonScac(req.body.scac); }
  catch (error) { return res.status(422).json({ error: error.message }); }
  db.run('UPDATE companies SET portHoustonScac = ? WHERE id = ?', [scac, req.company.companyId], function (err) {
    if (err) return res.status(500).json({ error: 'Failed to save company SCAC.' });
    if (!this.changes) return res.status(404).json({ error: 'Company not found.' });
    writeAuditLog(req, { action: 'UPDATE_PORT_HOUSTON_SCAC', entityType: 'COMPANY', entityId: req.company.companyId, newValue: { scac } });
    res.json({ portHoustonScac: scac });
  });
});

app.put('/api/company/port-houston', authenticate, requireRoles(adminRoles), (req, res) => {
  const companyId = req.company.companyId;
  const submittedCredentials = req.body.credentials && typeof req.body.credentials === 'object'
    ? req.body.credentials
    : {
        bayportContainerTracking: {
          username: req.body.username,
          password: req.body.password,
        },
        barboursCutContainerTracking: {
          username: req.body.username,
          password: req.body.password,
        },
      };

  db.get(
    `SELECT portHoustonScac, portHoustonUsername, portHoustonPassword, portHoustonCredentialsJson FROM companies WHERE id = ?`,
    [companyId],
    (lookupErr, existingCompany) => {
      if (lookupErr) {
        console.error('Port Houston settings lookup error:', lookupErr.message);
        return res.status(500).json({ error: 'Failed to load Port Houston settings.' });
      }

      const existingCredentials = parsePortHoustonCredentials(existingCompany || {});
      const nextCredentials = portHoustonCredentialKeys.reduce((result, key) => {
        const submitted = submittedCredentials[key] || {};
        result[key] = submitted.clear
          ? { username: '', password: '' }
          : {
              username: String(submitted.username ?? existingCredentials[key]?.username ?? '').trim(),
              password: String(submitted.password || existingCredentials[key]?.password || ''),
            };
        return result;
      }, {});

      const primaryCredentials =
        pickPortHoustonCredentials(nextCredentials, 'bayportContainerTracking') ||
        pickPortHoustonCredentials(nextCredentials, 'barboursCutContainerTracking') ||
        {};

      const configuredCount = Object.values(nextCredentials).filter(
        (credential) => credential.username && credential.password
      ).length;

      const encryptedCredentials = portHoustonCredentialKeys.reduce((result, key) => {
        result[key] = {
          username: nextCredentials[key]?.username || '',
          password: encrypt(nextCredentials[key]?.password || ''),
        };
        return result;
      }, {});

      db.run(
        `UPDATE companies
         SET portHoustonUsername = ?, portHoustonPassword = ?, portHoustonCredentialsJson = ?
         WHERE id = ?`,
        [
          primaryCredentials.username || '',
          encrypt(primaryCredentials.password || ''),
          JSON.stringify(encryptedCredentials),
          companyId,
        ],
        function (updateErr) {
          if (updateErr) {
            console.error('Port Houston settings update error:', updateErr.message);
            return res.status(500).json({ error: 'Failed to save Port Houston settings.' });
          }

          db.get(
            `SELECT ${companyProfileSelect} FROM companies WHERE id = ?`,
            [companyId],
            (companyErr, company) => {
              if (companyErr || !company) {
                console.error('Port Houston company refresh error:', companyErr?.message);
                return res.status(500).json({ error: 'Settings saved, but profile refresh failed.' });
              }

              writeAuditLog(req, {
                action: 'UPDATE_PORT_HOUSTON_SETTINGS',
                entityType: 'COMPANY',
                entityId: companyId,
                entityLabel: company.name,
                oldValue: null,
                newValue: {
                  configuredCount,
                },
                changedFields: {
                  portHoustonCredentials: {
                    oldValue: '',
                    newValue: `${configuredCount} credential set${configuredCount === 1 ? '' : 's'} saved`,
                  },
                },
              });

              res.json(getCompanyPayload(company));
            }
          );
        }
      );
    }
  );
});

app.post('/api/company/logo', authenticate, upload.single('logo'), (req, res) => {
  const companyId = req.company.companyId;

  if (!req.file) {
    return res.status(400).json({ error: 'Please choose a logo file.' });
  }

  db.run(
    `UPDATE companies SET logoPath = ? WHERE id = ?`,
    [req.file.path, companyId],
    function (err) {
      if (err) {
        console.error('Company logo update error:', err.message);
        return res.status(500).json({ error: 'Failed to save company logo' });
      }

      db.get(
        `SELECT ${companyProfileSelect} FROM companies WHERE id = ?`,
        [companyId],
        (lookupErr, company) => {
          if (lookupErr || !company) {
            console.error('Company logo lookup error:', lookupErr?.message);
            return res.status(500).json({ error: 'Logo saved, but profile refresh failed' });
          }

          res.json(getCompanyPayload(company));
        }
      );
    }
  );
});

app.get('/api/audit-logs', authenticate, (req, res) => {
  const companyId = req.company.companyId;
  const access = getAuditAccessFilter(req.user?.role);

  if (!access) {
    return res.status(403).json({ error: 'You do not have permission to view audit logs.' });
  }

  db.all(
    `SELECT * FROM audit_logs
     WHERE companyId = ?${access.clause}
     ORDER BY createdAt DESC
     LIMIT 250`,
    [companyId, ...access.params],
    (err, rows = []) => {
      if (err) {
        console.error('Error fetching audit logs:', err.message);
        return res.status(500).json({ error: 'Failed to fetch audit logs' });
      }

      res.json(rows);
    }
  );
});

app.get('/api/loads/:id/audit-logs', authenticate, (req, res) => {
  const companyId = req.company.companyId;
  const loadId = req.params.id;
  const access = getAuditAccessFilter(req.user?.role);

  if (!access || req.user?.role === 'driver') {
    return res.status(403).json({ error: 'You do not have permission to view audit logs.' });
  }

  const loadAuditClause = ` AND (
    (entityType IN ('LOAD', 'DOCUMENT') AND entityId = ?)
    OR (entityType = 'LOAD_MOVE' AND entityId IN (
      SELECT id FROM load_moves WHERE companyId = ? AND loadId = ?
    ))
  )`;
  db.all(
    `SELECT * FROM audit_logs
     WHERE companyId = ?${loadAuditClause}${access.clause}
     ORDER BY createdAt DESC
     LIMIT 100`,
    [companyId, loadId, companyId, loadId, ...access.params],
    (err, rows = []) => {
      if (err) {
        console.error('Error fetching load audit logs:', err.message);
        return res.status(500).json({ error: 'Failed to fetch load audit logs' });
      }

      res.json(rows);
    }
  );
});

app.get('/api/port-houston/container/:containerNumber/availability', authenticate, async (req, res) => {
  const companyId = req.company.companyId;
  const containerNumber = String(req.params.containerNumber || '').trim().toUpperCase();
  const facility = getPortHoustonFacilityCode(req.query.facility || req.query.terminal || '');

  if (!containerNumber) {
    return res.status(400).json({ error: 'Container number is required.' });
  }

  try {
    const credentials = await getCompanyPortHoustonCredentials(companyId, facility);
    const result = await getContainerAvailability(containerNumber, credentials, facility);
    const log = await insertPortCheckLog({
      companyId,
      containerNumber,
      terminal: result.terminal || facility || '',
      requestType: 'CONTAINER_AVAILABILITY',
      status: 'SUCCESS',
      response: result,
      checkedByUserId: req.user?.id || '',
    });

    res.json({ ...result, checkedBy: req.user?.name || req.user?.email || '', checkedAt: log.checkedAt });
  } catch (error) {
    const status = error.status || 502;
    await insertPortCheckLog({
      companyId,
      containerNumber,
      requestType: 'CONTAINER_AVAILABILITY',
      status: 'ERROR',
      response: { error: error.message, code: error.code, details: error.response },
      checkedByUserId: req.user?.id || '',
    }).catch((logErr) => console.error('Port Houston log error:', logErr.message));
    res.status(status).json({ error: error.message, code: error.code || 'PORT_HOUSTON_ERROR', diagnostics: error.diagnostics });
  }
});

app.get('/api/port-houston/bol/:bolNumber/availability', authenticate, async (req, res) => {
  const companyId = req.company.companyId;
  const bolNumber = String(req.params.bolNumber || '').trim();
  const facility = getPortHoustonFacilityCode(req.query.facility || req.query.terminal || '');

  if (!bolNumber) {
    return res.status(400).json({ error: 'Bill of lading number is required.' });
  }

  try {
    const credentials = await getCompanyPortHoustonCredentials(companyId, facility);
    const result = await getBolAvailability(bolNumber, credentials, facility);
    const log = await insertPortCheckLog({
      companyId,
      requestType: 'BOL_AVAILABILITY',
      status: 'SUCCESS',
      response: result,
      checkedByUserId: req.user?.id || '',
    });

    res.json({ ...result, checkedBy: req.user?.name || req.user?.email || '', checkedAt: log.checkedAt });
  } catch (error) {
    const status = error.status || 502;
    await insertPortCheckLog({
      companyId,
      requestType: 'BOL_AVAILABILITY',
      status: 'ERROR',
      response: { error: error.message, code: error.code, details: error.response },
      checkedByUserId: req.user?.id || '',
    }).catch((logErr) => console.error('Port Houston log error:', logErr.message));
    res.status(status).json({ error: error.message, code: error.code || 'PORT_HOUSTON_ERROR', diagnostics: error.diagnostics });
  }
});

app.get('/api/port-houston/gate/:containerNumber', authenticate, async (req, res) => {
  const companyId = req.company.companyId;
  const containerNumber = String(req.params.containerNumber || '').trim().toUpperCase();
  const facility = getPortHoustonFacilityCode(req.query.facility || '');

  if (!containerNumber) {
    return res.status(400).json({ error: 'Container number is required.' });
  }

  try {
    const credentials = await getCompanyPortHoustonCredentials(companyId);
    const history = await getGateHistory(containerNumber, credentials, facility);
    const verified = await getGateTransactionsByContainer(containerNumber, credentials, facility);
    const result = scopePortHoustonGateHistory(history, verified.transactions);
    const log = await insertPortCheckLog({
      companyId,
      containerNumber,
      terminal: facility || 'ALL',
      requestType: 'GATE_HISTORY',
      status: 'SUCCESS',
      response: result,
      checkedByUserId: req.user?.id || '',
    });

    res.json({ ...result, facility: facility || 'ALL', checkedBy: req.user?.name || req.user?.email || '', checkedAt: log.checkedAt });
  } catch (error) {
    const status = error.status || 502;
    await insertPortCheckLog({
      companyId,
      containerNumber,
      requestType: 'GATE_HISTORY',
      status: 'ERROR',
      response: { error: error.message, code: error.code, details: error.response },
      checkedByUserId: req.user?.id || '',
    }).catch((logErr) => console.error('Port Houston log error:', logErr.message));
    res.status(status).json({ error: error.message, code: error.code || 'PORT_HOUSTON_ERROR', diagnostics: error.diagnostics });
  }
});

app.get('/api/port-houston/booking-lookup', authenticate, async (req, res) => {
  const bookingNumber = String(req.query.bookingNumber || '').trim();
  if (!validateBookingNumber(bookingNumber)) {
    return res.status(400).json({ error: 'Enter a valid Booking # (up to 64 letters, numbers, dots, dashes or slashes).' });
  }
  try {
    const credentials = await getCompanyPortHoustonCredentials(req.company.companyId);
    const result = await getBookingInquiry(bookingNumber, credentials);
    res.json(result);
  } catch (error) {
    // Never forward upstream bodies or credential diagnostics to the form.
    const denied = [401, 403].includes(error.status);
    res.status(502).json({ error: denied
      ? 'Port Houston did not authorize the booking lookup. Check the Orders service access in your integration settings.'
      : 'Unable to check this booking with Port Houston. Try again or enter the load details manually.' });
  }
});

app.get('/api/port-houston/load-lookup', authenticate, async (req, res) => {
  const companyId = req.company.companyId;
  const containerNumber = String(req.query.containerNumber || '').trim().toUpperCase();
  const bolNumber = String(req.query.bolNumber || '').trim();
  const terminal = String(req.query.terminal || '').trim();

  if (!containerNumber && !bolNumber) {
    return res.status(400).json({ error: 'Container number or BOL/reference number is required.' });
  }

  try {
    const credentials = await getCompanyPortHoustonCredentials(companyId, terminal);
    const facility = getPortHoustonFacilityCode(terminal);
    credentials.containerNumber = containerNumber;
    const [availability, bolAvailability] = await Promise.all([
      containerNumber ? getContainerAvailability(containerNumber, credentials, facility) : null,
      bolNumber ? getBolAvailability(bolNumber, credentials, facility) : null,
    ]);
    const primaryContainer =
      (availability?.found ? availability : null) ||
      bolAvailability?.containers?.find((item) => item?.containerNumber) ||
      bolAvailability?.containers?.[0] ||
      {};
    const statusSource = availability || primaryContainer;
    const lookupContainerNumber = containerNumber || primaryContainer.containerNumber || '';
    const gate = lookupContainerNumber ? await getGateHistory(lookupContainerNumber, credentials, facility) : null;
    const suggested = {
      containerNumber: lookupContainerNumber,
      containerSize: primaryContainer.containerSize || '',
      shipLine: primaryContainer.shipLine || '',
      bookingNumber: primaryContainer.bookingNumber || '',
      billOfLading: primaryContainer.billOfLading || bolNumber || '',
      sealNumber: primaryContainer.sealNumber || '',
      lastFreeDay: primaryContainer.lastFreeDay || '',
      availabilityStatus: typeof statusSource.available === 'boolean'
        ? statusSource.available
          ? 'Available'
          : 'Not Available'
        : '',
      portStatusReason: statusSource.statusReason || '',
      transitState: statusSource.transitState || '',
      stoppedRoad: statusSource.stoppedRoad ?? null,
      holdStatus: statusSource.holdStatus || '',
      terminal: statusSource.terminal || primaryContainer.terminal || facility || '',
      vesselName: primaryContainer.vesselName || '',
      timeIn: primaryContainer.timeIn || '',
      timeOut: primaryContainer.timeOut || '',
    };
    const response = {
      containerNumber: lookupContainerNumber,
      bolNumber,
      facility: facility || 'ALL',
      suggested,
      availability,
      bolAvailability,
      gate,
    };
    const log = await insertPortCheckLog({
      companyId,
      containerNumber: lookupContainerNumber,
      terminal: suggested.terminal || terminal || '',
      requestType: 'SMART_LOAD_LOOKUP',
      status: 'SUCCESS',
      response,
      checkedByUserId: req.user?.id || '',
    });

    res.json({ ...response, checkedBy: req.user?.name || req.user?.email || '', checkedAt: log.checkedAt });
  } catch (error) {
    const status = error.status || 502;
    await insertPortCheckLog({
      companyId,
      containerNumber,
      terminal,
      requestType: 'SMART_LOAD_LOOKUP',
      status: 'ERROR',
      response: { error: error.message, code: error.code, details: error.response },
      checkedByUserId: req.user?.id || '',
    }).catch((logErr) => console.error('Port Houston log error:', logErr.message));
    res.status(status).json({ error: error.message, code: error.code || 'PORT_HOUSTON_ERROR', diagnostics: error.diagnostics });
  }
});

app.get('/api/loads/:id/port-houston-check', authenticate, async (req, res) => {
  if (req.user?.role === 'driver') return res.status(403).json({error:'This information is available to office staff only.'});
  const companyId = req.company.companyId;
  const loadId = req.params.id;

  try {
    const load = await new Promise((resolve, reject) => {
      db.get(
        `SELECT * FROM loads WHERE id = ? AND companyId = ?`,
        [loadId, companyId],
        (err, row) => (err ? reject(err) : resolve(row))
      );
    });

    if (!load) {
      return res.status(404).json({ error: 'Load not found.' });
    }

    const containerNumber = String(load.containerNumber || '').trim().toUpperCase();
    const bolNumber = String(load.referenceNumber || load.poNumber || '').trim();

    if (!containerNumber && !bolNumber) {
      return res.status(400).json({ error: 'Container number or BOL/reference number is required for Port Houston check.' });
    }

    const facility = getLoadPortHoustonFacility(load);
    const credentials = await getCompanyPortHoustonCredentials(
      companyId,
      facility || `${load.pickup || ''} ${load.returnLocation || ''}`
    );
    credentials.containerNumber = containerNumber;
    const availability = containerNumber ? await getContainerAvailability(containerNumber, credentials, facility) : null;
    const bolAvailability = bolNumber ? await getBolAvailability(bolNumber, credentials, facility) : null;
    const gate = containerNumber ? await getGateHistory(containerNumber, credentials, facility) : null;
    const gateTransactionNumbers = extractGateTransactionNumbersFromHistory(gate);
    let gateTransactions = null;
    try {
      const containerGateTransactions = containerNumber
        ? await getGateTransactionsByContainer(containerNumber, credentials, facility)
        : null;
      let historyGateTransactions = null;
      if (gateTransactionNumbers.length) {
        try {
          historyGateTransactions = await getGateTransactionsByNumbers(gateTransactionNumbers, credentials, facility);
        } catch (historyLookupError) {
          if (!containerGateTransactions?.transactions?.length) throw historyLookupError;
          historyGateTransactions = {
            transactions: [],
            errors: [{ status: historyLookupError.status || '', message: historyLookupError.message }],
          };
        }
      }
      if (historyGateTransactions) historyGateTransactions.lookupMethod = 'equipment-history-nbr';

      gateTransactions = mergePortHoustonGateTransactions(
        containerGateTransactions,
        historyGateTransactions
      );
      gateTransactions.requestedContainerNumber = containerNumber;
      gateTransactions.requestedTransactionNumbers = (gateTransactions.transactions || []).map(item => item.nbr).filter(Boolean);
      gateTransactions.containerLookupEmpty = !containerGateTransactions?.transactions?.length;

      if (!gateTransactions.transactions.length) {
        gateTransactions = {
            ...gateTransactions,
            transactions: [],
            outEirTransaction: null,
            inEirTransaction: null,
            requestedContainerNumber: containerNumber,
            requestedTransactionNumbers: [],
            reason: containerNumber
              ? `No verified Port Houston gate transaction matched container ${containerNumber} and SCAC ${credentials.scac}.`
              : 'No container number was available for gate transaction lookup.',
          };
      }
    } catch (gateTransactionErr) {
      gateTransactions = {
        transactions: [],
        outEirTransaction: null,
        inEirTransaction: null,
        error: gateTransactionErr.message,
      };
    }

    const portDocumentSignals = getPortHoustonDocumentSignals({ gateTransactions });
    const outEirUrl = ''; // EIR links require a verified transaction and protected document route.
    const inEirUrl = '';
    const downloadedDocuments = [];
    const eirDownloadErrors = [];
    const eirDocumentDownloadEnabled = Boolean(process.env.PORT_HOUSTON_EIR_DOCUMENT_URL_PATTERN);

    for (const transaction of [
      gateTransactions?.outEirTransaction,
      gateTransactions?.inEirTransaction,
    ].filter(Boolean)) {
      const category = getPortHoustonEirCategory(transaction);
      const transactionId = getPortHoustonTransactionId(transaction);
      if (!category || !transactionId) continue;
      if (!eirDocumentDownloadEnabled) continue;

      try {
        const document = await downloadGateTransactionDocument(transactionId, credentials, transaction);
        const savedDoc = await saveScopedPortHoustonDocument(ensureDownloadedPortHoustonDocument, {
          loadId,
          companyId,
          category,
          transaction,
          document,
        });
        if (savedDoc) downloadedDocuments.push(savedDoc);
      } catch (downloadErr) {
        eirDownloadErrors.push({
          category,
          transactionId,
          message: downloadErr.message,
        });
      }
    }

    const generatedDocuments = [];
    for (const transaction of [
      gateTransactions?.outEirTransaction,
      gateTransactions?.inEirTransaction,
    ].filter(Boolean)) {
      const category = getPortHoustonEirCategory(transaction);
      const transactionId = getPortHoustonTransactionId(transaction);
      if (!category || !transactionId) continue;

      const alreadyHasOfficialDocument = downloadedDocuments.some((doc) =>
        String(doc.category || '').trim().toUpperCase() === category
      );
      if (alreadyHasOfficialDocument) continue;

      try {
        const generatedDoc = await saveScopedPortHoustonDocument(ensureGeneratedPortHoustonEirDocument, {
          loadId,
          companyId,
          category,
          transaction,
          load,
        });
        if (generatedDoc) generatedDocuments.push(generatedDoc);
      } catch (generateErr) {
        eirDownloadErrors.push({
          category,
          transactionId,
          message: `Generated EIR summary failed: ${generateErr.message}`,
        });
      }
    }

    const downloadedOutDoc = downloadedDocuments.find((doc) => doc.category === 'OUT EIR');
    const downloadedInDoc = downloadedDocuments.find((doc) => doc.category === 'IN EIR');
    const generatedOutDoc = generatedDocuments.find((doc) => doc.category === 'OUT EIR');
    const generatedInDoc = generatedDocuments.find((doc) => doc.category === 'IN EIR');
    const getPortHoustonDocumentUrl = (doc) =>
      doc?.id ? `/api/documents/${doc.id}/file` : doc?.url || '';
    const outTransactionId = getPortHoustonTransactionId(gateTransactions?.outEirTransaction);
    const inTransactionId = getPortHoustonTransactionId(gateTransactions?.inEirTransaction);
    const gateTransactionCount = gateTransactions?.transactions?.length || 0;
    const gateTransactionTypes = [
      gateTransactions?.outEirTransaction ? `OUT EIR ${outTransactionId || ''}`.trim() : '',
      gateTransactions?.inEirTransaction ? `IN EIR ${inTransactionId || ''}`.trim() : '',
    ].filter(Boolean).join(' and ');
    const eir = {
      out: downloadedOutDoc
        ? {
            url: getPortHoustonDocumentUrl(downloadedOutDoc),
            source: 'Port Houston',
            transactionNumber: outTransactionId,
          }
        : generatedOutDoc
        ? {
            url: getPortHoustonDocumentUrl(generatedOutDoc),
            source: 'Portflow Generated from Port Houston Data',
            transactionNumber: outTransactionId,
          }
        : outEirUrl
        ? {
            url: outEirUrl,
            source: 'Port Houston',
            transactionNumber: outTransactionId,
          }
        : null,
      in: downloadedInDoc
        ? {
            url: getPortHoustonDocumentUrl(downloadedInDoc),
            source: 'Port Houston',
            transactionNumber: inTransactionId,
          }
        : generatedInDoc
        ? {
            url: getPortHoustonDocumentUrl(generatedInDoc),
            source: 'Portflow Generated from Port Houston Data',
            transactionNumber: inTransactionId,
          }
        : inEirUrl
        ? {
            url: inEirUrl,
            source: 'Port Houston',
            transactionNumber: inTransactionId,
          }
        : null,
      hasPortDocuments: portDocumentSignals.hasDocuments,
      hasDigitalEirData: gateTransactionCount > 0,
      officialDocumentSource: 'Port Houston Customer Service Portal',
      transactionNumbers: portDocumentSignals.transactionNumbers,
      documentUrlsFound: portDocumentSignals.documentUrls.length,
      downloadedDocuments,
      generatedDocuments,
      downloadErrors: eirDownloadErrors,
      documentDownloadEnabled: eirDocumentDownloadEnabled,
      gateTransactionError: gateTransactions?.error || '',
      equipmentHistoryTransactionNumbers: (gateTransactions?.transactions || []).map(item => item.nbr).filter(Boolean),
      note: downloadedDocuments.length
        ? 'Port Houston EIR document was downloaded and synced to paperwork.'
        : generatedDocuments.length
          ? 'Portflow generated an EIR data summary from Port Houston gate transaction data and synced it to paperwork.'
        : outEirUrl || inEirUrl
          ? 'EIR document links were returned by Port Houston and synced to paperwork.'
          : gateTransactionCount
            ? `Port Houston returned digital EIR data${gateTransactionTypes ? ` including ${gateTransactionTypes}` : ''}. Official EIR documents are not available through the EVP API; retrieve the official document from the Port Houston Customer Service Portal.`
          : portDocumentSignals.hasDocuments
            ? `Port Houston found an EIR document flag on transaction ${portDocumentSignals.transactionNumbers.join(', ')}, but EVP does not provide the official EIR document link. Use the Port Houston Customer Service Portal.`
            : gateTransactions?.error
              ? `Gate transaction lookup failed: ${gateTransactions.error}`
              : gateTransactions?.reason
                ? gateTransactions.reason
              : gateTransactions?.transactions?.length === 0
                ? 'No Port Houston gate transaction was returned for this container.'
              : 'No EIR data was returned by Port Houston for this check.',
    };
    const response = {
      loadId,
      containerNumber,
      bolNumber,
      facility: facility || 'ALL',
      availability,
      bolAvailability,
      gate: scopePortHoustonGateHistory(gate, gateTransactions?.transactions),
      gateTransactions,
      eir,
    };

    const log = await insertPortCheckLog({
      companyId,
      loadId,
      containerNumber,
      terminal: availability?.terminal || facility || load.pickup || '',
      requestType: 'LOAD_PORT_CHECK',
      status: 'SUCCESS',
      response,
      checkedByUserId: req.user?.id || '',
    });

    const syncResult = await updateLoadFromPortHoustonCheck({
      load,
      companyId,
      availability,
      eir,
    });

    writeAuditLog(req, {
      action: 'PORT_HOUSTON_CHECK',
      entityType: 'LOAD',
      entityId: loadId,
      entityLabel: containerNumber || loadId,
      oldValue: null,
      newValue: {
        containerNumber,
        terminal: availability?.terminal || facility || '',
        requestedFacility: facility || 'ALL',
        available: availability?.available ?? null,
        availabilityStatus: syncResult.updatedLoad?.availabilityStatus || '',
        lastFreeDay: syncResult.updatedLoad?.lastFreeDay || '',
        syncedDocuments: syncResult.syncedDocuments?.map((doc) => doc.category) || [],
        checkedAt: log.checkedAt,
      },
      changedFields: {
        portHoustonCheck: {
          oldValue: '',
          newValue: `${containerNumber || bolNumber} checked at ${log.checkedAt}`,
        },
        ...syncResult.changedFields,
      },
    });

    res.json({
      ...response,
      updatedLoad: syncResult.updatedLoad,
      syncedDocuments: syncResult.syncedDocuments,
      checkedBy: req.user?.name || req.user?.email || '',
      checkedAt: log.checkedAt,
    });
  } catch (error) {
    const status = error.status || 502;
    await insertPortCheckLog({
      companyId,
      loadId,
      requestType: 'LOAD_PORT_CHECK',
      status: 'ERROR',
      response: { error: error.message, code: error.code, details: error.response },
      checkedByUserId: req.user?.id || '',
    }).catch((logErr) => console.error('Port Houston log error:', logErr.message));
    res.status(status).json({ error: error.message, code: error.code || 'PORT_HOUSTON_ERROR', diagnostics: error.diagnostics });
  }
});

app.get('/api/customers', authenticate, (req, res) => {
  const companyId = req.company.companyId;
  console.log('CUSTOMER ROUTE companyId:', companyId);

  db.all(
    `SELECT id, name, companyId
     FROM customers
     ORDER BY name ASC`,
    [],
    (err, allRows) => {
      if (err) {
        console.error('Error fetching all customers for debug:', err.message);
        return res.status(500).json({ error: err.message });
      }

      console.log('ALL CUSTOMERS IN DB:', allRows);

      db.all(
        `SELECT * FROM customers WHERE companyId = ? ORDER BY name ASC`,
        [companyId],
        (err, rows) => {
          if (err) {
            console.error('Error fetching customers:', err.message);
            return res.status(500).json({ error: err.message });
          }

          console.log('FILTERED CUSTOMERS:', rows);
          res.json(rows);
        }
      );
    }
  );
});
app.delete('/api/customers/:id', authenticate, (req, res) => {
  const companyId = req.company.companyId;
  const { id } = req.params;

  db.run(
    `DELETE FROM customers
     WHERE id = ? AND companyId = ?`,
    [id, companyId],
    function (err) {
      if (err) {
        console.error('Error deleting customer:', err.message);
        return res.status(500).json({ error: err.message });
      }

      if (this.changes === 0) {
        return res.status(404).json({ error: 'Customer not found' });
      }

      res.json({ success: true, changes: this.changes });
    }
  );
});

app.put('/api/users/:id/status', authenticate, requireRoles(adminRoles), (req, res) => {
  const companyId = req.company.companyId;
  const { id } = req.params;
  const { isActive } = req.body;

  db.run(
    `UPDATE users
     SET isActive = ?
     WHERE id = ? AND companyId = ?`,
    [isActive ? 1 : 0, id, companyId],
    function (err) {
      if (err) {
        console.error('Error updating user status:', err.message);
        return res.status(500).json({ error: err.message });
      }

      if (this.changes === 0) {
        return res.status(404).json({ error: 'User not found' });
      }

      res.json({ success: true, changes: this.changes });
    }
  );
});
app.put('/api/users/:id/role', authenticate, requireRoles(adminRoles), (req, res) => {
  const companyId = req.company.companyId;
  const { id } = req.params;
  const { role } = req.body;

  const normalizedRole = normalizeRole(role);

  if (!staffRoles.has(normalizedRole)) {
    return res.status(400).json({ error: 'Choose Dispatcher, Payroll, Admin, or Manager for staff users.' });
  }

  db.run(
    `UPDATE users
     SET role = ?
     WHERE id = ? AND companyId = ? AND role != 'driver'`,
    [normalizedRole, id, companyId],
    function (err) {
      if (err) {
        console.error('Error updating user role:', err.message);
        return res.status(500).json({ error: err.message });
      }

      if (this.changes === 0) {
        return res.status(404).json({ error: 'User not found' });
      }

      res.json({ success: true });
    }
  );
});

app.put('/api/users/:id/credentials', authenticate, protectOwnerEmail, requireRoles(adminRoles), (req, res) => {
  const companyId = req.company.companyId;
  const userId = String(req.params.id || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  if (!email) return res.status(400).json({ error: 'Email is required.' });
  if (!/^\S+@\S+\.\S+$/.test(email)) {
    return res.status(400).json({ error: 'Enter a valid email address.' });
  }
  if (password && password.length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters.' });
  }

  db.get(
    `SELECT id, name, email, role, driverId FROM users WHERE id = ? AND companyId = ?`,
    [userId, companyId],
    async (lookupErr, existingUser) => {
      if (lookupErr) return res.status(500).json({ error: lookupErr.message });
      if (!existingUser) return res.status(404).json({ error: 'User not found.' });
      if (isPortFlowOwner(existingUser) && !isPortFlowOwner(req.user)) return res.status(403).json({ error: 'Only the PortFlow owner can change owner credentials.' });

      try {
        const passwordHash = password ? await bcrypt.hash(password, 10) : null;
        const params = passwordHash
          ? [email, passwordHash, userId, companyId]
          : [email, userId, companyId];
        const sql = passwordHash
          ? `UPDATE users SET email = ?, password = ? WHERE id = ? AND companyId = ?`
          : `UPDATE users SET email = ? WHERE id = ? AND companyId = ?`;

        db.run(sql, params, function (updateErr) {
          if (updateErr) {
            const duplicateEmail = updateErr.message?.includes('UNIQUE constraint failed');
            return res.status(duplicateEmail ? 400 : 500).json({
              error: duplicateEmail ? 'That email is already used by another user.' : updateErr.message,
            });
          }

          const finish = () => {
            writeAuditLog(req, {
              action: 'update',
              entityType: 'user',
              entityId: userId,
              entityLabel: existingUser.name || email,
              oldValue: { email: existingUser.email },
              newValue: { email, passwordChanged: Boolean(passwordHash) },
            });
            res.json({ success: true, user: { ...existingUser, email } });
          };

          if (existingUser.driverId) {
            const driverSql = passwordHash
              ? `UPDATE drivers SET email = ?, password = ? WHERE id = ? AND companyId = ?`
              : `UPDATE drivers SET email = ? WHERE id = ? AND companyId = ?`;
            const driverParams = passwordHash
              ? [email, passwordHash, existingUser.driverId, companyId]
              : [email, existingUser.driverId, companyId];
            return db.run(driverSql, driverParams, (driverErr) => {
              if (driverErr) return res.status(500).json({ error: driverErr.message });
              finish();
            });
          }

          finish();
        });
      } catch (error) {
        res.status(500).json({ error: error.message });
      }
    }
  );
});

app.delete('/api/users/:id', authenticate, requireRoles(adminRoles), (req, res) => {
  const companyId = req.company.companyId;
  const userId = String(req.params.id || '').trim();

  if (userId === req.user?.id) {
    return res.status(400).json({ error: 'You cannot delete your own account.' });
  }

  db.get(
    `SELECT id, name, email, role FROM users WHERE id = ? AND companyId = ?`,
    [userId, companyId],
    (lookupErr, user) => {
      if (lookupErr) return res.status(500).json({ error: lookupErr.message });
      if (!user) return res.status(404).json({ error: 'User not found.' });
      if (normalizeRole(user.role) === 'owner') {
        return res.status(400).json({ error: 'The owner account cannot be deleted.' });
      }

      db.run(
        `DELETE FROM users WHERE id = ? AND companyId = ?`,
        [userId, companyId],
        function (deleteErr) {
          if (deleteErr) return res.status(500).json({ error: deleteErr.message });
          writeAuditLog(req, {
            action: 'delete',
            entityType: 'user',
            entityId: userId,
            entityLabel: user.name || user.email,
            oldValue: user,
          });
          res.json({ success: true });
        }
      );
    }
  );
});

app.post('/api/staff-users', authenticate, protectOwnerEmail, requireRoles(adminRoles), async (req, res) => {
  const companyId = req.company.companyId;
  const { name, email, password, role = 'dispatcher', isActive = true } = req.body;
  const normalizedRole = normalizeRole(role);

  if (!name || !email || !password) {
    return res.status(400).json({ error: 'Name, email, and temporary password are required' });
  }

  if (!staffRoles.has(normalizedRole)) {
    return res.status(400).json({ error: 'Choose Dispatcher, Payroll, Admin, or Manager.' });
  }

  try {
    const hashedPassword = await bcrypt.hash(password, 10);
    const id = `USR-${Date.now()}`;

    db.run(
      `INSERT INTO users (id, companyId, name, email, password, role, isActive, driverId)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, companyId, name, email, hashedPassword, normalizedRole, isActive ? 1 : 0, null],
      function (err) {
        if (err) {
          console.error('Error creating staff user:', err.message);
          const duplicateEmail = err.message && err.message.includes('UNIQUE constraint failed');
          return res.status(duplicateEmail ? 400 : 500).json({
            error: duplicateEmail ? 'That email is already used by another user.' : err.message,
          });
        }

        res.json({
          success: true,
          user: {
            id,
            name,
            email,
            role: normalizedRole,
            companyId,
            isActive: isActive ? 1 : 0,
          },
        });
      }
    );
  } catch (error) {
    console.error('Create staff user error:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/users', authenticate, requireRoles(adminRoles), protectOwnerEmail, async (req, res) => {
  const companyId = req.company.companyId;

  const { name, email, password, role, truck = '', phone = '', isActive = 1 } = req.body;

  if (!name || !email || !password) {
    return res.status(400).json({ error: 'Name, email, and password are required' });
  }

  try {
    const hashedPassword = await bcrypt.hash(password, 10);

    const id = `USR-${Date.now()}`;
    const userRole = normalizeRole(role || 'driver');
    if (!new Set(['driver', 'carrier', ...staffRoles]).has(userRole)) {
      return res.status(400).json({ error: 'Choose a supported company user role. Owner access cannot be created here.' });
    }
    const finishCreateUser = (driverId = null) => {

    db.run(
      `INSERT INTO users (id, companyId, name, email, password, role, isActive, driverId)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, companyId, name, email, hashedPassword, userRole, isActive ? 1 : 0, driverId],
      function (err) {
        if (err) {
          console.error('Error creating user:', err.message);
          return res.status(500).json({ error: err.message });
        }

        const sendResponse = () => {
          res.json({
            success: true,
            user: {
              id,
              name,
              email,
              role: userRole,
              companyId,
              driverId,
            },
          });
        };

        if (userRole !== 'driver') {
          sendResponse();
          return;
        }

        db.run(
          `INSERT INTO drivers (id, name, email, password, truck, phone, companyId, isActive)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [driverId, name, email, hashedPassword, truck, phone, companyId, isActive ? 1 : 0],
          (driverErr) => {
            if (driverErr) {
              console.error('Error creating linked driver profile:', driverErr.message);
              return res.status(500).json({ error: driverErr.message });
            }

            sendResponse();
          }
        );
      }
    );
    };

    if (userRole === 'driver') {
      getNextDriverId(companyId, (idErr, nextDriverId) => {
        if (idErr) {
          console.error('Error generating driver ID:', idErr.message);
          return res.status(500).json({ error: idErr.message });
        }

        finishCreateUser(nextDriverId);
      });
      return;
    }

    finishCreateUser(null);
  } catch (error) {
    console.error('Create user error:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

 app.get('/api/users', authenticate, (req, res) => {
  const companyId = req.company.companyId;

  db.all(
    `SELECT id, name, email, role, isActive
     FROM users
     WHERE companyId = ? AND role = 'driver' AND isActive = 1
     ORDER BY name ASC`,
    [companyId],
    (err, rows) => {
      if (err) {
        console.error('Error fetching drivers:', err.message);
        return res.status(500).json({ error: err.message });
      }

      console.log('DRIVERS FOR COMPANY:', companyId, rows);
      res.json(rows);
    }
  );
});
app.get('/api/all-users', authenticate, requireRoles(adminRoles), (req, res) => {
  const companyId = req.company.companyId;

  db.all(
    `SELECT id, name, email, role, isActive
     FROM users
     WHERE companyId = ?
     ORDER BY role ASC, name ASC`,
    [companyId],
    (err, rows) => {
      if (err) {
        console.error('Error fetching all users:', err.message);
        return res.status(500).json({ error: err.message });
      }

      res.json(rows);
    }
  );
});
app.get('/api/locations', authenticate, (req, res) => {
  const companyId = req.company.companyId;

  db.all(
    `SELECT * FROM locations WHERE companyId = ? ORDER BY name ASC`,
    [companyId],
    (err, rows) => {
      if (err) {
        console.error('Error fetching locations:', err.message);
        return res.status(500).json({ error: err.message });
      }

      res.json(rows);
    }
  );
});

app.post('/api/locations', authenticate, (req, res) => {
  const companyId = req.company.companyId;

  const {
    name,
    address,
    city,
    state,
    zip,
    type,
    customerId,
    notes
  } = req.body;

  const id = `LOC-${Date.now()}`;

  db.run(
    `INSERT INTO locations (
      id,
      name,
      address,
      city,
      state,
      zip,
      type,
      customerId,
      notes,
      companyId
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      name,
      address || '',
      city || '',
      state || '',
      zip || '',
      type || '',
      customerId || '',
      notes || '',
      companyId
    ],
    function (err) {
      if (err) {
        console.error('Error creating location:', err.message);
        return res.status(500).json({ error: err.message });
      }

      res.json({ success: true, id });
    }
  );
});


app.put('/api/locations/:id', authenticate, (req, res) => {
  const companyId = req.company.companyId;
  const { id } = req.params;

  const {
    name,
    address,
    city,
    state,
    zip,
    type,
    customerId,
    notes
  } = req.body;

  db.run(
    `UPDATE locations
     SET name = ?,
         address = ?,
         city = ?,
         state = ?,
         zip = ?,
         type = ?,
         customerId = ?,
         notes = ?
     WHERE id = ? AND companyId = ?`,
    [
      name,
      address || '',
      city || '',
      state || '',
      zip || '',
      type || '',
      customerId || '',
      notes || '',
      id,
      companyId
    ],
    function (err) {
      if (err) {
        console.error('Error updating location:', err.message);
        return res.status(500).json({ error: err.message });
      }

      if (this.changes === 0) {
        return res.status(404).json({ error: 'Location not found' });
      }

      res.json({ success: true, changes: this.changes });
    }
  );
});

app.delete('/api/locations/:id', authenticate, (req, res) => {
  const companyId = req.company.companyId;
  const { id } = req.params;

  db.run(
    `DELETE FROM locations
     WHERE id = ? AND companyId = ?`,
    [id, companyId],
    function (err) {
      if (err) {
        console.error('Error deleting location:', err.message);
        return res.status(500).json({ error: err.message });
      }

      if (this.changes === 0) {
        return res.status(404).json({ error: 'Location not found' });
      }

      res.json({ success: true, changes: this.changes });
    }
  );
});

app.post('/api/owner/reset-password', ownerResetRateLimiter, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const resetCode = String(req.body?.resetCode || '').trim();
  const newPassword = String(req.body?.newPassword || '');

  if (!PORTFLOW_OWNER_RESET_CODE) {
    return res.status(503).json({ error: 'Owner password reset is not configured.' });
  }

  if (email !== PORTFLOW_OWNER_EMAIL || !safeCompare(resetCode, PORTFLOW_OWNER_RESET_CODE)) {
    return res.status(403).json({ error: 'Invalid reset email or reset code.' });
  }

  if (newPassword.length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters.' });
  }

  try {
    const passwordHash = await bcrypt.hash(newPassword, 10);
    db.get(`SELECT * FROM companies WHERE LOWER(email) = ?`, [email], (companyLookupErr, company) => {
      if (companyLookupErr) {
        console.error('Owner company lookup error:', companyLookupErr.message);
        return res.status(500).json({ error: 'Failed to prepare owner account reset.' });
      }

      const ownerCompanyId = company?.id || uuidv4();
      const now = new Date().toISOString();
      const saveOwnerCompany = (done) => {
        if (company?.id) {
          db.run(
            `UPDATE companies
             SET passwordHash = ?,
                 serviceStatus = 'Active',
                 subscriptionPlan = COALESCE(NULLIF(subscriptionPlan, ''), 'Owner'),
                 tenantUpdatedAt = ?
             WHERE id = ?`,
            [passwordHash, now, ownerCompanyId],
            done
          );
          return;
        }

        db.run(
          `INSERT INTO companies (id, name, email, passwordHash, createdAt, serviceStatus, subscriptionPlan, subscriptionNotes, tenantUpdatedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            ownerCompanyId,
            'PortFlow Owner',
            email,
            passwordHash,
            now,
            'Active',
            'Owner',
            'Owner account created by secure password reset.',
            now,
          ],
          done
        );
      };

      saveOwnerCompany((companyErr) => {
        if (companyErr) {
          console.error('Owner company password reset error:', companyErr.message);
          return res.status(500).json({ error: 'Failed to reset owner company account.' });
        }

        db.get(`SELECT * FROM users WHERE LOWER(email) = ?`, [email], (userLookupErr, user) => {
          if (userLookupErr) {
            console.error('Owner user lookup error:', userLookupErr.message);
            return res.status(500).json({ error: 'Failed to prepare owner user reset.' });
          }

          if (user?.id) {
            db.run(
              `UPDATE users
               SET password = ?,
                   role = 'owner',
                   companyId = ?,
                   isActive = 1
               WHERE id = ?`,
              [passwordHash, ownerCompanyId, user.id],
              (userErr) => {
                if (userErr) {
                  console.error('Owner user password reset error:', userErr.message);
                  return res.status(500).json({ error: 'Failed to reset owner password.' });
                }

                res.json({ ok: true, message: 'Owner password reset. You can log in now.' });
              }
            );
            return;
          }

          db.run(
            `INSERT INTO users (id, companyId, name, email, password, role, isActive)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [uuidv4(), ownerCompanyId, 'PortFlow Owner', email, passwordHash, 'owner', 1],
            (userErr) => {
              if (userErr) {
                console.error('Owner user create error:', userErr.message);
                return res.status(500).json({ error: 'Failed to create owner login.' });
              }

              res.json({ ok: true, message: 'Owner password reset. You can log in now.' });
            }
          );
        });
      });
    });
  } catch (error) {
    console.error('Owner password reset route error:', error.message);
    res.status(500).json({ error: 'Server error resetting password.' });
  }
});

app.post('/api/login', loginRateLimiter, (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  db.get(
    `SELECT u.*, COALESCE(a.version,0) AS accountVersion FROM users u LEFT JOIN account_access a ON a.userId=u.id WHERE LOWER(u.email) = LOWER(?) AND u.isActive = 1 AND COALESCE(a.pending,0)=0`,
    [email],
    async (err, user) => {
      if (err) {
        console.error('Login error:', err.message);
        return res.status(500).json({ error: 'Server error during login' });
      }

      if (!user) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      try {
        const passwordMatch = await bcrypt.compare(password, user.password);
        if (!passwordMatch) {
          return res.status(401).json({ error: 'Invalid email or password' });
        }

        const effectiveRole = isPortFlowOwner(user) ? 'owner' : user.role;
        const token = jwt.sign(
          {
            id: user.id,
            accountVersion: user.accountVersion,
            name: user.name,
            email: user.email,
            role: effectiveRole,
            companyId: user.companyId || null,
            driverId: user.driverId || null,
          },
          JWT_SECRET,
          { expiresIn: effectiveRole === 'driver' ? '30d' : '7d' }
        );

        db.get(
          `SELECT ${companyProfileSelect} FROM companies WHERE id = ?`,
          [user.companyId],
          (companyErr, company) => {
            if (companyErr) {
              console.error('Login company lookup error:', companyErr.message);
            }

            res.json({
              token,
              user: {
                id: user.id,
                name: user.name,
                email: user.email,
                role: effectiveRole,
                companyId: user.companyId || null,
                driverId: user.driverId || null,
              },
              company: company ? getCompanyPayload(company) : null,
            });
          }
        );
      } catch (error) {
        console.error('Password compare error:', error.message);
        res.status(500).json({ error: 'Server error during login' });
      }
    }
  );
});

app.get('/api/create-test-driver', async (req, res) => {
  if (isProduction || JWT_SECRET !== DEV_JWT_SECRET) {
    return res.status(404).json({ error: 'Not found' });
  }

  try {
    const hashedPassword = await bcrypt.hash('1234', 10);

    db.run(
      `INSERT OR REPLACE INTO users (
        id, name, email, password, role, companyId, isActive, driverId
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'USR-DRV-001',
        'Juan Driver',
        'juan@portflow.com',
        hashedPassword,
        'driver',
        'COMP-001',
        1,
        'DRV-001',
      ],
      function (err) {
        if (err) {
          console.error('Create test driver error:', err.message);
          return res.status(500).json({ error: err.message });
        }

        res.json({ message: 'Test driver created successfully' });
      }
    );
  } catch (error) {
    console.error('Hash error:', error.message);
    res.status(500).json({ error: error.message });
  }
});


app.put('/api/customers/:id', authenticate, (req, res) => {
  const companyId = req.company.companyId;
  const { id } = req.params;

  const {
    name,
    contactName,
    email,
    phone,
    address,
    city,
    state,
    zip,
    notes
  } = req.body;

  db.run(
    `UPDATE customers
     SET name = ?,
         contactName = ?,
         email = ?,
         phone = ?,
         address = ?,
         city = ?,
         state = ?,
         zip = ?,
         notes = ?
     WHERE id = ? AND companyId = ?`,
    [
      name,
      contactName,
      email,
      phone,
      address,
      city,
      state,
      zip,
      notes,
      id,
      companyId
    ],
    function (err) {
      if (err) {
        console.error('Error updating customer:', err.message);
        return res.status(500).json({ error: err.message });
      }

      if (this.changes === 0) {
        return res.status(404).json({ error: 'Customer not found' });
      }

      res.json({ success: true, changes: this.changes });
    }
  );
});
app.post('/api/customers', authenticate, (req, res) => {
  const companyId = req.company.companyId;
console.log('POST /api/customers companyId:', companyId);
console.log('POST /api/customers body:', req.body);
  const {
    name,
    contactName,
    email,
    phone,
    address,
    city,
    state,
    zip,
    notes
  } = req.body;

  const id = `CUST-${Date.now()}`;

  db.run(
    `INSERT INTO customers (
      id,
      name,
      contactName,
      email,
      phone,
      address,
      city,
      state,
      zip,
      notes,
      companyId
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      name,
      contactName,
      email,
      phone,
      address,
      city,
      state,
      zip,
      notes,
      companyId
    ],
    function (err) {
      if (err) {
        console.error('Error creating customer:', err.message);
        return res.status(500).json({ error: err.message });
      }
      console.log('Customer created successfully:', id);

      res.json({ success: true, id });
    }
  );
});
mountPerDiemRoutes(app, { db, authenticate, requireRoles, dispatchLocationRoles, writeAuditLog });

mountDynamicRoutes(app, { db, authenticate, requireRoles, dispatchLocationRoles, writeAuditLog, hasRequiredCompletionDocuments });
mountEmptyYardRoutes(app, { db, authenticate, requireRoles, dispatchLocationRoles, writeAuditLog, hasRequiredCompletionDocuments });

app.put('/api/loads/:id/extra-charges', authenticate, requireRoles(movePayRoles), createLoadExtraChargesHandler(db, writeAuditLog));
app.put('/api/loads/:id', authenticate, requireRoles(movePayRoles), (req, res) => {
  const body = req.body || {};
  const l = body;
  const loadId = String(req.params.id || '').trim();
  const companyId = req.company.companyId;

  console.log('UPDATE REQUEST loadId =', loadId);
  console.log('UPDATE BODY id =', body.id);
  console.log('DATABASE FILE CHECK');

  findDuplicateContainerLoad(companyId, l.containerNumber, loadId, (duplicateErr, duplicateLoad) => {
    if (duplicateErr) {
      console.error('Error checking duplicate container:', duplicateErr.message);
      return res.status(500).json({ error: 'Failed to validate container number' });
    }

    if (duplicateLoad && !isTruthy(l.streetTurn)) {
      return res.status(409).json({
        error: `Container ${String(l.containerNumber || '').trim().toUpperCase()} is already assigned to load ${duplicateLoad.id}. Mark as Street Turn only for a valid export reuse.`,
      });
    }

  db.get(
    `SELECT * FROM loads WHERE id = ? AND companyId = ?`,
    [loadId, companyId],
    (findErr, existingLoad) => {
      if (findErr) {
        console.error('Error finding load before update:', findErr.message);
        return res.status(500).json({ error: findErr.message });
      }

      console.log('LOAD FOUND BEFORE UPDATE =', existingLoad);

      if (!existingLoad) {
        return res.status(404).json({ error: 'Load not found' });
      }

      if (existingLoad.routeRevision) {
        const locked = ['driver','status','workflowType','dropDateTime','droppedBy','dropLocation','driverRate'];
        if (locked.some(k => l[k] !== undefined && String(l[k] ?? '') !== String(existingLoad[k] ?? '')))
          return res.status(409).json({error:'Use Routing & Moves to change movement details.'});
        for (const k of locked) l[k] = existingLoad[k];
      }
      const nextWorkflowType = normalizeLoadWorkflow(l.workflowType || existingLoad.workflowType);

      normalizeDriverAssignment(companyId, l.driver, (driverErr, normalizedDriver) => {
        if (driverErr) {
          console.error('Error normalizing driver:', driverErr.message);
          return res.status(500).json({ error: driverErr.message });
        }

        const driverChanged = Boolean(normalizedDriver) && normalizedDriver !== String(existingLoad.driver || '').trim();
        if (
          driverChanged &&
          ['DROP_AND_PICK', 'PRE_PULL_LIVE'].includes(nextWorkflowType) &&
          String(existingLoad.status || '').trim().toLowerCase() === 'dropped'
        ) {
          return res.status(409).json({
            error: 'Use Ready for Pickup / Assign Delivery to assign the next movement and its pay.',
          });
        }

        normalizeDriverAssignment(companyId, l.droppedBy, (droppedByErr, normalizedDroppedBy) => {
          if (droppedByErr) {
            console.error('Error normalizing droppedBy:', droppedByErr.message);
            return res.status(500).json({ error: droppedByErr.message });
          }

      const nextStatus = existingLoad.routeRevision ? existingLoad.status : driverChanged
        ? 'Dispatched'
        : getStatusAfterDriverAssignment(normalizedDriver, l.status, existingLoad.status || 'Pending');

      saveLoadWithDropDate(db, existingLoad, l,
        `UPDATE loads SET
          loadDate = ?,
          customer = ?,
          referenceNumber = ?,
          poNumber = ?,
          pickupNumber = ?,
          reservationNumber = ?,
          appointmentNumber = ?,
          returnNumber = ?,
          pod = ?,
          driver = ?,
          truck = ?,
          pickup = ?,
          delivery = ?,
          deliveryType = ?,
          workflowType = ?,
          appointmentTime = ?,
          eta = ?,
          returnLocation = ?,
          nextMoveType = ?,
          dropType = ?,
          dropLocation = ?,
          droppedBy = ?,
          dropDateTime = ?,
          containerNumber = ?,
          streetTurn = ?,
          bookingNumber = ?,
          loadType = ?,
          beginReceiving = ?,
          exportCutoff = ?,
          shipLine = ?,
          chassisNumber = ?,
          sealNumber = ?,
          containerSize = ?,
          rate = ?,
          driverRate = ?,
          status = ?,
          availabilityStatus = ?,
          paperwork = ?,
          detention = ?,
          lumper = ?,
          fuelAdvance = ?,
          settlement = ?,
          notes = ?,
          customerExtraChargesJson = ?,
          lastFreeDay = ?,
          miles = ?,
          billingStatus = ?,
          isDriverReleased = ?,
          driverReleasedAt = ?
         WHERE id = ? AND companyId = ?`,
        [
          l.loadDate || '',
          l.customer || '',
          l.referenceNumber || '',
          l.poNumber || '',
          l.pickupNumber || '',
          l.reservationNumber || '',
          l.appointmentNumber === undefined ? (existingLoad.appointmentNumber || '') : String(l.appointmentNumber || '').trim(),
          l.returnNumber || '',
          l.pod || '',
          normalizedDriver,
          l.truck || '',
          l.pickup || '',
          l.delivery || '',
          l.deliveryType || '',
          nextWorkflowType,
          l.appointmentTime || '',
          l.eta || '',
          l.returnLocation || '',
          l.nextMoveType || existingLoad.nextMoveType || '',
          l.dropType || '',
          l.dropLocation || '',
          normalizedDroppedBy,
          l.dropDateTime === undefined ? (existingLoad.dropDateTime || '') : l.dropDateTime || '',
          l.containerNumber || '',
          isTruthy(l.streetTurn) ? '1' : '',
          l.bookingNumber || '',
          l.loadType === undefined ? (existingLoad.loadType || '') : (l.loadType === 'EXPORT' ? 'EXPORT' : ''),
          l.beginReceiving === undefined ? (existingLoad.beginReceiving || '') : String(l.beginReceiving || '').trim(),
          l.exportCutoff === undefined ? (existingLoad.exportCutoff || '') : String(l.exportCutoff || '').trim(),
          l.shipLine || '',
          l.chassisNumber || '',
          l.sealNumber || '',
          l.containerSize || '',
          l.rate || 0,
          l.driverRate || 0,
          nextStatus,
          l.availabilityStatus ?? '',
          l.paperwork || '',
          l.detention || 0,
          l.lumper || 0,
          l.fuelAdvance || 0,
          l.settlement || 0,
          l.notes || '',
          typeof l.customerExtraChargesJson === 'string' ? l.customerExtraChargesJson : JSON.stringify(l.customerExtraCharges || []),
          body.lastFreeDay || '',
          parseNumericField(l.miles),
          l.billingStatus || existingLoad.billingStatus || '',
          String(normalizedDriver || '').trim().toLowerCase() !== String(existingLoad.driver || '').trim().toLowerCase()
            ? 0
            : isTruthy(l.isDriverReleased ?? existingLoad.isDriverReleased) ? 1 : 0,
          String(normalizedDriver || '').trim().toLowerCase() !== String(existingLoad.driver || '').trim().toLowerCase()
            ? ''
            : l.driverReleasedAt || existingLoad.driverReleasedAt || '',
          loadId,
          companyId,
        ],
        function (err) {
          if (err) {
            console.error('Error updating load:', err.message);
            return res.status(err.status || 500).json({ error: err.message });
          }
          if (this.dropDateChange) {
            writeAuditLog(req, { action: 'DROP_DATE_CHANGED', entityType: 'LOAD_MOVE', entityId: this.dropDateChange.moveId, entityLabel: loadId, oldValue: {completedAt:this.dropDateChange.oldDate}, newValue: {completedAt:this.dropDateChange.newDate} });
          }

          console.log('UPDATE changes =', this.changes);

          db.get(
            `SELECT * FROM loads WHERE id = ? AND companyId = ?`,
            [loadId, companyId],
            async (readErr, updatedLoad) => {
              if (readErr) {
                console.error('Error reading updated load:', readErr.message);
                return res.status(500).json({ error: readErr.message });
              }

              if (existingLoad.perDiemPortOutDate) {
                try { await markPerDiemRestored(db,existingLoad,updatedLoad); }
                catch(error) { return res.status(error.status || 500).json({error:error.message}); }
              }

console.log('UPDATE changes =', this.changes);
console.log('LOAD AFTER UPDATE =', updatedLoad);

              const changedFields = getChangedFields(existingLoad, updatedLoad);
              if (Object.keys(changedFields).length > 0) {
                writeAuditLog(req, {
                  action: 'UPDATE',
                  entityType: 'LOAD',
                  entityId: loadId,
                  entityLabel: loadId,
                  oldValue: Object.fromEntries(
                    Object.keys(changedFields).map((field) => [field, existingLoad[field]])
                  ),
                  newValue: Object.fromEntries(
                    Object.keys(changedFields).map((field) => [field, updatedLoad[field]])
                  ),
                  changedFields,
                });
              }

              syncLoadMoves(updatedLoad, (moveErr) => {
                if (moveErr) {
                  console.error('Error syncing load moves after workflow edit:', moveErr.message);
                  return res.status(500).json({ error: 'Load updated, but its movement plan could not be saved.' });
                }

                const respondWithMoves = (load) => attachMovesToLoads([load], (attachErr, rows) => {
                  if (attachErr) return res.status(500).json({ error: 'Load updated, but its movement plan could not be read.' });
                  res.json(rows[0]);
                });
                if (nextStatus === 'Dropped' && existingLoad.status !== 'Dropped') {
                  return updateCurrentMoveForLoadStatus(req, loadId, 'Dropped', (dropErr) => {
                    if (dropErr) return res.status(500).json({ error: 'Load updated, but the drop movement could not be completed.' });
                    db.get('SELECT * FROM loads WHERE id = ? AND companyId = ?', [loadId, companyId],
                      (reloadErr, load) => reloadErr ? res.status(500).json({ error: 'Could not reload dropped load.' }) : respondWithMoves(load));
                  });
                }
                if (nextWorkflowType === 'PRE_PULL_LIVE' &&
                    ['Delivered', 'Completed'].includes(nextStatus) &&
                    !['Delivered', 'Completed'].includes(existingLoad.status)) {
                  return updateCurrentMoveForLoadStatus(req, loadId, 'Delivered', (completeErr) => {
                    if (completeErr) return res.status(500).json({ error: 'Could not save delivery movement completion.' });
                    db.get('SELECT * FROM loads WHERE id = ? AND companyId = ?', [loadId, companyId],
                      (reloadErr, load) => reloadErr ? res.status(500).json({ error: 'Could not reload completed load.' }) : respondWithMoves(load));
                  });
                }
                respondWithMoves(updatedLoad);
              }, existingLoad);
            }
          );
        }
      );
        });
      });
    }
  );
  });
});
app.put('/api/loads/:id/drop-hook', authenticate, requireRoles(dispatchLocationRoles), (req, res) => {
  const companyId = req.company.companyId;
  const loadId = String(req.params.id || '').trim();
  const action = String(req.body?.action || 'configure').trim().toLowerCase();

  db.get(`SELECT * FROM loads WHERE id = ? AND companyId = ?`, [loadId, companyId], (findErr, existing) => {
    if (findErr) return res.status(500).json({ error: findErr.message });
    if (!existing) return res.status(404).json({ error: 'Load not found.' });

    const originalPickup = String(existing.originalPickup || existing.pickup || '').trim();
    const originalDelivery = String(existing.originalDelivery || existing.delivery || '').trim();
    const payload = req.body || {};
    const dropLocation = String(payload.dropLocation ?? existing.dropLocation ?? '').trim();
    const returnLocation = String(payload.returnLocation ?? existing.returnLocation ?? '').trim();
    const dropDriver = String(payload.dropDriver || payload.droppedBy || existing.droppedBy || existing.driver || '').trim();
    const hookDriver = String(payload.hookDriver || payload.nextDriver || existing.hookDriver || '').trim();
    const dropPay = Math.max(0, Number.parseFloat(payload.dropPay ?? existing.dropPay ?? 0) || 0);
    const pickupPay = Math.max(0, Number.parseFloat(payload.pickupPay ?? existing.pickupPay ?? 0) || 0);
    const hookReadyAt = String(payload.hookReadyAt ?? existing.hookReadyAt ?? '').trim();

    let values;
    if (action === 'direct') {
      if (String(existing.dropMoveStatus || '').trim().toLowerCase() === 'complete') {
        return res.status(409).json({ error: 'This container was already dropped. Dispatch the hook/return move instead of converting it to direct delivery.' });
      }
      values = {
        movementMode: 'Direct', pickup: originalPickup, delivery: originalDelivery,
        status: existing.status, driver: existing.driver, hookDriver: '',
        dropType: '', dropLocation: '', droppedBy: '', dropDateTime: '',
        nextMoveType: 'Delivery', dropPay: 0, pickupPay: 0,
        dropMoveStatus: 'Canceled', pickupMoveStatus: 'Canceled', hookReadyAt: '',
      };
    } else if (action === 'dispatch-hook') {
      if (!dropLocation || !returnLocation || !hookDriver) {
        return res.status(400).json({ error: 'Drop location, return location, and hook driver are required.' });
      }
      values = {
        movementMode: 'DropHook', pickup: dropLocation, delivery: originalDelivery,
        status: 'Dispatched', driver: hookDriver, hookDriver, dropType: payload.dropType || existing.dropType || 'Customer',
        dropLocation, droppedBy: dropDriver, dropDateTime: existing.dropDateTime || new Date().toISOString(),
        nextMoveType: 'Return', dropPay, pickupPay, dropMoveStatus: 'Complete',
        pickupMoveStatus: 'Dispatched', hookReadyAt: hookReadyAt || new Date().toISOString(),
      };
    } else if (action === 'mark-dropped') {
      if (!dropLocation) return res.status(400).json({ error: 'Drop location is required.' });
      values = {
        movementMode: 'DropHook', pickup: existing.pickup, delivery: originalDelivery,
        status: 'Dropped', driver: existing.driver, hookDriver, dropType: payload.dropType || existing.dropType || 'Customer',
        dropLocation, droppedBy: dropDriver, dropDateTime: payload.dropDateTime || new Date().toISOString(),
        nextMoveType: 'Return', dropPay, pickupPay, dropMoveStatus: 'Complete',
        pickupMoveStatus: 'Ready', hookReadyAt,
      };
    } else {
      if (!dropLocation || !returnLocation) {
        return res.status(400).json({ error: 'Drop location and return location are required for Drop & Hook.' });
      }
      values = {
        movementMode: 'DropHook', pickup: originalPickup, delivery: originalDelivery,
        status: existing.status, driver: dropDriver || existing.driver, hookDriver,
        dropType: payload.dropType || existing.dropType || 'Customer', dropLocation,
        droppedBy: existing.droppedBy || '', dropDateTime: existing.dropDateTime || '',
        nextMoveType: 'Return', dropPay, pickupPay,
        dropMoveStatus: existing.dropMoveStatus || 'Pending', pickupMoveStatus: existing.pickupMoveStatus || 'Pending', hookReadyAt,
      };
    }

    db.run(
      `UPDATE loads SET movementMode = ?, originalPickup = ?, originalDelivery = ?, pickup = ?, delivery = ?,
         returnLocation = ?, status = ?, driver = ?, truck = COALESCE((SELECT truck FROM drivers WHERE id = ? AND companyId = ?), truck),
         dropType = ?, dropLocation = ?, droppedBy = ?, dropDateTime = ?, nextMoveType = ?,
         dropPay = ?, pickupPay = ?, dropMoveStatus = ?, pickupMoveStatus = ?, hookDriver = ?, hookReadyAt = ?
       WHERE id = ? AND companyId = ?`,
      [values.movementMode, originalPickup, originalDelivery, values.pickup, values.delivery,
        returnLocation, values.status, values.driver, values.driver, companyId,
        values.dropType, values.dropLocation, values.droppedBy, values.dropDateTime, values.nextMoveType,
        values.dropPay, values.pickupPay, values.dropMoveStatus, values.pickupMoveStatus, values.hookDriver, values.hookReadyAt,
        loadId, companyId],
      (updateErr) => {
        if (updateErr) return res.status(500).json({ error: updateErr.message });
        db.get(`SELECT * FROM loads WHERE id = ? AND companyId = ?`, [loadId, companyId], (readErr, updated) => {
          if (readErr) return res.status(500).json({ error: readErr.message });
          writeAuditLog(req, {
            action: `DROP_HOOK_${action.toUpperCase().replace(/-/g, '_')}`,
            entityType: 'LOAD', entityId: loadId, entityLabel: updated.containerNumber || loadId,
            oldValue: existing, newValue: updated,
            changedFields: { movementMode: { oldValue: existing.movementMode || 'Direct', newValue: updated.movementMode } },
          });
          res.json(updated);
        });
      }
    );
  });
});

app.get('/api/loads', authenticate, async (req, res) => {
  const companyId = req.company.companyId;
  const role = String(req.user?.role || '').trim().toLowerCase();
  const driverId = String(req.user?.driverId || '').trim();
  const deletedOnly = String(req.query?.deleted || '') === '1';

  if (deletedOnly && role === 'driver') {
    return res.status(403).json({ error: 'Drivers cannot access deleted loads.' });
  }

  if (role === 'driver') {
    if (!driverId) return res.json([]);
    const includeHistory = req.query?.driverHistory === '1';
    const gated = req.query?.requireLocation === '1' || req.app?.locals?.requireDriverLocation;
    const locked = gated && !await driverLocationAccess(db,req);
    if (gated) res.set('Cache-Control','no-store');
    const completedMovement = includeHistory ? `OR EXISTS (
      SELECT 1 FROM load_moves AS move
      WHERE move.companyId = loads.companyId AND move.loadId = loads.id
        AND move.status = 'Completed'
        AND LOWER(COALESCE(NULLIF(TRIM(move.completedBy), ''), TRIM(move.driverId))) = LOWER(?)
    )` : '';
    db.all(
      `SELECT * FROM loads
       WHERE companyId = ?
       AND ((TRIM(LOWER(driver)) = TRIM(LOWER(?)) AND COALESCE(isDriverReleased, 1) = 1)
         ${completedMovement})
       AND COALESCE(deletedAt, '') = ''`,
      includeHistory ? [companyId, driverId, driverId] : [companyId, driverId],
      (err, rows) => {
      if (err) {
        console.error('Error loading driver loads:', err.message);
        return res.status(500).json({ error: err.message });
      }
        const assigned = rows.filter((load) =>
          String(load.driver || '').trim().toLowerCase() === driverId.toLowerCase() &&
          Number(load.isDriverReleased ?? 1) === 1);
        const assignedIds = new Set(assigned.map((load) => load.id));
        const history = rows.filter((load) => !assignedIds.has(load.id));
        attachDocumentsToLoads(assigned, (docsErr, loadsWithDocuments) => {
          if (docsErr) {
            console.error('Error loading driver documents:', docsErr.message);
            return res.status(500).json({ error: docsErr.message });
          }

          attachMovesToLoads([...loadsWithDocuments, ...history], (movesErr, loadsWithMoves) => {
            if (movesErr) return res.status(500).json({ error: movesErr.message });
            // Installed Driver versions already recognize Delivered as terminal.
            // Keep the stored dispatcher status intact while supporting those clients.
            res.json(loadsWithMoves.map((load) => {
              if (!assignedIds.has(load.id)) {
                return {
                  ...driverLoadPayload({
                    id: load.id, containerNumber: load.containerNumber,
                    driver: driverId, status: 'Delivered',
                    moves: load.moves.filter((move) => move.status === 'Completed'),
                  }, driverId),
                  driverHistoryOnly: true,
                };
              }
              if (locked && !['completed','delivered','dropped','cancelled','canceled'].includes(String(load.status).trim().toLowerCase())) {
                const history = driverLoadPayload({
                  id:load.id, driver:driverId, status:load.status,
                  moves:load.moves.filter(m => m.status === 'Completed')
                },driverId);
                return {...history,locationLocked:true};
              }
              const display = driverCompletedDisplay(load, driverId);
              return String(display.status || '').trim().toLowerCase() === 'completed'
                ? driverLoadPayload({ ...display, status: 'Delivered' }, driverId) : driverLoadPayload(display, driverId);
            }));
          });
        });
      }
    );
    return;
  }

  db.all(
    `SELECT * FROM loads
     WHERE companyId = ?
       AND ${deletedOnly ? "COALESCE(deletedAt, '') != ''" : "COALESCE(deletedAt, '') = ''"}
     ORDER BY ${deletedOnly ? 'deletedAt DESC' : 'loadDate DESC, id DESC'}`,
    [companyId],
    (err, rows) => {
      if (err) {
        console.error('Error loading loads:', err.message);
        return res.status(500).json({ error: err.message });
      }
      attachDocumentsToLoads(rows, (docsErr, loadsWithDocuments) => {
        if (docsErr) {
          console.error('Error loading documents:', docsErr.message);
          return res.status(500).json({ error: docsErr.message });
        }

        attachMovesToLoads(loadsWithDocuments, (movesErr, loadsWithMoves) => {
          if (movesErr) return res.status(500).json({ error: movesErr.message });
          res.json(loadsWithMoves);
        });
      });
    }
  );
});

app.put('/api/loads/:id/driver-release', authenticate, (req, res) => {
  const companyId = req.company.companyId;
  const loadId = String(req.params.id || '').trim();
  const role = String(req.user?.role || '').trim().toLowerCase();
  const allowedRoles = new Set(['owner', 'admin', 'manager', 'dispatcher', 'carrier']);

  if (!allowedRoles.has(role)) {
    return res.status(403).json({ error: 'Only dispatch staff can release loads to drivers.' });
  }

  db.get(
    `SELECT * FROM loads WHERE id = ? AND companyId = ?`,
    [loadId, companyId],
    (findErr, existingLoad) => {
      if (findErr) return res.status(500).json({ error: findErr.message });
      if (!existingLoad) return res.status(404).json({ error: 'Load not found' });

      const released = isTruthy(req.body?.released);
      if (released && !String(existingLoad.driver || '').trim()) {
        return res.status(400).json({ error: 'Assign a driver before releasing this load.' });
      }

      const driverReleasedAt = released ? new Date().toISOString() : '';
      db.run(
        `UPDATE loads
         SET isDriverReleased = ?, driverReleasedAt = ?
         WHERE id = ? AND companyId = ?`,
        [released ? 1 : 0, driverReleasedAt, loadId, companyId],
        function updateRelease(err) {
          if (err) return res.status(500).json({ error: err.message });

          db.get(
            `SELECT * FROM loads WHERE id = ? AND companyId = ?`,
            [loadId, companyId],
            (readErr, updatedLoad) => {
              if (readErr) return res.status(500).json({ error: readErr.message });

              writeAuditLog(req, {
                action: released ? 'RELEASE_TO_DRIVER' : 'RETURN_TO_DISPATCH',
                entityType: 'LOAD',
                entityId: loadId,
                entityLabel: loadId,
                oldValue: {
                  isDriverReleased: existingLoad.isDriverReleased,
                  driverReleasedAt: existingLoad.driverReleasedAt || '',
                },
                newValue: { isDriverReleased: released ? 1 : 0, driverReleasedAt },
                changedFields: {
                  isDriverReleased: {
                    oldValue: existingLoad.isDriverReleased,
                    newValue: released ? 1 : 0,
                  },
                  driverReleasedAt: {
                    oldValue: existingLoad.driverReleasedAt || '',
                    newValue: driverReleasedAt,
                  },
                },
              });

              res.json(updatedLoad);
            }
          );
        }
      );
    }
  );
});

app.put('/api/loads/:id/locations', authenticate, (req, res) => {
  const companyId = req.company.companyId;
  const loadId = String(req.params.id || '').trim();
  const role = String(req.user?.role || '').trim().toLowerCase();
  const driverId = String(req.user?.driverId || '').trim();
  const staffRoles = new Set(['owner', 'admin', 'manager', 'dispatcher', 'carrier']);
  const isDriver = role === 'driver';

  if (!isDriver && !staffRoles.has(role)) {
    return res.status(403).json({ error: 'You do not have permission to edit load locations.' });
  }

  const pickup = String(req.body?.pickup || '').trim();
  const delivery = String(req.body?.delivery || '').trim();
  const returnLocation = String(req.body?.returnLocation || '').trim();

  if (!pickup || !delivery) {
    return res.status(400).json({ error: 'Pickup and delivery locations are required.' });
  }

  const lookupSql = isDriver
    ? `SELECT * FROM loads
       WHERE id = ? AND companyId = ?
         AND TRIM(LOWER(driver)) = TRIM(LOWER(?))
         AND COALESCE(isDriverReleased, 1) = 1`
    : `SELECT * FROM loads WHERE id = ? AND companyId = ?`;
  const lookupParams = isDriver ? [loadId, companyId, driverId] : [loadId, companyId];

  db.get(lookupSql, lookupParams, (findErr, existingLoad) => {
    if (findErr) return res.status(500).json({ error: findErr.message });
    if (!existingLoad) {
      return res.status(404).json({
        error: isDriver
          ? 'Released load not found for this driver.'
          : 'Load not found.',
      });
    }

    db.run(
      `UPDATE loads
       SET pickup = ?, delivery = ?, returnLocation = ?
       WHERE id = ? AND companyId = ?`,
      [pickup, delivery, returnLocation, loadId, companyId],
      function updateLoadLocations(err) {
        if (err) return res.status(500).json({ error: err.message });

        db.get(
          `SELECT * FROM loads WHERE id = ? AND companyId = ?`,
          [loadId, companyId],
          (readErr, updatedLoad) => {
            if (readErr) return res.status(500).json({ error: readErr.message });

            writeAuditLog(req, {
              action: isDriver ? 'DRIVER_UPDATE_LOCATIONS' : 'UPDATE_LOCATIONS',
              entityType: 'LOAD',
              entityId: loadId,
              entityLabel: loadId,
              oldValue: {
                pickup: existingLoad.pickup || '',
                delivery: existingLoad.delivery || '',
                returnLocation: existingLoad.returnLocation || '',
              },
              newValue: { pickup, delivery, returnLocation },
              changedFields: {
                pickup: { oldValue: existingLoad.pickup || '', newValue: pickup },
                delivery: { oldValue: existingLoad.delivery || '', newValue: delivery },
                returnLocation: {
                  oldValue: existingLoad.returnLocation || '',
                  newValue: returnLocation,
                },
              },
            });

            res.json(isDriver ? driverLoadPayload(updatedLoad, driverId) : updatedLoad);
          }
        );
      }
    );
  });
});

app.post('/api/loads/:id/pickup-return', authenticate, requireRoles(dispatchLocationRoles), (req, res) => {
  const companyId = req.company.companyId;
  const loadId = String(req.params.id || '').trim();

  db.get(
    `SELECT * FROM loads WHERE id = ? AND companyId = ?`,
    [loadId, companyId],
    (loadErr, load) => {
      if (loadErr) return res.status(500).json({ error: loadErr.message });
      if (!load) return res.status(404).json({ error: 'Load not found.' });
      if (
        normalizeLoadWorkflow(load.workflowType) !== 'DROP_AND_PICK' ||
        String(load.status || '').trim().toLowerCase() !== 'dropped'
      ) {
        return res.status(409).json({ error: 'This load is not a dropped Drop & Pick container.' });
      }

      db.get(
        `SELECT * FROM load_moves
         WHERE companyId = ? AND loadId = ? AND moveType = 'PICKUP_RETURN'
         ORDER BY sequence DESC LIMIT 1`,
        [companyId, loadId],
        (moveErr, existingMove) => {
          if (moveErr) return res.status(500).json({ error: moveErr.message });
          if (existingMove) {
            if (!['Waiting Customer', 'Ready for Pickup'].includes(existingMove.status)) {
              return res.status(409).json({ error: 'The pickup movement has already advanced beyond Ready for Pickup.' });
            }
            return res.json(existingMove);
          }

          db.get(
            `SELECT COALESCE(MAX(sequence), 0) AS lastSequence
             FROM load_moves WHERE companyId = ? AND loadId = ?`,
            [companyId, loadId],
            (sequenceErr, row) => {
              if (sequenceErr) return res.status(500).json({ error: sequenceErr.message });
              const now = new Date().toISOString();
              const move = {
                id: uuidv4(),
                companyId,
                loadId,
                sequence: (Number(row?.lastSequence) || 0) + 1,
                moveType: 'PICKUP_RETURN',
                status: 'Waiting Customer',
                origin: String(load.dropLocation || load.delivery || '').trim(),
                destination: String(load.returnLocation || '').trim(),
                driverId: '',
                driverRate: '',
                assignedAt: '',
                startedAt: '',
                completedAt: '',
                completedBy: '',
                readyAt: '',
                notes: '',
                createdAt: now,
                updatedAt: now,
              };

              db.run(
                `INSERT INTO load_moves (
                  id, companyId, loadId, sequence, moveType, status, origin, destination,
                  driverId, driverRate, assignedAt, startedAt, completedAt, completedBy,
                  readyAt, notes, createdAt, updatedAt
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', '', '', '', '', '', '', '', ?, ?)`,
                [
                  move.id, companyId, loadId, move.sequence, move.moveType, move.status,
                  move.origin, move.destination, now, now,
                ],
                (insertErr) => {
                  if (insertErr) return res.status(500).json({ error: insertErr.message });
                  writeAuditLog(req, {
                    action: 'MOVE_PLAN_REPAIRED',
                    entityType: 'LOAD_MOVE',
                    entityId: move.id,
                    entityLabel: load.containerNumber || loadId,
                    newValue: {
                      moveType: move.moveType,
                      status: move.status,
                      origin: move.origin,
                      destination: move.destination,
                    },
                  });
                  res.status(201).json(move);
                }
              );
            }
          );
        }
      );
    }
  );
});

app.put('/api/load-moves/:id/ready', authenticate, requireRoles(dispatchLocationRoles), (req, res) => {
  const companyId = req.company.companyId;
  const moveId = String(req.params.id || '').trim();
  const readyAt = new Date().toISOString();
  db.get(
    `SELECT load_moves.*, loads.containerNumber, loads.dropDateTime, loads.droppedBy
     FROM load_moves JOIN loads ON loads.id = load_moves.loadId AND loads.companyId = load_moves.companyId
     WHERE load_moves.id = ? AND load_moves.companyId = ?`,
    [moveId, companyId],
    (findErr, move) => {
      if (findErr) return res.status(500).json({ error: findErr.message });
      if (!move) return res.status(404).json({ error: 'Movement not found.' });
      if (move.moveType !== 'PICKUP_RETURN' || move.status !== 'Waiting Customer') {
        return res.status(409).json({ error: 'This container is not waiting for customer pickup.' });
      }
      db.run(
        `UPDATE load_moves SET status = 'Completed',
           completedAt = CASE WHEN completedAt = '' THEN ? ELSE completedAt END,
           completedBy = CASE WHEN completedBy = '' THEN ? ELSE completedBy END, updatedAt = ?
         WHERE companyId = ? AND loadId = ? AND sequence < ? AND status NOT IN ('Completed', 'Cancelled')`,
        [move.dropDateTime || readyAt, move.droppedBy || '', readyAt, companyId, move.loadId, move.sequence],
        (priorMoveErr) => {
          if (priorMoveErr) return res.status(500).json({ error: priorMoveErr.message });
          db.run(
            `UPDATE load_moves SET status = 'Ready for Pickup', readyAt = ?, updatedAt = ? WHERE id = ? AND companyId = ?`,
            [readyAt, readyAt, moveId, companyId],
            (updateErr) => {
              if (updateErr) return res.status(500).json({ error: updateErr.message });
              writeAuditLog(req, {
                action: 'MOVE_READY_FOR_PICKUP', entityType: 'LOAD_MOVE', entityId: moveId,
                entityLabel: move.containerNumber || move.loadId,
                oldValue: { status: move.status, readyAt: move.readyAt || '' },
                newValue: { status: 'Ready for Pickup', readyAt },
              });
              res.json({ ...move, status: 'Ready for Pickup', readyAt, updatedAt: readyAt });
            }
          );
        }
      );
    }
  );
});

app.put('/api/load-moves/:id/assign', authenticate, requireRoles(dispatchLocationRoles), (req, res) => {
  const companyId = req.company.companyId;
  const moveId = String(req.params.id || '').trim();
  const driverId = String(req.body?.driverId || '').trim();
  const requestedDriverRate = req.body?.driverRate;
  const requestedReturnLocation = String(req.body?.returnLocation || '').trim();
  if (!driverId) return res.status(400).json({ error: 'Choose a driver.' });
  normalizeDriverAssignment(companyId, driverId, (driverErr, normalizedDriver) => {
    if (driverErr) return res.status(500).json({ error: driverErr.message });
    if (!normalizedDriver) return res.status(400).json({ error: 'Choose a valid driver.' });
    db.get(
      `SELECT load_moves.*, loads.containerNumber, loads.returnLocation,
         (SELECT prior.destination FROM load_moves prior
          WHERE prior.companyId = load_moves.companyId AND prior.loadId = load_moves.loadId
            AND prior.moveType IN ('DROP', 'PRE_PULL') AND prior.status = 'Completed' AND prior.sequence < load_moves.sequence
          ORDER BY prior.sequence DESC LIMIT 1) AS recordedDropLocation
       FROM load_moves JOIN loads ON loads.id = load_moves.loadId AND loads.companyId = load_moves.companyId
       WHERE load_moves.id = ? AND load_moves.companyId = ?`,
      [moveId, companyId],
      (findErr, move) => {
        if (findErr) return res.status(500).json({ error: findErr.message });
        if (!move) return res.status(404).json({ error: 'Movement not found.' });
        if (['Completed', 'Cancelled', 'Waiting Customer'].includes(move.status)) {
          return res.status(409).json({ error: 'This movement is not ready for driver assignment.' });
        }
        if (move.moveType === 'DELIVERY' && !move.recordedDropLocation) {
          return res.status(409).json({ error: 'Complete the pre-pull movement before assigning delivery.' });
        }
        const driverRate = String(requestedDriverRate ?? (move.moveType === 'PICKUP_RETURN' ? move.driverRate : '') ?? '').trim();
        const effectiveReturnLocation = requestedReturnLocation || String(move.destination || move.returnLocation || '').trim();
        if (['PICKUP_RETURN', 'DELIVERY'].includes(move.moveType) && !effectiveReturnLocation) {
          return res.status(400).json({ error: 'Add the return location before assigning a driver.' });
        }
        const pickupOrigin = ['PICKUP_RETURN', 'DELIVERY'].includes(move.moveType)
          ? (move.recordedDropLocation || move.origin || '') : (move.origin || '');
        const assignedAt = new Date().toISOString();
        db.run(
          `UPDATE load_moves SET driverId = ?, driverRate = ?, destination = ?, origin = ?, status = 'Assigned', assignedAt = ?, updatedAt = ? WHERE id = ? AND companyId = ?`,
          [normalizedDriver, driverRate, effectiveReturnLocation || move.destination || '', pickupOrigin, assignedAt, assignedAt, moveId, companyId],
          (updateErr) => {
            if (updateErr) return res.status(500).json({ error: updateErr.message });
            db.run(
              `UPDATE loads SET driver = ?, driverRate = ?, status = 'Dispatched', pickup = ?, delivery = ?, returnLocation = ? WHERE id = ? AND companyId = ?`,
              [normalizedDriver, driverRate, pickupOrigin, effectiveReturnLocation || move.destination || '', (move.moveType === 'DELIVERY' ? move.returnLocation : effectiveReturnLocation) || move.returnLocation || '', move.loadId, companyId],
              (loadErr) => {
                if (loadErr) return res.status(500).json({ error: loadErr.message });
                writeAuditLog(req, {
                  action: 'MOVE_ASSIGN', entityType: 'LOAD_MOVE', entityId: moveId,
                  entityLabel: move.containerNumber || move.loadId,
                  oldValue: { driverId: move.driverId || '', driverRate: move.driverRate || '', origin: move.origin || '', status: move.status },
                  newValue: { driverId: normalizedDriver, driverRate, origin: pickupOrigin, destination: effectiveReturnLocation || move.destination || '', status: 'Assigned', assignedAt },
                });
                res.json({ ...move, origin: pickupOrigin, driverId: normalizedDriver, driverRate, destination: effectiveReturnLocation || move.destination || '', status: 'Assigned', assignedAt, updatedAt: assignedAt });
              }
            );
          }
        );
      }
    );
  });
});

app.put('/api/load-moves/:id/rate', authenticate, requireRoles(movePayRoles), (req, res) => {
  const companyId = req.company.companyId;
  const moveId = String(req.params.id || '').trim();
  const driverRate = String(req.body?.driverRate || '').trim();
  db.get(
    `SELECT load_moves.*, loads.containerNumber FROM load_moves
     JOIN loads ON loads.id = load_moves.loadId AND loads.companyId = load_moves.companyId
     WHERE load_moves.id = ? AND load_moves.companyId = ?`,
    [moveId, companyId],
    (findErr, move) => {
      if (findErr) return res.status(500).json({ error: findErr.message });
      if (!move) return res.status(404).json({ error: 'Movement not found.' });
      const updatedAt = new Date().toISOString();
      db.run(
        `UPDATE load_moves SET driverRate = ?, updatedAt = ? WHERE id = ? AND companyId = ?`,
        [driverRate, updatedAt, moveId, companyId],
        (updateErr) => {
          if (updateErr) return res.status(500).json({ error: updateErr.message });
          writeAuditLog(req, {
            action: 'MOVE_RATE_CHANGE', entityType: 'LOAD_MOVE', entityId: moveId,
            entityLabel: move.containerNumber || move.loadId,
            oldValue: { driverId: move.driverId || move.completedBy || '', driverRate: move.driverRate || '' },
            newValue: { driverId: move.driverId || move.completedBy || '', driverRate },
          });
          db.run(
            `UPDATE loads SET driverRate = ? WHERE id = ? AND companyId = ?
             AND TRIM(LOWER(driver)) = TRIM(LOWER(?))
             AND ? IN ('Assigned', 'Arrived at Pickup', 'Loaded', 'In Transit')`,
            [driverRate, move.loadId, companyId, move.driverId || '', move.status],
            (loadErr) => loadErr ? res.status(500).json({ error: 'Movement pay saved, but load pay could not be refreshed.' }) :
              res.json({ ...move, driverRate, updatedAt })
          );
        }
      );
    }
  );
});

app.get('/api/drivers', authenticate, (req, res) => {
  const companyId = req.company.companyId;

  db.all(
    `SELECT *
     FROM drivers
     WHERE companyId = ?
     ORDER BY name ASC`,
    [companyId],
    (err, rows) => {
      if (err) {
        console.error('Error fetching drivers:', err.message);
        return res.status(500).json({ error: err.message });
      }

      res.json(rows);
    }
  );
});

app.get('/api/driver-compliance/status', authenticate, (_req, res) => {
  res.json({
    emailConfigured: isDriverReminderEmailConfigured(),
    reminderDays: DRIVER_EXPIRATION_REMINDER_DAYS,
  });
});

app.get('/api/driver-locations', authenticate, requireRoles(dispatchLocationRoles), (req, res) => {
  const companyId = req.company.companyId;

  db.all(
    `SELECT
       dl.*,
       d.name AS driverName,
       d.truck AS truck,
       d.phone AS phone
     FROM driver_locations dl
     LEFT JOIN drivers d
       ON d.id = dl.driverId
      AND d.companyId = dl.companyId
     WHERE dl.companyId = ?
     ORDER BY dl.updatedAt DESC`,
    [companyId],
    (err, rows = []) => {
      if (err) {
        console.error('Error fetching driver locations:', err.message);
        return res.status(500).json({ error: err.message });
      }

      res.json(rows);
    }
  );
});

app.post('/api/driver-location', authenticate, validateDriverFix(db), (req, res) => {
  const role = normalizeRole(req.user?.role);
  const companyId = req.company.companyId;
  const driverId = String(req.user?.driverId || '').trim();

  if (role !== 'driver' || !driverId) {
    return res.status(403).json({ error: 'Only driver accounts can share location.' });
  }

  const latitude = Number(req.body?.latitude);
  const longitude = Number(req.body?.longitude);
  const accuracy = req.body?.accuracy == null ? null : Number(req.body.accuracy);
  const heading = req.body?.heading == null ? null : Number(req.body.heading);
  const speed = req.body?.speed == null ? null : Number(req.body.speed);
  const source = String(req.body?.source || 'driver-phone').slice(0, 40);

  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    return res.status(400).json({ error: 'A valid phone location is required.' });
  }

  const updatedAt = new Date().toISOString();

  db.run(
    `INSERT INTO driver_locations (
       driverId,
       companyId,
       userId,
       latitude,
       longitude,
       accuracy,
       heading,
       speed,
       source,
       updatedAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(driverId) DO UPDATE SET
       companyId = excluded.companyId,
       userId = excluded.userId,
       latitude = excluded.latitude,
       longitude = excluded.longitude,
       accuracy = excluded.accuracy,
       heading = excluded.heading,
       speed = excluded.speed,
       source = excluded.source,
       updatedAt = excluded.updatedAt`,
    [
      driverId,
      companyId,
      req.user?.userId || req.user?.id || '',
      latitude,
      longitude,
      Number.isFinite(accuracy) ? accuracy : null,
      Number.isFinite(heading) ? heading : null,
      Number.isFinite(speed) ? speed : null,
      source,
      updatedAt,
    ],
    (err) => {
      if (err) {
        console.error('Error saving driver location:', err.message);
        return res.status(500).json({ error: err.message });
      }

      res.json({
        success: true,
        driverId,
        latitude,
        longitude,
        accuracy: Number.isFinite(accuracy) ? accuracy : null,
        updatedAt,
      });
    }
  );
});

app.post('/api/drivers', authenticate, requireRoles(dispatchLocationRoles), protectOwnerEmail, async (req, res) => {
  const companyId = req.company.companyId;

  const {
    id,
    name,
    email,
    password,
    truck = '',
    phone = '',
    isActive = 1,
    licenseExpirationDate = '',
    twicExpirationDate = '',
  } = req.body || {};

  if (!name || !email || !password) {
    return res.status(400).json({ error: 'Driver name, email, and password are required' });
  }

  const normalizedLicenseExpirationDate = normalizeExpirationDate(licenseExpirationDate);
  const normalizedTwicExpirationDate = normalizeExpirationDate(twicExpirationDate);
  if (normalizedLicenseExpirationDate === null || normalizedTwicExpirationDate === null) {
    return res.status(400).json({ error: 'Expiration dates must be valid calendar dates.' });
  }

  const hashedPassword = await bcrypt.hash(password, 10);
  const createDriver = (driverId, allowRetry = false, attempt = 0) => {
    // 1. Insert into drivers table
    db.run(
      `INSERT INTO drivers (
         id, name, email, password, truck, phone, companyId, isActive,
         licenseExpirationDate, twicExpirationDate
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [driverId, name, email, hashedPassword, truck, phone, companyId, isActive ? 1 : 0,
        normalizedLicenseExpirationDate || null, normalizedTwicExpirationDate || null],
      function (err) {
        if (err) {
          console.error('Error creating driver:', err.message);
          if (
            allowRetry &&
            attempt < 25 &&
            String(err.message || '').includes('UNIQUE constraint failed: drivers.id')
          ) {
            getNextDriverId(companyId, (nextErr, nextDriverId) => {
              if (nextErr) {
                console.error('Error retrying driver ID generation:', nextErr.message);
                return res.status(500).json({ error: nextErr.message });
              }

              if (nextDriverId === driverId) {
                const fallbackNumber = String(Date.now()).slice(-6);
                createDriver(`DRV-${fallbackNumber}`, true, attempt + 1);
                return;
              }

              createDriver(nextDriverId, true, attempt + 1);
            });
            return;
          }

          return res.status(500).json({ error: err.message });
        }

        // 2. ALSO insert into users table (this is VERY important)
        db.run(
          `INSERT OR REPLACE INTO users (
            id, name, email, password, role, companyId, isActive, driverId
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            `USR-${driverId}`,
            name,
            email,
            hashedPassword,
            'driver',
            companyId,
            isActive ? 1 : 0,
            driverId,
          ],
          (userErr) => {
            if (userErr) {
              console.error('Error creating driver user:', userErr.message);
              return res.status(500).json({ error: userErr.message });
            }

            res.json({
              success: true,
              message: 'Driver created',
              driver: {
                id: driverId,
                name,
                email,
                truck,
                phone,
                companyId,
                isActive: isActive ? 1 : 0,
                licenseExpirationDate: normalizedLicenseExpirationDate || '',
                twicExpirationDate: normalizedTwicExpirationDate || '',
              },
            });
          }
        );
      }
    );
  };

  if (id) {
    const normalizedDriverId = normalizeDriverIdInput(id);
    if (!/^DRV-\d{3,}$/.test(normalizedDriverId)) {
      return res.status(400).json({ error: 'Driver ID must be like DRV-001.' });
    }

    createDriver(normalizedDriverId, false);
    return;
  }

  getNextDriverId(companyId, (err, nextDriverId) => {
    if (err) {
      console.error('Error generating driver ID:', err.message);
      return res.status(500).json({ error: err.message });
    }

    createDriver(nextDriverId, true);
  });
});

app.put('/api/drivers/:id', authenticate, protectOwnerEmail, requireRoles(dispatchLocationRoles), async (req, res) => {
  const companyId = req.company.companyId;
  const driverId = String(req.params.id || '').trim();
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const truck = String(req.body?.truck || '').trim();
  const phone = String(req.body?.phone || '').trim();
  const isActive = req.body?.isActive ? 1 : 0;
  const licenseExpirationDate = normalizeExpirationDate(req.body?.licenseExpirationDate);
  const twicExpirationDate = normalizeExpirationDate(req.body?.twicExpirationDate);

  if (!name || !email) {
    return res.status(400).json({ error: 'Driver name and email are required.' });
  }
  if (licenseExpirationDate === null || twicExpirationDate === null) {
    return res.status(400).json({ error: 'Expiration dates must be valid calendar dates.' });
  }

  db.get(
    `SELECT * FROM drivers WHERE id = ? AND companyId = ?`,
    [driverId, companyId],
    async (findErr, existingDriver) => {
      if (findErr) return res.status(500).json({ error: findErr.message });
      if (!existingDriver) return res.status(404).json({ error: 'Driver not found.' });

      try {
        const savedPassword = password
          ? await bcrypt.hash(password, 10)
          : existingDriver.password;

        db.run(
          `UPDATE drivers
           SET name = ?, email = ?, password = ?, truck = ?, phone = ?, isActive = ?,
               licenseExpirationDate = ?, twicExpirationDate = ?
           WHERE id = ? AND companyId = ?`,
          [name, email, savedPassword, truck, phone, isActive,
            licenseExpirationDate || null, twicExpirationDate || null, driverId, companyId],
          (driverErr) => {
            if (driverErr) {
              const status = String(driverErr.message || '').includes('UNIQUE constraint failed')
                ? 409
                : 500;
              return res.status(status).json({ error: driverErr.message });
            }

            db.run(
              `UPDATE users
               SET name = ?, email = ?, password = ?, isActive = ?, role = 'driver'
               WHERE driverId = ? AND companyId = ?`,
              [name, email, savedPassword, isActive, driverId, companyId],
              function updateDriverUser(userErr) {
                if (userErr) {
                  const status = String(userErr.message || '').includes('UNIQUE constraint failed')
                    ? 409
                    : 500;
                  return res.status(status).json({ error: userErr.message });
                }

                const finish = () => {
                  writeAuditLog(req, {
                    action: 'UPDATE_DRIVER',
                    entityType: 'DRIVER',
                    entityId: driverId,
                    entityLabel: name,
                    oldValue: {
                      name: existingDriver.name,
                      email: existingDriver.email,
                      phone: existingDriver.phone || '',
                      truck: existingDriver.truck || '',
                      isActive: Boolean(existingDriver.isActive),
                      licenseExpirationDate: existingDriver.licenseExpirationDate || '',
                      twicExpirationDate: existingDriver.twicExpirationDate || '',
                    },
                    newValue: {
                      name,
                      email,
                      phone,
                      truck,
                      isActive: Boolean(isActive),
                      passwordChanged: Boolean(password),
                      licenseExpirationDate: licenseExpirationDate || '',
                      twicExpirationDate: twicExpirationDate || '',
                    },
                  });

                  res.json({
                    success: true,
                    driver: {
                      id: driverId,
                      name,
                      email,
                      truck,
                      phone,
                      companyId,
                      isActive,
                      licenseExpirationDate: licenseExpirationDate || '',
                      twicExpirationDate: twicExpirationDate || '',
                    },
                  });
                };

                if (this.changes > 0) {
                  finish();
                  return;
                }

                db.run(
                  `INSERT INTO users (
                    id, name, email, password, role, companyId, isActive, driverId
                  ) VALUES (?, ?, ?, ?, 'driver', ?, ?, ?)`,
                  [`USR-${driverId}`, name, email, savedPassword, companyId, isActive, driverId],
                  (insertErr) => {
                    if (insertErr) {
                      const status = String(insertErr.message || '').includes('UNIQUE constraint failed')
                        ? 409
                        : 500;
                      return res.status(status).json({ error: insertErr.message });
                    }
                    finish();
                  }
                );
              }
            );
          }
        );
      } catch (error) {
        res.status(500).json({ error: error.message });
      }
    }
  );
});

app.post('/api/loads', authenticate, requireRoles(dispatchLocationRoles), (req, res) => {
  const body = req.body || {};
  let l;
  try { l = prepareDropPickCreationPay(body.duplicatedFromLoadId ? prepareDuplicateForSave(body) : body); }
  catch(error) { return res.status(error.status || 400).json({error:error.message}); }
  const companyId = req.company.companyId;

  db.get(
    `SELECT value FROM counters WHERE name = 'load'`,
    [],
    (counterErr, counterRow) => {
      if (counterErr) {
        console.error('Error reading load counter:', counterErr.message);
        return res.status(500).json({ error: counterErr.message });
      }

      const nextNumber = (counterRow?.value || 0) + 1;
      const generatedLoadId = `LD-${String(nextNumber).padStart(4, '0')}`;

      db.run(
        `UPDATE counters SET value = ? WHERE name = 'load'`,
        [nextNumber],
        (updateErr) => {
          if (updateErr) {
            console.error('Error updating load counter:', updateErr.message);
            return res.status(500).json({ error: updateErr.message });
          }

          normalizeDriverAssignment(companyId, l.driver, (driverErr, normalizedDriver) => {
            if (driverErr) {
              console.error('Error normalizing driver:', driverErr.message);
              return res.status(500).json({ error: driverErr.message });
            }

            normalizeDriverAssignment(companyId, l.droppedBy, (droppedByErr, normalizedDroppedBy) => {
              if (droppedByErr) {
                console.error('Error normalizing droppedBy:', droppedByErr.message);
                return res.status(500).json({ error: droppedByErr.message });
              }

          findDuplicateContainerLoad(companyId, l.containerNumber, '', (duplicateErr, duplicateLoad) => {
            if (duplicateErr) {
              console.error('Error checking duplicate container:', duplicateErr.message);
              return res.status(500).json({ error: 'Failed to validate container number' });
            }

            if (duplicateLoad && !isTruthy(l.streetTurn)) {
              return res.status(409).json({
                error: `Container ${String(l.containerNumber || '').trim().toUpperCase()} is already assigned to load ${duplicateLoad.id}. Use Street Turn only for a valid export reuse.`,
              });
            }

          const nextStatus = getStatusAfterDriverAssignment(normalizedDriver, l.status);

          db.run(
            `INSERT INTO loads (
              id,
              loadDate,
              customer,
              referenceNumber,
              poNumber,
              pickupNumber,
              returnNumber,
              reservationNumber,
              appointmentNumber,
              driver,
              truck,
              pickup,
              delivery,
              deliveryType,
              workflowType,
              appointmentTime,
              eta,
              returnLocation,
              nextMoveType,
              dropType,
dropLocation,
droppedBy,
dropDateTime,
              containerNumber,
              streetTurn,
              bookingNumber,
              loadType,
              beginReceiving,
              exportCutoff,
              shipLine,
              chassisNumber,
              sealNumber,
              containerSize,
              rate,
              driverRate,
              status,
              availabilityStatus,
              paperwork,
              detention,
              lumper,
              fuelAdvance,
              settlement,
              notes,
              customerExtraChargesJson,
              companyId,
              lastFreeDay,
              carrierId,
              miles,
              billingStatus,
              isDriverReleased,
              driverReleasedAt,
              dropPay,
              pickupPay
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              generatedLoadId,
              l.loadDate || new Date().toISOString().slice(0, 10),
              l.customer || '',
              l.referenceNumber || '',
              l.poNumber || '',
              l.pickupNumber || '',
              l.returnNumber || '',
              l.reservationNumber || '',
              String(l.appointmentNumber || '').trim(),
              normalizedDriver,
              l.truck || '',
              l.pickup || '',
              l.delivery || '',
              l.deliveryType || '',
              l.workflowType || 'LIVE_DELIVERY',
              l.appointmentTime || '',
              l.eta || '',
              l.returnLocation || '',
              l.nextMoveType || '',
              l.dropType || '',
              l.dropLocation || '',
              normalizedDroppedBy,
              l.dropDateTime || '',
              l.containerNumber || '',
              isTruthy(l.streetTurn) ? '1' : '',
              l.bookingNumber || '',
              l.loadType === 'EXPORT' ? 'EXPORT' : '',
              String(l.beginReceiving || '').trim(),
              String(l.exportCutoff || '').trim(),
              l.shipLine || '',
              l.chassisNumber || '',
              l.sealNumber || '',
              l.containerSize || '',
              l.rate || 0,
              l.driverRate || 0,
              nextStatus,
              l.availabilityStatus || '',
              l.paperwork || '',
              l.detention || 0,
              l.lumper || 0,
              l.fuelAdvance || 0,
              l.settlement || 0,
              l.notes || '',
              typeof l.customerExtraChargesJson === 'string' ? l.customerExtraChargesJson : JSON.stringify(l.customerExtraCharges || []),
              companyId,
              l.lastFreeDay || '',
              l.carrierId || '',
              parseNumericField(l.miles),
              l.billingStatus || '',
              0,
              '',
              l.workflowType === 'DROP_AND_PICK' ? l.dropPay ?? 0 : 0,
              l.workflowType === 'DROP_AND_PICK' ? l.pickupPay ?? 0 : 0
            ],
            function (err) {
              if (err) {
                console.error('Error creating load:', err.message);
                return res.status(500).json({ error: err.message });
              }

              db.get(
                `SELECT * FROM loads WHERE id = ? AND companyId = ?`,
                [generatedLoadId, companyId],
                (getErr, row) => {
                  if (getErr) {
                    console.error('Error fetching new load:', getErr.message);
                    return res.status(500).json({ error: getErr.message });
                  }

                  const duplicatedFromLoadId = String(l.duplicatedFromLoadId || '').trim();
                  const createdLoadFields = Object.fromEntries(
                    Object.entries(auditLogSafeValue(row) || {}).map(([field, value]) => [
                      field,
                      { oldValue: '', newValue: value },
                    ])
                  );

                  writeAuditLog(req, {
                    action: duplicatedFromLoadId ? 'DUPLICATE' : 'CREATE',
                    entityType: 'LOAD',
                    entityId: generatedLoadId,
                    entityLabel: generatedLoadId,
                    oldValue: null,
                    newValue: duplicatedFromLoadId
                      ? { ...row, duplicatedFromLoadId }
                      : row,
                    changedFields: duplicatedFromLoadId
                      ? {
                          duplicatedFromLoadId: { oldValue: '', newValue: duplicatedFromLoadId },
                          ...createdLoadFields,
                        }
                      : createdLoadFields,
                  });

                  syncLoadMoves({ ...row, upfrontDropPickPay: l.workflowType === 'DROP_AND_PICK' && l.pickupPay !== undefined }, (moveErr) => {
                    if (moveErr) {
                      console.error('Error creating load moves:', moveErr.message);
                      return res.status(500).json({ error: 'Load created, but its movement plan could not be saved.' });
                    }
                    attachMovesToLoads([row], (attachErr, rows) => {
                      if (attachErr) return res.status(500).json({ error: attachErr.message });
                      res.json(rows[0]);
                    });
                  });
                }
              );
            }
          );
          });
            });
          });
        }
      );
    }
  );
});


app.get('/api/loads/:id/customer-packet', authenticate, (req, res) => {
  if (req.user?.role === 'driver') return res.status(403).json({error:'This information is available to office staff only.'});
  const loadId = req.params.id;
  const companyId = req.company.companyId;

  db.get(`SELECT * FROM loads WHERE id = ? AND companyId = ?`, [loadId, companyId], (loadErr, loadRow) => {
    if (loadErr) {
      console.error('Error fetching load for packet:', loadErr.message);
      return res.status(500).json({ error: 'Failed to fetch load', details: loadErr.message });
    }

    if (!loadRow) {
      return res.status(404).json({ error: 'Load not found' });
    }

    db.all(
      `SELECT d.*, ${portHoustonDocumentScopeColumns} FROM documents d JOIN loads l ON l.id = d.loadId JOIN companies c ON c.id = l.companyId WHERE d.loadId = ?`,
      [loadId],
      async (err, docs) => {
        if (err) {
          console.error('Error loading documents for packet:', err.message);
          return res.status(500).json({
            error: 'Failed to load documents',
            details: err.message,
          });
        }

        try {
          const docsByCategory = (docs || []).filter(isPortHoustonDocumentVisible).reduce((groups, doc) => {
            const key = normalizePacketCategory(doc.category || doc.type || 'OTHER');
            if (!groups[key]) groups[key] = [];
            groups[key].push(doc);
            return groups;
          }, {});

          const orderedDocs = [];
          customerPacketOrder.forEach((category) => {
            const key = normalizePacketCategory(category);
            if (docsByCategory[key]?.length) {
              orderedDocs.push(...docsByCategory[key]);
              delete docsByCategory[key];
            }
          });
          Object.keys(docsByCategory)
            .sort()
            .forEach((key) => orderedDocs.push(...docsByCategory[key]));

          const packetCompany = await new Promise((resolve) => {
            db.get(
              `SELECT ${companyProfileSelect} FROM companies WHERE id = ?`,
              [companyId],
              (companyErr, company) => {
                if (companyErr) {
                  console.error('Error loading company branding for packet:', companyErr.message);
                }
                resolve(company || {});
              }
            );
          });
          const packetCompanyName = packetCompany.invoiceName || packetCompany.name || 'Company';
          const packetCompanyAddress = packetCompany.invoiceAddress || '';
          const packetInvoice = await new Promise((resolve) => {
            db.get(
              `SELECT invoiceNumber FROM invoices WHERE loadId = ? AND companyId = ? ORDER BY id DESC LIMIT 1`,
              [loadId, companyId],
              (invoiceErr, invoice) => {
                if (invoiceErr) {
                  console.error('Error loading invoice number for packet:', invoiceErr.message);
                }
                resolve(invoice || {});
              }
            );
          });
          const packetFilenameBase = sanitizePdfFilename(
            packetInvoice.invoiceNumber || loadRow.invoiceNumber || loadRow.id || loadId,
            loadId
          );

          const mergedPdf = await PDFDocument.create();

          const invoicePdf = await PDFDocument.create();
          const invoicePage = invoicePdf.addPage([612, 792]);
          const regularFont = await invoicePdf.embedFont(StandardFonts.Helvetica);
          const boldFont = await invoicePdf.embedFont(StandardFonts.HelveticaBold);
          const invoiceSettings = parseInvoiceSettings(packetCompany);
          const primaryColor = invoicePdfColor(invoiceSettings.primaryColor);
          const accentColor = invoicePdfColor(invoiceSettings.accentColor, '#1677FF');
          const mutedColor = rgb(0.39, 0.45, 0.55);
          const borderColor = rgb(0.86, 0.89, 0.93);
          const surfaceColor = rgb(0.97, 0.98, 0.99);
          const safeText = (value, fallback = '-') => String(value || fallback).replace(/[^\x20-\x7E]/g, ' ');
          const drawLabel = (text, x, y) => invoicePage.drawText(safeText(text).toUpperCase(), {
            x, y, size: 8, font: boldFont, color: accentColor,
          });
          const drawValue = (text, x, y, size = 10, max = 58) => invoicePage.drawText(safeText(text).slice(0, max), {
            x, y, size, font: regularFont, color: primaryColor,
          });

          invoicePage.drawRectangle({ x: 0, y: 780, width: 612, height: 12, color: primaryColor });
          invoicePage.drawRectangle({ x: 420, y: 780, width: 192, height: 12, color: accentColor });

          let logoOffset = 0;
          if (packetCompany.logoPath && fs.existsSync(packetCompany.logoPath)) {
            try {
              const logoBytes = await sharp(packetCompany.logoPath).png().toBuffer();
              const logoImage = await invoicePdf.embedPng(logoBytes);
              const logoScale = Math.min(92 / logoImage.width, 42 / logoImage.height);
              invoicePage.drawImage(logoImage, {
                x: 42,
                y: 716,
                width: logoImage.width * logoScale,
                height: logoImage.height * logoScale,
              });
              logoOffset = Math.min(108, logoImage.width * logoScale + 14);
            } catch (logoErr) {
              console.warn('Invoice logo could not be embedded:', logoErr.message);
            }
          }

          invoicePage.drawText(safeText(packetCompanyName).slice(0, 46), {
            x: 42 + logoOffset, y: 752, size: 17, font: boldFont, color: primaryColor,
          });
          if (packetCompanyAddress) {
            invoicePage.drawText(safeText(packetCompanyAddress).slice(0, 78), {
              x: 42 + logoOffset, y: 734, size: 9, font: regularFont, color: mutedColor,
            });
          }
          invoicePage.drawText('INVOICE', {
            x: 440, y: 744, size: 25, font: boldFont, color: primaryColor,
          });
          invoicePage.drawText(safeText(packetInvoice.invoiceNumber || 'Not saved'), {
            x: 440, y: 724, size: 11, font: boldFont, color: accentColor,
          });

          invoicePage.drawRectangle({ x: 42, y: 632, width: 252, height: 70, color: surfaceColor });
          invoicePage.drawRectangle({ x: 318, y: 632, width: 252, height: 70, color: surfaceColor });
          drawLabel('Bill To', 56, 683);
          drawValue(loadRow.customer, 56, 660, 12, 36);
          drawLabel('Invoice Details', 332, 683);
          drawValue(`Date: ${formatDocumentDate(loadRow.loadDate, '-')}`, 332, 663, 9, 36);
          let detailsY = 647;
          if (invoiceSettings.showLoadId) {
            drawValue(`Load ID: ${loadRow.id || '-'}`, 332, detailsY, 9, 36);
            detailsY -= 14;
          }
          const identifierParts = [];
          if (invoiceSettings.showReferenceNumber) identifierParts.push(`Ref: ${loadRow.referenceNumber || '-'}`);
          if (invoiceSettings.showPoNumber) identifierParts.push(`PO: ${loadRow.poNumber || '-'}`);
          if (identifierParts.length) drawValue(identifierParts.join('   '), 332, detailsY, 9, 40);

          drawLabel('Shipment Information', 42, 604);
          invoicePage.drawLine({ start: { x: 42, y: 594 }, end: { x: 570, y: 594 }, thickness: 1, color: borderColor });
          drawLabel('Container', 42, 572);
          drawValue(loadRow.containerNumber, 42, 554, 10, 22);
          drawLabel('Appointment', 220, 572);
          drawValue(formatDocumentAppointment(loadRow.appointmentTime), 220, 554, 10, 28);
          if (invoiceSettings.showRouteDetails) {
            drawLabel('Route', 42, 526);
            drawValue(`Pickup: ${loadRow.pickup || '-'}`, 42, 508, 9, 88);
            drawValue(`Delivery: ${loadRow.delivery || '-'}`, 42, 492, 9, 88);
            drawValue(`Return: ${loadRow.returnLocation || '-'}`, 42, 476, 9, 88);
          }

          const chargesTop = invoiceSettings.showRouteDetails ? 438 : 492;
          drawLabel('Charges', 42, chargesTop + 24);
          invoicePage.drawRectangle({ x: 42, y: chargesTop - 2, width: 528, height: 25, color: primaryColor });
          invoicePage.drawText('Description', { x: 54, y: chargesTop + 6, size: 9, font: boldFont, color: rgb(1, 1, 1) });
          invoicePage.drawText('Amount', { x: 494, y: chargesTop + 6, size: 9, font: boldFont, color: rgb(1, 1, 1) });

          const parseMoney = (value) => {
            const number = Number(String(value || 0).replace(/[^0-9.-]/g, ''));
            return Number.isNaN(number) ? 0 : number;
          };

          const formatMoney = (value) => {
            const number = parseMoney(value);
            return `$${number.toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}`;
          };
          const parseCustomerExtraCharges = (load = {}) => {
            try {
              const parsed = JSON.parse(load.customerExtraChargesJson || '[]');
              return Array.isArray(parsed) ? parsed : [];
            } catch {
              return [];
            }
          };

          const linehaulAmount = parseMoney(loadRow.rate);
          const detentionAmount = parseMoney(loadRow.detention);
          const extraCharges = parseCustomerExtraCharges(loadRow)
            .map((charge) => ({
              type: String(charge.type || 'Extra Charge').trim() || 'Extra Charge',
              description: String(charge.description || '').trim(),
              amount: parseMoney(charge.amount),
            }))
            .filter((charge) => charge.description || charge.amount);
          const extraChargesTotal = extraCharges.reduce((sum, charge) => sum + charge.amount, 0);
          const invoiceTotalAmount = linehaulAmount + detentionAmount + extraChargesTotal;
          const chargeRows = [
            { description: 'Linehaul / Load Rate', amount: linehaulAmount },
            ...(detentionAmount > 0 ? [{ description: 'Detention', amount: detentionAmount }] : []),
            ...extraCharges.map((charge) => ({
              description: `${charge.type}${charge.description ? ` - ${charge.description}` : ''}`,
              amount: charge.amount,
            })),
          ];

          let chargeY = chargesTop - 24;
          chargeRows.forEach((row) => {
            invoicePage.drawText(String(row.description).slice(0, 58), {
              x: 54,
              y: chargeY,
              size: 9,
              font: regularFont,
              color: primaryColor,
            });

            invoicePage.drawText(formatMoney(row.amount), {
              x: 494,
              y: chargeY,
              size: 9,
              font: regularFont,
              color: primaryColor,
            });
            invoicePage.drawLine({ start: { x: 42, y: chargeY - 8 }, end: { x: 570, y: chargeY - 8 }, thickness: 0.5, color: borderColor });
            chargeY -= 24;
          });

          invoicePage.drawRectangle({ x: 378, y: chargeY - 35, width: 192, height: 42, color: surfaceColor });
          drawLabel('Total', 392, chargeY - 10);
          invoicePage.drawText(formatMoney(invoiceTotalAmount), {
            x: 474, y: chargeY - 17, size: 15, font: boldFont, color: primaryColor,
          });

          let footerY = Math.max(72, chargeY - 64);
          if (invoiceSettings.showNotes && loadRow.notes) {
            drawLabel('Notes', 42, footerY);
            drawValue(loadRow.notes, 42, footerY - 16, 9, 90);
            footerY -= 42;
          }
          invoicePage.drawLine({ start: { x: 42, y: footerY }, end: { x: 570, y: footerY }, thickness: 1, color: borderColor });
          invoicePage.drawText(safeText(invoiceSettings.paymentTerms || 'Due upon receipt'), {
            x: 42, y: footerY - 20, size: 9, font: boldFont, color: primaryColor,
          });
          invoicePage.drawText(safeText(invoiceSettings.footerMessage || 'Thank you for your business.').slice(0, 82), {
            x: 42, y: footerY - 38, size: 8, font: regularFont, color: mutedColor,
          });
          const invoiceBytes = await invoicePdf.save();
          const loadedInvoicePdf = await PDFDocument.load(invoiceBytes);
          const invoicePages = await mergedPdf.copyPages(
            loadedInvoicePdf,
            loadedInvoicePdf.getPageIndices()
          );
          invoicePages.forEach((page) => mergedPdf.addPage(page));

          for (const doc of orderedDocs) {
            const absolutePath = path.isAbsolute(doc.filePath)
              ? doc.filePath
              : path.join(__dirname, doc.filePath);

            const fileBytes = fs.readFileSync(absolutePath);
            const mimeType = getMimeTypeFromName(doc.name || doc.filePath || '');

            if (mimeType === 'application/pdf') {
              const sourcePdf = await PDFDocument.load(fileBytes);
              const copiedPages = await mergedPdf.copyPages(
                sourcePdf,
                sourcePdf.getPageIndices()
              );
              copiedPages.forEach((page) => mergedPdf.addPage(page));
            } else if (mimeType === 'image/jpeg') {
              const image = await mergedPdf.embedJpg(fileBytes);
              const page = mergedPdf.addPage([image.width, image.height]);
              page.drawImage(image, {
                x: 0,
                y: 0,
                width: image.width,
                height: image.height,
              });
            } else if (mimeType === 'image/png') {
              const image = await mergedPdf.embedPng(fileBytes);
              const page = mergedPdf.addPage([image.width, image.height]);
              page.drawImage(image, {
                x: 0,
                y: 0,
                width: image.width,
                height: image.height,
              });
            }
          }

          const pdfBytes = await mergedPdf.save();

          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader(
            'Content-Disposition',
            `inline; filename="${packetFilenameBase}.pdf"`
          );

          return res.send(Buffer.from(pdfBytes));
        } catch (packetErr) {
          console.error('Error generating customer packet PDF:', packetErr.message);
          return res.status(500).json({
            error: 'Failed to generate customer packet PDF',
            details: packetErr.message,
          });
        }
      }
    );
  });
});

app.post('/api/loads/:id/documents', authenticate, upload.array('files'), async (req, res) => {
  const files = req.files || [];
  const category = req.body.category || 'Other';
  const loadId = req.params.id;
  const companyId = req.company.companyId;

  if (!files.length) {
    return res.status(400).json({ error: 'No files uploaded' });
  }

  try {
    const loadRow = await new Promise((resolve, reject) => {
      db.get(
        `SELECT id, containerNumber, routeRevision, driver, isDriverReleased FROM loads WHERE id = ? AND companyId = ?`,
        [loadId, companyId],
        (err, row) => (err ? reject(err) : resolve(row))
      );
    });

    if (!loadRow) {
      return res.status(404).json({ error: 'Load not found' });
    }

    let moveId = String(req.body.moveId || '').trim();
    if (loadRow.routeRevision) {
      const active = await routeGet(db, `SELECT id,driverId FROM load_moves WHERE companyId=? AND loadId=?
        AND status NOT IN ('Completed','Cancelled') ORDER BY sequence LIMIT 1`,[companyId,loadId]);
      if (req.user.role === 'driver' && (!active || active.driverId !== req.user.driverId ||
          loadRow.driver !== req.user.driverId || !Number(loadRow.isDriverReleased) || moveId !== active.id))
        return res.status(409).json({error:'Movement changed. Refresh your assignments before uploading.'});
      if (!moveId && category.toUpperCase() === 'POD') moveId = active?.id || '';
    }
    if (moveId && !await routeGet(db, `SELECT id FROM load_moves WHERE id=? AND companyId=? AND loadId=?
      AND (? != 'driver' OR driverId=?)`,[moveId,companyId,loadId,req.user.role,req.user.driverId || '']))
      return res.status(409).json({error:'Movement unavailable.'});
    const docs = [];

    for (const f of files) {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

      let savedPath = f.path;
      let savedName = f.originalname;
      let savedMimeType = f.mimetype || 'Unknown';

      const isImage =
        savedMimeType.startsWith('image/') ||
        /\.(jpg|jpeg|png|webp)$/i.test(f.originalname);

      // 👉 CONVERT IMAGE TO PDF
      if (isImage) {
        const pdfDoc = await PDFDocument.create();

        const imageBuffer = await prepareDocumentImage(f.path, { compact: req.user.role === 'driver' });
        const jpgImage = await pdfDoc.embedJpg(imageBuffer);

        const jpgDims = jpgImage.scale(1);

        const page = pdfDoc.addPage([jpgDims.width, jpgDims.height]);
        page.drawImage(jpgImage, {
          x: 0,
          y: 0,
          width: jpgDims.width,
          height: jpgDims.height,
        });

        const pdfBytes = await pdfDoc.save();

        const pdfPath = f.path.replace(/\.[^.]+$/, '.pdf');
        fs.writeFileSync(pdfPath, pdfBytes);

        // delete original image
        if (fs.existsSync(f.path)) {
          fs.unlinkSync(f.path);
        }

        savedPath = pdfPath;
        savedName = f.originalname.replace(/\.[^.]+$/, '.pdf');
        savedMimeType = 'application/pdf';
      }

      await routeRun(db,`INSERT INTO documents (id, loadId, name, size, type, category, filePath, uploadedAt, moveId)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,[id,loadId,savedName,`${(fs.statSync(savedPath).size / 1024).toFixed(1)} KB`,
          savedMimeType,category,savedPath,new Date().toISOString(),moveId]);
      docs.push({
        moveId,
        id,
        name: savedName,
        size: `${(fs.statSync(savedPath).size / 1024).toFixed(1)} KB`,
        type: savedMimeType,
        category,
        url: `/uploads/${path.basename(savedPath)}`,
      });
    }

    writeAuditLog(req, {
      action: 'DOCUMENT_UPLOAD',
      entityType: 'DOCUMENT',
      entityId: loadId,
      entityLabel: loadRow.containerNumber || loadId,
      oldValue: null,
      newValue: {
        loadId,
        category,
        documents: docs.map((doc) => ({
          id: doc.id,
          name: doc.name,
          size: doc.size,
          type: doc.type,
          category: doc.category,
        })),
      },
      changedFields: {
        documents: { oldValue: '', newValue: docs.map((doc) => doc.name).join(', ') },
      },
    });

    res.json(docs);
  } catch (error) {
    console.error('Error uploading documents:', error.message);
    res.status(500).json({ error: 'Failed to upload documents' });
  }
});

app.put('/api/documents/:id', authenticate, (req, res) => {
  const { category } = req.body;
  const companyId = req.company.companyId;

  db.run(
    `UPDATE documents
     SET category = ?
     WHERE id = ?
       AND loadId IN (SELECT id FROM loads WHERE companyId = ?)`,
    [category, req.params.id, companyId],
    function (err) {
      if (err) return res.status(500).json({ error: 'Failed to update document' });
      if (this.changes === 0) return res.status(404).json({ error: 'Document not found' });
      res.json({ success: true });
    }
  );
});

app.get('/api/documents/:id/file', authenticate, (req, res) => {
  const docId = req.params.id;
  const companyId = req.company.companyId;

  db.get(
    `SELECT d.*, ${portHoustonDocumentScopeColumns}
     FROM documents d
     JOIN loads l ON l.id = d.loadId
     JOIN companies c ON c.id = l.companyId
     WHERE d.id = ? AND l.companyId = ?`,
    [docId, companyId],
    (err, doc) => {
      if (err) {
        console.error('Error fetching document file:', err.message);
        return res.status(500).json({ error: 'Failed to fetch document' });
      }

      if (!doc || !isPortHoustonDocumentVisible(doc) || !doc.filePath) {
        return res.status(404).json({ error: 'Document not found' });
      }

      if (/^https?:\/\//i.test(String(doc.filePath))) {
        return res.redirect(doc.filePath);
      }

      const absolutePath = path.isAbsolute(doc.filePath)
        ? doc.filePath
        : path.resolve(rootDir, doc.filePath);

      if (!fs.existsSync(absolutePath)) {
        console.error('Document file missing on disk:', absolutePath);
        return res.status(404).json({ error: 'Document file missing' });
      }

      res.setHeader('Content-Type', doc.type || 'application/octet-stream');
      res.setHeader(
        'Content-Disposition',
        `inline; filename="${String(doc.name || 'document').replace(/"/g, '')}"`
      );
      return res.sendFile(absolutePath);
    }
  );
});

app.delete('/api/documents/:id', authenticate, (req, res) => {
  const docId = req.params.id;
  const companyId = req.company.companyId;

  db.get(
    `SELECT d.*
     FROM documents d
     JOIN loads l ON l.id = d.loadId
     WHERE d.id = ? AND l.companyId = ?`,
    [docId, companyId],
    (err, doc) => {
    if (err || !doc) return res.status(404).json({ error: 'Document not found' });

    if (doc.filePath && !/^https?:\/\//i.test(String(doc.filePath)) && fs.existsSync(doc.filePath)) {
      fs.unlinkSync(doc.filePath);
    }

    db.run(`DELETE FROM documents WHERE id = ?`, [docId], (deleteErr) => {
      if (deleteErr) return res.status(500).json({ error: 'Failed to delete document' });
      res.json({ success: true });
    });
    }
  );
});
app.delete('/api/loads/:id', authenticate, requireRoles(dispatchLocationRoles), (req, res) => {
  const companyId = req.company.companyId;
  const loadId = req.params.id;

  db.get(
    `SELECT * FROM loads WHERE id = ? AND companyId = ?`,
    [loadId, companyId],
    (findErr, existingLoad) => {
      if (findErr) {
        console.error('Error finding load before delete:', findErr.message);
        return res.status(500).json({ error: 'Failed to delete load' });
      }

      if (!existingLoad) {
        return res.status(404).json({ error: 'Load not found' });
      }

      db.run(
        `UPDATE loads
         SET deletedAt = ?, deletedBy = ?, isDriverReleased = 0
         WHERE id = ? AND companyId = ? AND COALESCE(deletedAt, '') = ''`,
        [new Date().toISOString(), String(req.user?.id || req.user?.userId || req.user?.email || ''), loadId, companyId],
        function (err) {
      if (err) {
        console.error('Error deleting load:', err.message);
        return res.status(500).json({ error: 'Failed to delete load' });
      }

      if (this.changes === 0) {
        return res.status(404).json({ error: 'Load not found' });
      }

      writeAuditLog(req, {
        action: 'SOFT_DELETE',
        entityType: 'LOAD',
        entityId: loadId,
        entityLabel: existingLoad.containerNumber || loadId,
        oldValue: existingLoad,
        newValue: null,
        changedFields: {},
      });

      res.json({ success: true, softDeleted: true, changes: this.changes });
        }
      );
    }
  );
});

app.put('/api/loads/:id/restore', authenticate, requireRoles(dispatchLocationRoles), (req, res) => {
  const companyId = req.company.companyId;
  const loadId = String(req.params.id || '').trim();

  db.get(`SELECT * FROM loads WHERE id = ? AND companyId = ?`, [loadId, companyId], (findErr, existingLoad) => {
    if (findErr) return res.status(500).json({ error: findErr.message });
    if (!existingLoad || !String(existingLoad.deletedAt || '').trim()) {
      return res.status(404).json({ error: 'Deleted load not found.' });
    }

    db.run(
      `UPDATE loads SET deletedAt = '', deletedBy = '' WHERE id = ? AND companyId = ?`,
      [loadId, companyId],
      function restoreLoad(err) {
        if (err) return res.status(500).json({ error: err.message });
        writeAuditLog(req, {
          action: 'RESTORE', entityType: 'LOAD', entityId: loadId,
          entityLabel: existingLoad.containerNumber || loadId,
          oldValue: { deletedAt: existingLoad.deletedAt, deletedBy: existingLoad.deletedBy },
          newValue: { deletedAt: '', deletedBy: '' },
        });
        res.json({ success: true, restored: true, id: loadId });
      }
    );
  });
});

app.put('/api/loads/:id/container-number', authenticate, (req, res) => {
  const companyId = req.company.companyId;
  const loadId = req.params.id;
  const containerNumber = String(req.body?.containerNumber || '').trim().toUpperCase();
  const chassisNumber = String(req.body?.chassisNumber || '').trim().toUpperCase();
  const isDriver = req.user?.role === 'driver';
  const driverId = req.user?.driverId;

  if (!containerNumber && !chassisNumber) {
    return res.status(400).json({ error: 'Container number or chassis number is required' });
  }

  const lookupQuery = isDriver
    ? `SELECT id, containerNumber, chassisNumber, driver FROM loads WHERE id = ? AND companyId = ? AND driver = ?`
    : `SELECT id, containerNumber, chassisNumber, driver FROM loads WHERE id = ? AND companyId = ?`;
  const lookupParams = isDriver
    ? [loadId, companyId, driverId]
    : [loadId, companyId];

  db.get(lookupQuery, lookupParams, (findErr, existingLoad) => {
    if (findErr) {
      console.error('Error finding load for container update:', findErr.message);
      return res.status(500).json({ error: 'Failed to update container number' });
    }

    if (!existingLoad) {
      return res.status(404).json({ error: 'Load not found or not allowed' });
    }

    if (existingLoad.containerNumber && containerNumber) {
      return res.status(409).json({
        error: 'This load already has a container number. Dispatch must edit it if a correction is needed.',
      });
    }

    if (existingLoad.chassisNumber && chassisNumber) {
      return res.status(409).json({
        error: 'This load already has a chassis number. Dispatch must edit it if a correction is needed.',
      });
    }

    findDuplicateContainerLoad(companyId, containerNumber, loadId, (duplicateErr, duplicateLoad) => {
      if (duplicateErr) {
        console.error('Error checking duplicate container:', duplicateErr.message);
        return res.status(500).json({ error: 'Failed to validate container number' });
      }

      if (duplicateLoad) {
        return res.status(409).json({
          error: `Container ${containerNumber} is already assigned to load ${duplicateLoad.id}.`,
        });
      }

    db.run(
      `UPDATE loads
       SET containerNumber = COALESCE(NULLIF(?, ''), containerNumber),
           chassisNumber = COALESCE(NULLIF(?, ''), chassisNumber)
       WHERE id = ? AND companyId = ? ${isDriver ? 'AND driver = ?' : ''}
         AND (? = '' OR COALESCE(containerNumber, '') = '')
         AND (? = '' OR COALESCE(chassisNumber, '') = '')`,
      [containerNumber, chassisNumber, ...lookupParams, containerNumber, chassisNumber],
      function (err) {
        if (err) {
          console.error('Error updating container number:', err.message);
          return res.status(500).json({ error: 'Failed to update container number' });
        }

        if (!this.changes) {
          return res.status(409).json({ error: 'Assignment or equipment changed. Refresh the load before continuing.' });
        }

        const nextContainerNumber = containerNumber || existingLoad.containerNumber || '';
        const nextChassisNumber = chassisNumber || existingLoad.chassisNumber || '';

        writeAuditLog(req, {
          action: 'UPDATE',
          entityType: 'LOAD',
          entityId: loadId,
          entityLabel: nextContainerNumber || nextChassisNumber || loadId,
          oldValue: {
            containerNumber: existingLoad.containerNumber || '',
            chassisNumber: existingLoad.chassisNumber || '',
          },
          newValue: {
            containerNumber: nextContainerNumber,
            chassisNumber: nextChassisNumber,
          },
          changedFields: {
            containerNumber: {
              oldValue: existingLoad.containerNumber || '',
              newValue: nextContainerNumber,
            },
            chassisNumber: {
              oldValue: existingLoad.chassisNumber || '',
              newValue: nextChassisNumber,
            },
          },
        });

        res.json({
          success: true,
          loadId,
          containerNumber: nextContainerNumber,
          chassisNumber: nextChassisNumber,
        });
      }
    );
    });
  });
});

app.put('/api/loads/:id/billing-status', authenticate, (req, res) => {
  const loadId = String(req.params.id || '').trim();
  const companyId = req.company.companyId;
  const billingStatus = String(req.body?.billingStatus || '').trim();

  if (req.user?.role === 'driver') {
    return res.status(403).json({ error: 'Drivers cannot change billing status.' });
  }

  const allowedStatuses = ['', 'Ready To Bill', 'Needs Review'];
  if (!allowedStatuses.includes(billingStatus)) {
    return res.status(400).json({ error: 'Invalid billing status.' });
  }

  db.get(
    `SELECT id, containerNumber, billingStatus, status, deletedAt FROM loads WHERE id = ? AND companyId = ?`,
    [loadId, companyId],
    (findErr, oldLoad) => {
      if (findErr) {
        console.error('Error reading load billing status:', findErr.message);
        return res.status(500).json({ error: 'Failed to update billing status.' });
      }

      if (!oldLoad) {
        return res.status(404).json({ error: 'Load not found.' });
      }

      if (billingStatus === 'Needs Review' &&
          (String(oldLoad.deletedAt || '').trim() || !['completed', 'delivered'].includes(String(oldLoad.status || '').trim().toLowerCase()))) {
        return res.status(409).json({ error: 'Only completed loads can be returned for review.' });
      }

      db.run(
        `UPDATE loads SET billingStatus = ? WHERE id = ? AND companyId = ?`,
        [billingStatus, loadId, companyId],
        function updateBillingStatus(err) {
          if (err) {
            console.error('Error updating billing status:', err.message);
            return res.status(500).json({ error: 'Failed to update billing status.' });
          }

          writeAuditLog(req, {
            action: 'BILLING_STATUS_CHANGE',
            entityType: 'LOAD',
            entityId: loadId,
            entityLabel: oldLoad.containerNumber || loadId,
            oldValue: { billingStatus: oldLoad.billingStatus || '' },
            newValue: { billingStatus },
            changedFields: {
              billingStatus: {
                oldValue: oldLoad.billingStatus || '',
                newValue: billingStatus,
              },
            },
          });

          db.get(
            `SELECT * FROM loads WHERE id = ? AND companyId = ?`,
            [loadId, companyId],
            (readErr, updatedLoad) => {
              if (readErr) {
                console.error('Error reading updated billing load:', readErr.message);
                return res.status(500).json({ error: 'Billing status updated, but failed to read load.' });
              }
              syncLoadMoves(updatedLoad, (moveErr) => {
                if (moveErr) {
                  console.error('Error syncing load moves after update:', moveErr.message);
                  return res.status(500).json({ error: 'Load updated, but its movement plan could not be saved.' });
                }
                attachMovesToLoads([updatedLoad], (attachErr, rows) => {
                  if (attachErr) return res.status(500).json({ error: attachErr.message });
                  res.json(rows[0]);
                });
              });
            }
          );
        }
      );
    }
  );
});

const updateCurrentMoveForLoadStatus = (req, loadId, status, callback, allowInitialPlan = true) => {
  const companyId = req.company.companyId;
  const driverId = req.user?.role === 'driver' ? String(req.user?.driverId || '').trim() : '';
  db.get(
    `SELECT * FROM load_moves
     WHERE companyId = ? AND loadId = ? AND status NOT IN ('Completed', 'Cancelled', 'Waiting Customer', 'Ready for Pickup')
       AND (? = '' OR TRIM(LOWER(driverId)) = TRIM(LOWER(?)))
     ORDER BY sequence ASC LIMIT 1`,
    [companyId, loadId, driverId, driverId],
    (findErr, move) => {
      if (findErr) return callback(findErr);
      if (move?.moveType === 'DELIVERY' && !String(move.driverId || '').trim()) {
        return callback(new Error('Assign the delivery driver before updating this movement.'));
      }
      if (!move) {
        if (!allowInitialPlan) return callback(null);
        // Capture an unplanned first movement while its driver and initial pay
        // still belong to this load; never infer a historical driver's pay.
        return db.get(
          `SELECT * FROM loads WHERE id = ? AND companyId = ? AND workflowType IN ('DROP_AND_PICK', 'PRE_PULL_LIVE')
           AND TRIM(COALESCE(driver, '')) != ''
           AND NOT EXISTS (SELECT 1 FROM load_moves WHERE companyId = loads.companyId AND loadId = loads.id)`,
          [loadId, companyId],
          (loadErr, load) => {
            if (loadErr || !load) return callback(loadErr || null);
            syncLoadMoves(load, (planErr) => planErr ? callback(planErr) :
              updateCurrentMoveForLoadStatus(req, loadId, status, callback, false));
          }
        );
      }
      const now = new Date().toISOString();
      const completedAt = status === 'Dropped' && req.body?.dropDateTime && Number.isFinite(Date.parse(req.body.dropDateTime))
        ? new Date(req.body.dropDateTime).toISOString() : now;
      const isComplete = status === 'Dropped' || status === 'Delivered';
      const nextMoveStatus = isComplete ? 'Completed' : status;
      db.run(
        `UPDATE load_moves SET status = ?, startedAt = CASE WHEN startedAt = '' THEN ? ELSE startedAt END,
           completedAt = ?, completedBy = ?, updatedAt = ?,
           driverRate = CASE WHEN moveType IN ('DROP', 'PRE_PULL') THEN COALESCE(
             (SELECT driverRate FROM loads WHERE id = load_moves.loadId AND companyId = load_moves.companyId
              AND TRIM(LOWER(driver)) = TRIM(LOWER(load_moves.driverId))), driverRate) ELSE driverRate END
         WHERE id = ? AND companyId = ?`,
        [
          nextMoveStatus,
          now,
          isComplete ? completedAt : '',
          isComplete ? (driverId || move.driverId || '') : '',
          now,
          move.id,
          companyId,
        ],
        (updateErr) => {
          if (updateErr) return callback(updateErr);
          writeAuditLog(req, {
            action: isComplete ? 'MOVE_COMPLETE' : 'MOVE_STATUS_CHANGE',
            entityType: 'LOAD_MOVE', entityId: move.id, entityLabel: loadId,
            oldValue: { status: move.status, completedAt: move.completedAt || '', completedBy: move.completedBy || '' },
            newValue: { status: nextMoveStatus, completedAt: isComplete ? completedAt : '', completedBy: isComplete ? (driverId || move.driverId || '') : '' },
          });
          if (!isComplete) return callback(null);
          db.get(
            `SELECT * FROM load_moves WHERE companyId = ? AND loadId = ? AND sequence > ? ORDER BY sequence ASC LIMIT 1`,
            [companyId, loadId, move.sequence],
            (nextErr, nextMove) => {
              if (nextErr) return callback(nextErr);
              const waitingForCustomer = nextMove?.status === 'Waiting Customer' ||
                (move.moveType === 'PRE_PULL' && nextMove?.moveType === 'DELIVERY');
              const nextLoadStatus = ['EMPTY_YARD', 'YARD_RETURN'].includes(nextMove?.moveType)
                ? 'Pending'
                : status === 'Delivered'
                ? 'Delivered'
                : waitingForCustomer
                  ? 'Dropped'
                  : (nextMove ? 'Pending' : status);
              const releaseAssignment = Boolean(nextMove) && nextLoadStatus !== 'Delivered';
              db.run(
                `UPDATE loads
                 SET driver = CASE WHEN ? = 1 THEN '' ELSE driver END,
                     truck = CASE WHEN ? = 1 THEN '' ELSE truck END,
                     status = ?
                 WHERE id = ? AND companyId = ?`,
                [
                  releaseAssignment ? 1 : 0,
                  releaseAssignment ? 1 : 0,
                  nextLoadStatus,
                  loadId,
                  companyId,
                ],
                (loadErr) => callback(loadErr || null)
              );
            }
          );
        }
      );
    }
  );
};

app.put('/api/loads/:id/status', authenticate, (req, res) => {
  const loadId = req.params.id;
  const { status, dropDateTime, droppedBy } = req.body;
  const companyId = req.company.companyId;
  const isDriver = req.user?.role === 'driver';
  const driverId = req.user?.driverId;

  if (!status) {
    return res.status(400).json({ error: 'Status is required' });
  }

  const allowedStatuses = [
    'Arrived at Pickup',
    'Loaded',
    'In Transit',
    'Dropped',
    'Delivered',
  ];

  if (!allowedStatuses.includes(status)) {
    return res.status(400).json({ error: 'Invalid status value' });
  }

  const updateStatus = () => {
    const effectiveDropDateTime =
      status === 'Dropped' ? dropDateTime || new Date().toISOString() : dropDateTime || '';
    const effectiveDroppedBy =
      status === 'Dropped' ? String(isDriver ? driverId : droppedBy || '').trim() : '';

    const query = isDriver
      ? `UPDATE loads
         SET status = ?,
             dropDateTime = ?,
             availabilityStatus = '',
             droppedBy = CASE WHEN ? != '' THEN ? ELSE droppedBy END,
             dropMoveStatus = CASE WHEN movementMode = 'DropHook' AND ? = 'Dropped' THEN 'Complete' ELSE dropMoveStatus END,
             pickupMoveStatus = CASE
               WHEN movementMode = 'DropHook' AND ? = 'Dropped' THEN 'Ready'
               WHEN movementMode = 'DropHook' AND ? = 'Delivered' THEN 'Complete'
               ELSE pickupMoveStatus END
         WHERE id = ? AND companyId = ? AND driver = ?`
      : `UPDATE loads
         SET status = ?,
             dropDateTime = ?,
             availabilityStatus = '',
             droppedBy = CASE WHEN ? != '' THEN ? ELSE droppedBy END,
             dropMoveStatus = CASE WHEN movementMode = 'DropHook' AND ? = 'Dropped' THEN 'Complete' ELSE dropMoveStatus END,
             pickupMoveStatus = CASE
               WHEN movementMode = 'DropHook' AND ? = 'Dropped' THEN 'Ready'
               WHEN movementMode = 'DropHook' AND ? = 'Delivered' THEN 'Complete'
               ELSE pickupMoveStatus END
         WHERE id = ? AND companyId = ?`;

    const params = isDriver
      ? [status, effectiveDropDateTime, effectiveDroppedBy, effectiveDroppedBy, status, status, status, loadId, companyId, driverId]
      : [status, effectiveDropDateTime, effectiveDroppedBy, effectiveDroppedBy, status, status, status, loadId, companyId];

    db.get(
      `SELECT id, status, workflowType, delivery, dropType, dropLocation, dropDateTime, droppedBy, availabilityStatus, containerNumber FROM loads WHERE id = ? AND companyId = ?`,
      [loadId, companyId],
      (oldErr, oldLoad) => {
        if (oldErr) {
          console.error('Error reading load before status change:', oldErr.message);
          return res.status(500).json({ error: 'Failed to update load status' });
        }

        if (status === 'Dropped' && normalizeLoadWorkflow(oldLoad?.workflowType) === 'PRE_PULL_LIVE' &&
            !String(oldLoad?.dropLocation || '').trim()) {
          return res.status(400).json({ error: 'Add the pre-pull yard location before recording the drop.' });
        }

        db.run(query, params, function (err) {
          if (err) {
            console.error('Error updating load status:', err.message);
            return res.status(500).json({ error: 'Failed to update load status' });
          }

          if (this.changes === 0) {
            return res.status(404).json({ error: 'Load not found or not allowed' });
          }

          const automaticDropLocation =
            status === 'Dropped' && normalizeLoadWorkflow(oldLoad?.workflowType) === 'DROP_AND_PICK'
              ? oldLoad?.delivery || ''
              : oldLoad?.dropLocation || '';
          const newStatusValue = {
            status,
            dropDateTime: effectiveDropDateTime,
            droppedBy: effectiveDroppedBy || oldLoad?.droppedBy || '',
            dropType: status === 'Dropped' && normalizeLoadWorkflow(oldLoad?.workflowType) === 'DROP_AND_PICK' ? 'Customer' : oldLoad?.dropType || '',
            dropLocation: automaticDropLocation,
            availabilityStatus: '',
          };
          const oldStatusValue = {
            status: oldLoad?.status || '',
            dropDateTime: oldLoad?.dropDateTime || '',
            droppedBy: oldLoad?.droppedBy || '',
            dropType: oldLoad?.dropType || '',
            dropLocation: oldLoad?.dropLocation || '',
            availabilityStatus: oldLoad?.availabilityStatus || '',
          };

          writeAuditLog(req, {
            action: 'STATUS_CHANGE',
            entityType: 'LOAD',
            entityId: loadId,
            entityLabel: oldLoad?.containerNumber || loadId,
            oldValue: oldStatusValue,
            newValue: newStatusValue,
            changedFields: getChangedFields(oldStatusValue, newStatusValue),
          });

          updateCurrentMoveForLoadStatus(req, loadId, status, (moveErr) => {
            if (moveErr) {
              console.error('Error updating current load movement:', moveErr.message);
              return res.status(500).json({ error: 'Load status changed, but the movement history could not be updated.' });
            }
            res.json({
              success: true,
              loadId,
              status,
              dropDateTime: effectiveDropDateTime,
              droppedBy: effectiveDroppedBy || oldLoad?.droppedBy || '',
              dropType: newStatusValue.dropType,
              dropLocation: automaticDropLocation,
              availabilityStatus: '',
            });
          });
        });
      }
    );
  };

  if (isDriver && status === 'Delivered') {
    db.all(
      `SELECT category, type
       FROM documents
       WHERE loadId = ?
         AND loadId IN (
           SELECT id FROM loads WHERE companyId = ? AND driver = ?
         )`,
      [loadId, companyId, driverId],
      (docErr, documents) => {
        if (docErr) {
          console.error('Error checking completion documents:', docErr.message);
          return res.status(500).json({ error: 'Failed to verify paperwork' });
        }

        if (!hasRequiredCompletionDocuments(documents)) {
          return res.status(400).json({
            error: 'POD is required before completing this load.',
          });
        }

        updateStatus();
      }
    );
    return;
  }

  updateStatus();
});

console.log('SERVER FILE LOADED');
console.log('Invoice routes mounted at /api/invoices');

app.get('/account.html', (_req,res,next) => {
  res.set({ 'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer', 'X-Frame-Options':'DENY' });
  next();
});

if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get(/^(?!\/api\/|\/uploads\/).*/, (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
} else {
  console.warn(`Frontend dist folder not found at ${distDir}. Run npm run build before production start.`);
}

if (isProduction) {
  const backupSchedule = process.env.BACKUP_CRON_SCHEDULE || '0 3 * * *';
  let backupRunning = false;
  cron.schedule(backupSchedule, async () => {
    if (backupRunning) return;
    backupRunning = true;
    try {
      await runBackup();
    } catch (error) {
      console.error('Scheduled database backup failed:', error.message);
    } finally {
      backupRunning = false;
    }
  });
  console.log(`Scheduled database backups: "${backupSchedule}"`);
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
  startAutomaticPortHoustonAvailabilityChecks();
  startAutomaticPortHoustonEirChecks();
  startDriverExpirationReminderChecks(db);
  startDriverNotifications(db);
});
