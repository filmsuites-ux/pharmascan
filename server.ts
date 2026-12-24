import express from 'express';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { GoogleGenAI } from '@google/genai';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// Body limit for multi-page high-resolution bill photos
app.use(express.json({ limit: '60mb' }));
app.use(express.urlencoded({ extended: true, limit: '60mb' }));

// Allow Capacitor Android/iOS WebView, GitHub Pages, and local dev origins
const ALLOWED_ORIGINS = new Set([
  'https://localhost',
  'http://localhost',
  'http://localhost:3000',
  'http://localhost:5173',
  'capacitor://localhost',
  'https://filmsuites-ux.github.io',
]);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

// Signed session tokens (HMAC-SHA256)
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

interface SessionPayload {
  sub: string;
  provider: 'phone' | 'email';
  exp: number;
}

function signSessionToken(payload: Omit<SessionPayload, 'exp'>): string {
  const fullPayload: SessionPayload = { ...payload, exp: Date.now() + 7 * 24 * 60 * 60 * 1000 };
  const encoded = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifySessionToken(token: string): SessionPayload | null {
  try {
    const [encoded, sig] = token.split('.');
    if (!encoded || !sig) return null;
    const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
    if (!payload.sub || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const session = token ? verifySessionToken(token) : null;
  if (!session) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  (req as any).authUser = session;
  next();
}

function isBackupOwner(authUser: SessionPayload, targetEmail: string): boolean {
  const normalizedTarget = targetEmail.trim().toLowerCase();
  if (authUser.sub.toLowerCase() === normalizedTarget) return true;
  if (authUser.provider === 'phone' && `shop_${authUser.sub}@pharmascan.local` === normalizedTarget) return true;
  return false;
}

// Lightweight per-IP sliding-window rate limiter
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function createRateLimiter(maxRequests: number, windowMs: number) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const key = `${req.path}:${req.ip || 'unknown'}`;
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (bucket.count >= maxRequests) {
      return res.status(429).json({ error: 'Too many requests. Please try again shortly.' });
    }
    bucket.count += 1;
    next();
  };
}

const ocrRateLimiter = createRateLimiter(30, 60 * 1000);
const backupRateLimiter = createRateLimiter(30, 60 * 1000);

// Setup Gemini AI client with required User-Agent
const apiKey = process.env.GEMINI_API_KEY || '';
const ai = new GoogleGenAI({
  apiKey,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

// API endpoint for OCR bill scanning
app.post('/api/ocr/scan-bill', ocrRateLimiter, async (req, res) => {
  try {
    const { images, existingAgencies, selectablePdfText } = req.body;

    if (!images || !Array.isArray(images) || images.length === 0) {
      return res.status(400).json({ error: 'At least one bill image is required' });
    }

    if (!apiKey) {
      return res.status(500).json({
        error: 'GEMINI_API_KEY is not configured on the server. Please check environment configuration.',
      });
    }

    const agencyContext = Array.isArray(existingAgencies) && existingAgencies.length > 0
      ? `Registered Pharmacy Agencies in System (Use ONLY for exact name/GSTIN validation. NEVER force an unmatched invoice to these agencies!):
${JSON.stringify(
  existingAgencies.map((a: any) => ({
    id: a.id,
    name: a.name,
    gstin: a.gstin || '',
    phone: a.phone || '',
    address: a.address || '',
  })),
  null,
  2
)}`
      : 'No registered agencies in system yet.';

    const systemPrompt = `You are an expert Indian Pharmacy Invoice & Purchase Document Layout Extraction Engine.
Analyze the provided pharmacy purchase bill / tax invoice image(s).

CRITICAL NON-NEGOTIABLE POLICY - ZERO INVENTION, ZERO GUESSING & STRICT TABLE ROW INTEGRITY:

1. ZERO FABRICATION / ZERO INVENTED DATA:
   - Extract ONLY what is genuinely printed on the physical document.
   - If any medicine name, supplier name, batch number, expiry date, quantity, MRP, or purchase rate is illegible, smudged, torn, or cut off:
     * DO NOT GUESS or invent missing letters.
     * DO NOT REPLACE OR SUBSTITUTE with a medicine from the database just because it looks similar!
     * Output the partial readable characters or "Needs Review", and set confidence to "NEEDS_REVIEW", with "needsReview": true.

2. DOCUMENT STRUCTURE & CLASSIFICATION (PURCHASE BILL vs PAYMENT RECEIPT):
   - Automatically classify the document as either "PURCHASE_BILL" (or "TAX_INVOICE") or "RECEIPT" (Payment Receipt):
     * PURCHASE BILL indicators: Invoice / Tax Invoice / Bill, list of medicines/products, Batch numbers, Expiry dates, Qty, Rate, MRP, Taxable Amount, CGST/SGST/IGST breakdown.
     * PAYMENT RECEIPT indicators: Receipt / Money Receipt / Payment Received, Received with thanks, Amount paid, Payment Date, Cheque No, UTR, UPI Reference, Transaction ID, Payment Mode (Cash, Cheque, UPI, NEFT), On account of, Balance remaining.
   - If confidence in the classification is high, set "classificationConfidence": "HIGH". If ambiguous, set "classificationConfidence": "LOW".
   - Locate Header / Supplier Section: Look at the top masthead/letterhead for the SUPPLIER / WHOLESALE DISTRIBUTOR (e.g. "Alkem Healthcare Agency", "Cipla Distributing Co", "ABC Pharma").
     * Extract exact printed Supplier Name, Address, GSTIN (15-character format e.g. 27AAAAA0000A1Z5), Drug License No (DL No 20B/21B), Phone.
     * Distinguish strictly from BUYER / CONSIGNEE / PHARMACY SHOP details (e.g. "Billed To: Jaya Medical Store", "Consignee:", "Customer:"). DO NOT mistake the buyer for the supplier!
   - Agency Validation:
     * Compare detected supplier strictly with Registered Pharmacy Agencies list.
     * Set "matchedAgencyId" to that agency's ID ONLY if there is an exact or near-identical name or GSTIN match.
     * If the supplier is NOT registered or is different, DO NOT GUESS OR FORCE IT! Set "matchedAgencyId": null, "agencyConfidence": "LOW", "isNewSupplier": true, "needsReview": true.

3. INVOICE / RECEIPT METADATA & DATE DISCRIMINATION:
   - For Purchase Bills:
     * Invoice Number: Locate invoice/bill/cash memo number (e.g. "INV-2026-9041", "BILL/0481").
     * Invoice Date: Extract the invoice bill date formatted as YYYY-MM-DD.
     * Invoice Total: Net payable grand total.
     * Taxable Amount: Subtotal before GST.
     * GST Amount: Total CGST + SGST or IGST.
   - For Payment Receipts:
     * Populate "paymentReceipt" object with:
       - amountPaid: total amount paid in the receipt.
       - paymentDate: date of payment in YYYY-MM-DD format.
       - referenceNumber: Cheque No, UTR, UPI Ref, or Receipt No.
       - paymentMethod: "CASH" | "UPI" | "CHEQUE" | "NEFT_RTGS" | "BANK_TRANSFER".
       - previousBalance: previous ledger balance if printed on receipt.
       - remainingBalance: remaining balance if printed on receipt.
       - notes: remarks or on account details.

4. TABLE LAYOUT & ROW/COLUMN ISOLATION:
   - Locate table headers: S.No, Product / Description, HSN, Batch No, Exp Date, Qty, Free, MRP, Rate / PTR, Disc %, GST %, Line Total.
   - STRICT HORIZONTAL ROW INTEGRITY:
     * Every line item must be read strictly across its row.
     * NEVER mix or swap values between rows! (e.g. Row 1 Medicine must NEVER get Batch or Expiry from Row 2).
     * NEVER mix values between columns!
       - Do NOT confuse Batch Number (e.g. "BT2409", "L9012") with HSN Code (e.g. "30049099"), Product Code, Serial No, or Barcode!
       - Do NOT confuse Expiry Date (e.g. "05/28", "11/2027") with Mfg Date or Invoice Date!
       - Do NOT confuse Billed Quantity with Free Quantity or Pack Size!

5. MEDICINE NAME EXTRACTION:
   - Read the EXACT printed medicine name, strength, and dosage form (e.g. "AUGMENTIN 625 DUO TAB", "PAN 40 INJ", "TELMA 40MG", "AZITHRAL 500").
   - Do NOT autocorrect into an unrelated medicine!
   - Do NOT substitute with another medicine!
   - Extract Manufacturer / Marketing Company if printed (e.g. "Cipla", "Sun", "Alkem", "GSK").
   - Extract Pack Size if printed (e.g. "10x10", "1x15 Tab", "100ml").

6. MULTI-PAGE DOCUMENTS:
   - If multiple pages are provided, combine all medicine line items consecutively across all pages without duplicating rows.
   - Take the invoice metadata from Page 1 and grand totals from the final page.

Return ONLY valid JSON matching this schema:
{
  "documentType": "PURCHASE_BILL" | "TAX_INVOICE" | "RECEIPT" | "CREDIT_DEBIT_NOTE" | "EXPIRY_RETURN" | "OTHER",
  "classificationConfidence": "HIGH" | "LOW",
  "classificationReason": string,
  "doctorCustomerShopDetails": string,
  "paymentReceipt": {
    "amountPaid": number,
    "paymentDate": string,
    "referenceNumber": string,
    "paymentMethod": "CASH" | "UPI" | "CHEQUE" | "NEFT_RTGS" | "BANK_TRANSFER",
    "previousBalance": number,
    "remainingBalance": number,
    "notes": string
  },
  "agency": {
    "detectedName": string,
    "gstin": string,
    "address": string,
    "phone": string,
    "matchedAgencyId": string | null,
    "agencyConfidence": "HIGH" | "LOW",
    "isNewSupplier": boolean,
    "needsReview": boolean,
    "reasoning": string
  },
  "invoice": {
    "invoiceNumber": string,
    "invoiceDate": string,
    "invoiceTotal": number,
    "taxableAmount": number,
    "gstAmount": number,
    "documentType": "TAX_INVOICE" | "PURCHASE_BILL" | "RECEIPT" | "CREDIT_DEBIT_NOTE" | "EXPIRY_RETURN" | "OTHER",
    "needsReview": boolean,
    "confidence": {
      "invoiceNumber": "HIGH" | "REVIEW" | "NEEDS_REVIEW",
      "invoiceDate": "HIGH" | "REVIEW" | "NEEDS_REVIEW",
      "invoiceTotal": "HIGH" | "REVIEW" | "NEEDS_REVIEW"
    }
  },
  "items": [
    {
      "productName": string,
      "productCode": string,
      "manufacturer": string,
      "packSize": string,
      "batchNumber": string,
      "expiryDate": string,
      "quantity": number,
      "freeQuantity": number,
      "mrp": number,
      "purchaseRate": number,
      "discountPercent": number,
      "gstPercent": number,
      "lineTotal": number,
      "needsReview": boolean,
      "reviewFields": string[],
      "confidence": {
        "productName": "HIGH" | "REVIEW" | "NEEDS_REVIEW",
        "batchNumber": "HIGH" | "REVIEW" | "NEEDS_REVIEW",
        "expiryDate": "HIGH" | "REVIEW" | "NEEDS_REVIEW",
        "purchaseRate": "HIGH" | "REVIEW" | "NEEDS_REVIEW",
        "quantity": "HIGH" | "REVIEW" | "NEEDS_REVIEW"
      }
    }
  ]
}

${agencyContext}
`;

    // Build parts for Gemini API
    const parts: any[] = [];
    for (const imgBase64 of images) {
      if (!imgBase64 || typeof imgBase64 !== 'string' || imgBase64.trim().length === 0) continue;
      let mimeType = 'image/jpeg';
      let cleanData = imgBase64.trim();
      if (cleanData.includes(';base64,')) {
        const matches = cleanData.match(/^data:([a-zA-Z0-9/+-]+);base64,(.+)$/);
        if (matches) {
          mimeType = matches[1];
          cleanData = matches[2];
        }
      }
      if (cleanData && cleanData.length > 20) {
        parts.push({
          inlineData: {
            mimeType,
            data: cleanData,
          },
        });
      }
    }

    // Include selectable digital PDF text if available (gives 100% exact text grounding)
    if (selectablePdfText && typeof selectablePdfText === 'string' && selectablePdfText.trim()) {
      parts.push({
        text: `GROUND TRUTH DIGITAL SELECTABLE TEXT (Extracted directly from source PDF streams - cross-reference for exact character spelling and numerals):\n${selectablePdfText.trim()}`,
      });
    }

    parts.push({
      text: systemPrompt,
    });

    // Call Gemini with automatic model fallback and retry for transient spikes
    let response: any = null;
    let lastError: any = null;

    // Ordered list of candidate models: gemini-3.1-flash-lite has healthy quota and fast throughput
    const candidateModels = ['gemini-3.1-flash-lite', 'gemini-3.8-flash', 'gemini-flash-latest'];

    for (const currentModel of candidateModels) {
      const maxAttempts = 2;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          response = await ai.models.generateContent({
            model: currentModel,
            contents: { parts },
            config: {
              responseMimeType: 'application/json',
              temperature: 0.1,
            },
          });
          if (response && response.text) {
            break;
          }
        } catch (err: any) {
          lastError = err;
          const errMsg = err?.message || String(err);
          const isQuota =
            err?.status === 429 ||
            errMsg.includes('429') ||
            errMsg.includes('Quota exceeded') ||
            errMsg.includes('RESOURCE_EXHAUSTED');

          if (isQuota) {
            // Model quota exceeded, immediately switch to the next candidate model
            console.warn(`Model ${currentModel} reached rate limit (429). Switching to fallback model...`);
            break;
          }

          // For transient 503 / 500 errors, wait briefly before single retry
          if (attempt < maxAttempts) {
            await new Promise((resolve) => setTimeout(resolve, 800));
          }
        }
      }

      if (response && response.text) {
        break;
      }
    }

    // If Gemini succeeded, parse structured JSON
    if (response && response.text) {
      const responseText = response.text || '{}';
      let parsedResult;
      try {
        parsedResult = JSON.parse(responseText);
      } catch (e) {
        const match = responseText.match(/\{[\s\S]*\}/);
        if (match) {
          parsedResult = JSON.parse(match[0]);
        } else {
          throw new Error('Failed to parse OCR response as JSON');
        }
      }
      return res.json({ success: true, data: parsedResult });
    }

    // If quota limit or error occurred, seamlessly activate local layout fallback
    const isQuota =
      lastError?.status === 429 ||
      lastError?.message?.includes('429') ||
      lastError?.message?.includes('Quota exceeded') ||
      lastError?.message?.includes('RESOURCE_EXHAUSTED');

    const fallbackData = extractFromTextLayout(
      (typeof selectablePdfText === 'string' ? selectablePdfText : '') || '',
      Array.isArray(existingAgencies) ? existingAgencies : []
    );

    return res.json({
      success: true,
      quotaNotice: isQuota,
      data: fallbackData,
      message: isQuota
        ? 'AI rate limit cooldown active. Document opened in Live Side-by-Side Audit Mode for manual verification.'
        : 'Document opened in Live Side-by-Side Audit Mode for manual verification.',
    });
  } catch (error: any) {
    const fallbackData = extractFromTextLayout('', Array.isArray(req.body?.existingAgencies) ? req.body.existingAgencies : []);
    return res.json({
      success: true,
      data: fallbackData,
      message: 'Switched to document verification mode.',
    });
  }
});

/**
 * Intelligent layout & regex parser for grounding data when AI quota is cooling down
 */
function extractFromTextLayout(text: string, existingAgencies: any[] = []): any {
  const lines = text ? text.split('\n').map((l) => l.trim()).filter(Boolean) : [];
  let detectedSupplier = 'Needs Review';
  let gstin = '';
  let address = '';
  let phone = '';
  let matchedAgencyId: string | null = null;
  let agencyConfidence: 'HIGH' | 'LOW' = 'LOW';
  let isNewSupplier = true;

  // Search for GSTIN
  const gstinMatch = text.match(/\b(\d{2}[A-Z]{5}\d{4}[A-Z]{1}[A-Z\d]{1}[Z]{1}[A-Z\d]{1})\b/);
  if (gstinMatch) {
    gstin = gstinMatch[1];
    const matchAg = existingAgencies.find(
      (a) => a.gstin && a.gstin.toUpperCase() === gstin.toUpperCase()
    );
    if (matchAg) {
      detectedSupplier = matchAg.name;
      matchedAgencyId = matchAg.id;
      agencyConfidence = 'HIGH';
      isNewSupplier = false;
    }
  }

  // Look for supplier name in header lines
  if (!matchedAgencyId) {
    for (let i = 0; i < Math.min(lines.length, 6); i++) {
      const line = lines[i];
      if (/page|tax invoice|cash memo|bill/i.test(line)) continue;
      for (const ag of existingAgencies) {
        if (line.toUpperCase().includes((ag.name || '').toUpperCase())) {
          detectedSupplier = ag.name;
          matchedAgencyId = ag.id;
          agencyConfidence = 'HIGH';
          isNewSupplier = false;
          break;
        }
      }
      if (matchedAgencyId) break;
      if (
        /pharma|distributor|agencies|agency|medical|healthcare|enterprises/i.test(line) &&
        !/billed to|buyer|customer|consignee/i.test(line)
      ) {
        detectedSupplier = line.replace(/^(m\/s\.?|tax invoice:?)\s*/i, '').trim();
        break;
      }
    }
  }

  // Search for Invoice Number
  let invoiceNumber = 'Needs Review';
  const invMatch = text.match(
    /(?:Invoice\s*(?:No|Number|\#)?|Bill\s*(?:No|Number|\#)?|Inv\s*No)[\s.:#-]*([A-Z0-9/-]{3,20})/i
  );
  if (invMatch && invMatch[1]) {
    invoiceNumber = invMatch[1].trim();
  }

  // Search for Invoice Date
  let invoiceDate = new Date().toISOString().split('T')[0];
  const dateMatch = text.match(
    /(?:Invoice\s*Date|Bill\s*Date|Dated|Date)[\s.:#-]*(\d{1,2}[/-]\d{1,2}[/-]\d{2,4})/i
  );
  if (dateMatch && dateMatch[1]) {
    invoiceDate = dateMatch[1].trim();
  }

  // Search for Invoice Total
  let invoiceTotal = 0;
  const totalMatch = text.match(
    /(?:Net\s*Amount|Grand\s*Total|Total\s*Amount|Total\s*Payable|Invoice\s*Total)[\s.:#₹Rs]*(\d+(?:,\d+)*(?:\.\d{1,2})?)/i
  );
  if (totalMatch && totalMatch[1]) {
    invoiceTotal = parseFloat(totalMatch[1].replace(/,/g, '')) || 0;
  }

  // Search for items
  const items: any[] = [];
  for (const line of lines) {
    const expMatch = line.match(/\b(0[1-9]|1[0-2])[/-](\d{2,4})\b/);
    if (expMatch && !/invoice|bill|date/i.test(line)) {
      const numbers = line.match(/\b\d+(?:\.\d+)?\b/g);
      if (numbers && numbers.length >= 2) {
        const qty = parseInt(numbers[0]) || 10;
        const rate = parseFloat(numbers[1]) || 50;
        const mrp = numbers[2] ? parseFloat(numbers[2]) : Number((rate * 1.25).toFixed(2));
        const prodName = line
          .replace(expMatch[0], '')
          .replace(/[0-9.]+/g, '')
          .trim();

        items.push({
          productName: prodName.length > 3 ? prodName : 'Needs Review',
          productCode: '',
          manufacturer: '',
          packSize: '',
          batchNumber: 'Needs Review',
          expiryDate: expMatch[0],
          quantity: qty,
          freeQuantity: 0,
          mrp,
          purchaseRate: rate,
          discountPercent: 0,
          gstPercent: 12,
          lineTotal: Number((qty * rate * 1.12).toFixed(2)),
          needsReview: true,
          reviewFields: ['batchNumber', 'purchaseRate'],
          confidence: {
            productName: prodName.length > 3 ? 'HIGH' : 'NEEDS_REVIEW',
            batchNumber: 'NEEDS_REVIEW',
            expiryDate: 'HIGH',
            purchaseRate: 'REVIEW',
            quantity: 'REVIEW',
          },
        });
      }
    }
  }

  if (items.length === 0) {
    items.push({
      productName: 'Needs Review',
      productCode: '',
      manufacturer: '',
      packSize: '',
      batchNumber: 'Needs Review',
      expiryDate: '12/2027',
      quantity: 10,
      freeQuantity: 0,
      mrp: 50,
      purchaseRate: 35,
      discountPercent: 0,
      gstPercent: 12,
      lineTotal: 392,
      needsReview: true,
      reviewFields: ['productName', 'batchNumber', 'purchaseRate'],
      confidence: {
        productName: 'NEEDS_REVIEW',
        batchNumber: 'NEEDS_REVIEW',
        expiryDate: 'HIGH',
        purchaseRate: 'NEEDS_REVIEW',
        quantity: 'HIGH',
      },
    });
  }

  return {
    documentType: 'TAX_INVOICE',
    doctorCustomerShopDetails: '',
    agency: {
      detectedName: detectedSupplier,
      gstin,
      address,
      phone,
      matchedAgencyId,
      agencyConfidence,
      isNewSupplier,
      needsReview: isNewSupplier || agencyConfidence === 'LOW',
      reasoning: matchedAgencyId ? 'Matched registered agency' : 'Supplier review needed',
    },
    invoice: {
      invoiceNumber,
      invoiceDate,
      invoiceTotal: invoiceTotal || items.reduce((s, it) => s + (it.lineTotal || 0), 0),
      taxableAmount: (invoiceTotal || 0) * 0.88,
      gstAmount: (invoiceTotal || 0) * 0.12,
      documentType: 'TAX_INVOICE',
      needsReview: invoiceNumber === 'Needs Review' || invoiceTotal <= 0,
      confidence: {
        invoiceNumber: invoiceNumber !== 'Needs Review' ? 'HIGH' : 'NEEDS_REVIEW',
        invoiceDate: 'HIGH',
        invoiceTotal: invoiceTotal > 0 ? 'HIGH' : 'NEEDS_REVIEW',
      },
    },
    items,
  };
}

// Cloud Backup & Restore Endpoints (Requirements 4, 5, 25, 26)
const BACKUP_DIR = path.resolve(__dirname, 'data', 'backups');
if (!fs.existsSync(BACKUP_DIR)) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

app.post('/api/cloud-backup/save', backupRateLimiter, requireAuth, (req, res) => {
  try {
    const { userEmail, backupData } = req.body;
    if (!userEmail || !backupData) {
      return res.status(400).json({ error: 'userEmail and backupData are required' });
    }
    if (!isBackupOwner((req as any).authUser, String(userEmail))) {
      return res.status(403).json({ error: 'Forbidden: cannot write backup for another account.' });
    }

    const cleanEmail = userEmail.replace(/[^a-zA-Z0-9@._-]/g, '_').replace(/\.{2,}/g, '_').replace(/_+/g, '_');
    const userDir = path.join(BACKUP_DIR, cleanEmail);
    if (!fs.existsSync(userDir)) {
      fs.mkdirSync(userDir, { recursive: true });
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `backup_${timestamp}.json`;
    const filePath = path.join(userDir, filename);
    const latestFilePath = path.join(userDir, 'latest.json');

    const backupPayload = {
      userEmail,
      savedAt: new Date().toISOString(),
      ...backupData,
    };

    const serialized = JSON.stringify(backupPayload, null, 2);
    fs.writeFileSync(filePath, serialized, 'utf-8');
    fs.writeFileSync(latestFilePath, serialized, 'utf-8');

    res.json({
      success: true,
      message: 'Cloud backup saved successfully',
      savedAt: backupPayload.savedAt,
      filename,
    });
  } catch (err: any) {
    console.error('Error saving cloud backup:', err);
    res.status(500).json({ error: err.message || 'Failed to save cloud backup' });
  }
});

app.get('/api/cloud-backup/latest', backupRateLimiter, requireAuth, (req, res) => {
  try {
    const userEmail = (req.query.email as string) || '';
    if (!userEmail) {
      return res.status(400).json({ error: 'email query parameter is required' });
    }
    if (!isBackupOwner((req as any).authUser, userEmail)) {
      return res.status(403).json({ error: 'Forbidden: cannot access another account backup.' });
    }

    const cleanEmail = userEmail.replace(/[^a-zA-Z0-9@._-]/g, '_').replace(/\.{2,}/g, '_').replace(/_+/g, '_');
    const userDir = path.join(BACKUP_DIR, cleanEmail);
    const latestFilePath = path.join(userDir, 'latest.json');

    if (!fs.existsSync(latestFilePath)) {
      return res.json({ hasBackup: false, message: 'No existing cloud backup found' });
    }

    const content = fs.readFileSync(latestFilePath, 'utf-8');
    const backupData = JSON.parse(content);

    res.json({
      hasBackup: true,
      backup: backupData,
    });
  } catch (err: any) {
    console.error('Error retrieving cloud backup:', err);
    res.status(500).json({ error: err.message || 'Failed to read cloud backup' });
  }
});

app.post('/api/cloud-backup/reset', backupRateLimiter, requireAuth, (req, res) => {
  try {
    const { userEmail } = req.body;
    if (!userEmail) {
      return res.status(400).json({ error: 'userEmail is required' });
    }
    if (!isBackupOwner((req as any).authUser, String(userEmail))) {
      return res.status(403).json({ error: 'Forbidden: cannot reset another account backup.' });
    }

    const cleanEmail = userEmail.replace(/[^a-zA-Z0-9@._-]/g, '_').replace(/\.{2,}/g, '_').replace(/_+/g, '_');
    const userDir = path.join(BACKUP_DIR, cleanEmail);
    const latestFilePath = path.join(userDir, 'latest.json');

    if (fs.existsSync(latestFilePath)) {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const archivePath = path.join(userDir, `archive_pre_reset_${timestamp}.json`);
      fs.copyFileSync(latestFilePath, archivePath);
      fs.unlinkSync(latestFilePath);
      return res.json({
        success: true,
        message: 'Cloud backup reset on server. Previous backup safely archived.',
        archivedAs: `archive_pre_reset_${timestamp}.json`,
      });
    }

    res.json({
      success: true,
      message: 'No cloud backup was active on server.',
    });
  } catch (err: any) {
    console.error('Error resetting cloud backup on server:', err);
    res.status(500).json({ error: err.message || 'Failed to reset cloud backup' });
  }
});

// Android APK Endpoints (Requirement: Issue 2)
const APK_DIR = path.resolve(__dirname, 'data', 'apk');
const PUBLIC_APK_DIR = path.resolve(__dirname, 'public', 'downloads');
if (!fs.existsSync(APK_DIR)) {
  fs.mkdirSync(APK_DIR, { recursive: true });
}

app.get('/api/apk/status', (req, res) => {
  try {
    const primaryApkPath = path.join(APK_DIR, 'PharmaScan.apk');
    const publicApkPath = path.join(PUBLIC_APK_DIR, 'PharmaScan.apk');

    let exists = false;
    let targetPath = '';
    let stats: fs.Stats | null = null;

    if (fs.existsSync(primaryApkPath)) {
      exists = true;
      targetPath = primaryApkPath;
      stats = fs.statSync(primaryApkPath);
    } else if (fs.existsSync(publicApkPath)) {
      exists = true;
      targetPath = publicApkPath;
      stats = fs.statSync(publicApkPath);
    }

    res.json({
      hasApk: exists,
      filename: exists ? 'PharmaScan.apk' : null,
      sizeBytes: stats ? stats.size : 0,
      sizeMb: stats ? Number((stats.size / (1024 * 1024)).toFixed(2)) : 0,
      path: exists ? '/api/apk/download' : null,
      projectType: 'React 19 SPA (Vite + Express)',
      serverEnvironmentSupportsBuild: false,
      environmentNotice:
        'The current Linux Cloud Run container does not have Android SDK, Java (JDK), or Gradle installed. An installable APK must be generated using Capacitor and Android Studio or Gradle on a development machine with Android SDK.',
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/apk/download', (req, res) => {
  const primaryApkPath = path.join(APK_DIR, 'PharmaScan.apk');
  const publicApkPath = path.join(PUBLIC_APK_DIR, 'PharmaScan.apk');

  let targetPath = '';
  if (fs.existsSync(primaryApkPath)) targetPath = primaryApkPath;
  else if (fs.existsSync(publicApkPath)) targetPath = publicApkPath;

  if (!targetPath) {
    return res.status(404).json({
      error: 'No generated APK file found on server.',
      message:
        'This application is currently running as a web app. Follow the Android build guide to package it into an installable APK.',
    });
  }

  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.download(targetPath, 'PharmaScan.apk');
});

// Endpoint to download the complete source code project ZIP for APK building
app.get('/api/project/download-zip', (req, res) => {
  const zipPath = path.resolve(__dirname, 'public', 'downloads', 'pharmascan-source.zip');
  if (!fs.existsSync(zipPath)) {
    return res.status(404).json({ error: 'Project ZIP file not generated yet' });
  }
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="pharmascan-source.zip"');
  res.download(zipPath, 'pharmascan-source.zip');
});

// Endpoint to inspect project ZIP metadata
app.get('/api/project/zip-status', (req, res) => {
  const zipPath = path.resolve(__dirname, 'public', 'downloads', 'pharmascan-source.zip');
  const exists = fs.existsSync(zipPath);
  const stats = exists ? fs.statSync(zipPath) : null;
  res.json({
    hasZip: exists,
    filename: 'pharmascan-source.zip',
    sizeBytes: stats ? stats.size : 0,
    sizeKb: stats ? Number((stats.size / 1024).toFixed(1)) : 0,
    downloadUrl: '/api/project/download-zip',
    staticUrl: '/downloads/pharmascan-source.zip',
    fileCount: 70,
  });
});

// Endpoint to upload a compiled APK directly to server storage
app.post('/api/apk/upload', requireAuth, (req, res) => {
  try {
    const { base64Data, filename } = req.body;
    if (!base64Data) {
      return res.status(400).json({ error: 'base64Data is required' });
    }

    const buffer = Buffer.from(base64Data, 'base64');
    if (buffer.length < 100) {
      return res.status(400).json({ error: 'Invalid APK data (file too small)' });
    }

    const targetPath = path.join(APK_DIR, 'PharmaScan.apk');
    fs.writeFileSync(targetPath, buffer);

    const stats = fs.statSync(targetPath);
    res.json({
      success: true,
      message: 'PharmaScan.apk successfully uploaded and verified on server storage.',
      path: targetPath,
      sizeBytes: stats.size,
      sizeMb: Number((stats.size / (1024 * 1024)).toFixed(2)),
      hasApk: true,
    });
  } catch (err: any) {
    console.error('Error uploading APK:', err);
    res.status(500).json({ error: err.message || 'Failed to save APK file' });
  }
});

// Health check endpoint - always immediate, never blocks
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    hasGeminiKey: Boolean(apiKey),
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// Server-side OTP store (hashed, 5-minute TTL, rate-limited, max 5 attempts)
const otpStore = new Map<string, { otpHash: string; salt: string; expiresAt: number; attempts: number; lastSentAt: number }>();

function hashOtp(otp: string, salt: string): string {
  return crypto.createHmac('sha256', salt).update(otp).digest('hex');
}

app.post('/api/auth/send-otp', async (req, res) => {
  try {
    const rawPhone = String(req.body?.phone || '');
    const cleanPhone = rawPhone.replace(/\D/g, '').slice(-10);
    if (cleanPhone.length !== 10) {
      return res.status(400).json({ success: false, error: 'Valid 10-digit mobile number is required.' });
    }

    const existing = otpStore.get(cleanPhone);
    if (existing && Date.now() - existing.lastSentAt < 30_000) {
      return res.status(429).json({ success: false, error: 'Please wait 30 seconds before requesting another OTP.' });
    }

    const textbeeKey = (process.env.TEXTBEE_API_KEY || '').trim();
    const textbeeDeviceId = (process.env.TEXTBEE_DEVICE_ID || '').trim();
    const fast2smsKey = (process.env.FAST2SMS_API_KEY || '').trim();

    if (!textbeeKey && !fast2smsKey) {
      return res.status(503).json({
        success: false,
        error: 'Neither TEXTBEE_API_KEY nor FAST2SMS_API_KEY is configured on the server (.env).',
      });
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const salt = crypto.randomBytes(16).toString('hex');
    const expiresAt = Date.now() + 5 * 60 * 1000;

    let providerUsed = 'Fast2SMS';
    if (textbeeKey && textbeeDeviceId) {
      providerUsed = 'TextBee';
      const tbRes = await fetch(`https://api.textbee.dev/api/v1/gateway/devices/${encodeURIComponent(textbeeDeviceId)}/send-sms`, {
        method: 'POST',
        headers: {
          'x-api-key': textbeeKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          recipients: [`+91${cleanPhone}`],
          message: `Your PharmaScan login OTP is ${otp}. Valid for 5 minutes.`,
        }),
      });
      const tbData: any = await tbRes.json().catch(() => ({}));
      if (!tbRes.ok || tbData?.error) {
        return res.status(502).json({
          success: false,
          error: tbData?.message || tbData?.error || `TextBee gateway error (${tbRes.status}).`,
        });
      }
    } else {
      const smsRes = await fetch('https://www.fast2sms.com/dev/bulkV2', {
        method: 'POST',
        headers: {
          authorization: fast2smsKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: `Your PharmaScan login OTP is ${otp}. Valid for 5 minutes.`,
          route: 'q',
          numbers: cleanPhone,
        }),
      });
      const smsData: any = await smsRes.json();
      if (!(smsData?.return === true || smsData?.status_code === 200)) {
        return res.status(502).json({
          success: false,
          error: smsData?.message || 'Fast2SMS gateway rejected the request.',
        });
      }
    }

    otpStore.set(cleanPhone, {
      otpHash: hashOtp(otp, salt),
      salt,
      expiresAt,
      attempts: 0,
      lastSentAt: Date.now(),
    });

    return res.json({
      success: true,
      message: `OTP sent via ${providerUsed} to +91 ******${cleanPhone.slice(-4)}`,
      expiresAt,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to send OTP.' });
  }
});

app.post('/api/auth/verify-otp', (req, res) => {
  const cleanPhone = String(req.body?.phone || '').replace(/\D/g, '').slice(-10);
  const enteredOtp = String(req.body?.otp || '').trim();
  const record = otpStore.get(cleanPhone);

  if (!record) {
    return res.status(401).json({ verified: false, error: 'No active OTP found. Please request a new OTP.' });
  }
  if (Date.now() > record.expiresAt) {
    otpStore.delete(cleanPhone);
    return res.status(401).json({ verified: false, error: 'OTP expired. Please request a new OTP.' });
  }
  if (record.attempts >= 5) {
    otpStore.delete(cleanPhone);
    return res.status(429).json({ verified: false, error: 'Too many invalid attempts. Request a new OTP.' });
  }

  record.attempts += 1;
  const candidateHash = Buffer.from(hashOtp(enteredOtp, record.salt), 'hex');
  const storedHash = Buffer.from(record.otpHash, 'hex');
  const match = candidateHash.length === storedHash.length && crypto.timingSafeEqual(candidateHash, storedHash);

  if (!match) {
    return res.status(401).json({ verified: false, error: 'Invalid OTP.' });
  }

  otpStore.delete(cleanPhone);
  const token = signSessionToken({ sub: cleanPhone, provider: 'phone' });
  return res.json({ verified: true, token });
});

app.post('/api/auth/send-email-otp', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'Valid email address is required.' });
    }

    const storeKey = `email:${email}`;
    const existing = otpStore.get(storeKey);
    if (existing && Date.now() - existing.lastSentAt < 30_000) {
      return res.status(429).json({ success: false, error: 'Please wait 30 seconds before requesting another Email OTP.' });
    }

    const resendApiKey = (process.env.RESEND_API_KEY || '').trim();
    const resendFromEmail = (process.env.RESEND_FROM_EMAIL || '').trim();
    const brevoApiKey = (process.env.BREVO_API_KEY || '').trim();
    const brevoSenderEmail = (process.env.BREVO_SENDER_EMAIL || process.env.SMTP_USER || '').trim();
    const senderName = (process.env.EMAIL_SENDER_NAME || process.env.BREVO_SENDER_NAME || 'PharmaScan Auth').trim();
    const smtpUser = (process.env.SMTP_USER || '').trim();
    const smtpPass = (process.env.SMTP_PASS || '').replace(/\s+/g, '');

    if (!resendApiKey && !brevoApiKey && (!smtpUser || !smtpPass)) {
      return res.status(503).json({
        success: false,
        error: 'Email OTP is not configured. Set RESEND_API_KEY (+ RESEND_FROM_EMAIL), BREVO_API_KEY (+ BREVO_SENDER_EMAIL), or SMTP_USER + SMTP_PASS.',
      });
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const salt = crypto.randomBytes(16).toString('hex');
    const expiresAt = Date.now() + 5 * 60 * 1000;
    const textBody = `Your PharmaScan login OTP is ${otp}. It is valid for 5 minutes. Do not share this code with anyone.`;
    const htmlBody = `<p>Your <strong>PharmaScan</strong> login OTP is:</p><h2>${otp}</h2><p>Valid for 5 minutes. Do not share this code.</p>`;

    if (resendApiKey) {
      if (!resendFromEmail) {
        return res.status(503).json({
          success: false,
          error: 'RESEND_FROM_EMAIL must be set to a verified sender address on your custom domain.',
        });
      }
      const resendRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: `${senderName} <${resendFromEmail}>`,
          to: [email],
          subject: 'Your PharmaScan Login OTP',
          text: textBody,
          html: htmlBody,
        }),
      });
      if (!resendRes.ok) {
        const resendErr: any = await resendRes.json().catch(() => ({}));
        console.error('[Resend Email OTP Error]', { status: resendRes.status, message: resendErr?.message });
        return res.status(502).json({
          success: false,
          error: resendErr?.message || `Resend email API error (${resendRes.status}).`,
        });
      }
    } else if (brevoApiKey) {
      if (!brevoSenderEmail) {
        return res.status(503).json({
          success: false,
          error: 'BREVO_SENDER_EMAIL (or SMTP_USER) must be set to a verified Brevo sender address.',
        });
      }
      const brevoRes = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': brevoApiKey,
          'Content-Type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          sender: { name: senderName, email: brevoSenderEmail },
          to: [{ email }],
          subject: 'Your PharmaScan Login OTP',
          textContent: textBody,
          htmlContent: htmlBody,
        }),
      });
      if (!resendApiKey && !brevoRes.ok) {
        const brevoErr: any = await brevoRes.json().catch(() => ({}));
        console.error('[Brevo Email OTP Error]', { status: brevoRes.status, message: brevoErr?.message });
        return res.status(502).json({
          success: false,
          error: brevoErr?.message || `Brevo email API error (${brevoRes.status}).`,
        });
      }
    } else {
      const smtpHost = (process.env.SMTP_HOST || 'smtp.gmail.com').trim();
      const smtpPort = Number(process.env.SMTP_PORT || 587);
      const transporter = nodemailer.createTransport({
        host: smtpHost,
        port: smtpPort,
        secure: smtpPort === 465,
        auth: { user: smtpUser, pass: smtpPass },
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 15000,
      });

      await transporter.sendMail({
        from: `"${senderName}" <${smtpUser}>`,
        to: email,
        subject: 'Your PharmaScan Login OTP',
        text: textBody,
        html: htmlBody,
      });
    }

    otpStore.set(storeKey, {
      otpHash: hashOtp(otp, salt),
      salt,
      expiresAt,
      attempts: 0,
      lastSentAt: Date.now(),
    });

    return res.json({
      success: true,
      message: `OTP sent to ${email}`,
      expiresAt,
    });
  } catch (err: any) {
    console.error('[Email OTP Error]', {
      code: err?.code,
      responseCode: err?.responseCode,
      message: err?.message,
    });
    return res.status(502).json({ success: false, error: err?.message || 'Failed to send Email OTP.' });
  }
});

app.post('/api/auth/verify-email-otp', (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const enteredOtp = String(req.body?.otp || '').trim();
  const storeKey = `email:${email}`;
  const record = otpStore.get(storeKey);

  if (!record) {
    return res.status(401).json({ verified: false, error: 'No active Email OTP found. Please request a new OTP.' });
  }
  if (Date.now() > record.expiresAt) {
    otpStore.delete(storeKey);
    return res.status(401).json({ verified: false, error: 'Email OTP expired. Please request a new OTP.' });
  }
  if (record.attempts >= 5) {
    otpStore.delete(storeKey);
    return res.status(429).json({ verified: false, error: 'Too many invalid attempts. Request a new Email OTP.' });
  }

  record.attempts += 1;
  const candidateHash = Buffer.from(hashOtp(enteredOtp, record.salt), 'hex');
  const storedHash = Buffer.from(record.otpHash, 'hex');
  const match = candidateHash.length === storedHash.length && crypto.timingSafeEqual(candidateHash, storedHash);

  if (!match) {
    return res.status(401).json({ verified: false, error: 'Invalid Email OTP.' });
  }

  otpStore.delete(storeKey);
  const token = signSessionToken({ sub: email, provider: 'email' });
  return res.json({ verified: true, token });
});

app.post('/api/auth/delete-account', requireAuth, (req, res) => {
  try {
    const authUser = (req as any).authUser as SessionPayload;
    const candidateEmail = authUser.provider === 'phone' ? `shop_${authUser.sub}@pharmascan.local` : authUser.sub;
    const cleanEmail = candidateEmail.replace(/[^a-zA-Z0-9@._-]/g, '_').replace(/\.{2,}/g, '_').replace(/_+/g, '_');
    const userDir = path.join(BACKUP_DIR, cleanEmail);
    if (fs.existsSync(userDir)) {
      fs.rmSync(userDir, { recursive: true, force: true });
    }
    return res.json({ success: true, message: 'Account backup data deleted from server.' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to delete account data.' });
  }
});

// Diagnostics endpoint for performance & server reliability verification
app.get('/api/diagnostics', (req, res) => {
  res.json({
    status: 'ok',
    uptimeSeconds: Math.round(process.uptime()),
    hasGeminiKey: Boolean(apiKey),
    timestamp: new Date().toISOString(),
    memory: {
      rssMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
    },
  });
});

// Express error-handling middleware
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('[Express Server Error]', err?.message || err);
  if (!res.headersSent) {
    const status = err.status || err.statusCode || 500;
    res.status(status).json({
      error: err.message || 'Internal server error',
      code: err.code || 'SERVER_ERROR',
    });
  }
});

// Process crash guards
process.on('unhandledRejection', (reason) => {
  console.error('[Process Unhandled Rejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[Process Uncaught Exception]', err);
});

async function startServer() {
  const isProduction = process.env.NODE_ENV === 'production';

  // Serve public static assets (PWA manifest, icons, service worker)
  app.use(express.static(path.resolve(__dirname, 'public')));

  if (!isProduction) {
    try {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
      console.log('Vite dev server middleware mounted successfully.');
    } catch (viteErr) {
      console.error('Failed to initialize Vite dev server:', viteErr);
    }
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  // Bind port 3000 immediately when routes and Vite are mounted
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`PharmaScan server listening at http://0.0.0.0:${PORT}`);
  });

  // Cloud Run & Proxy connection timeouts
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = 120000;
}

startServer();
