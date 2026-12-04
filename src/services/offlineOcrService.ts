/**
 * Offline PaddleOCR Service
 *
 * Runs PP-OCRv5 mobile detection & recognition 100% client-side using
 * @paddleocr/paddleocr-js + onnxruntime-web with locally bundled WASM and .tar models
 * so bill scanning works without internet or a Gemini API key.
 */
import { PaddleOCR, type OcrResultItem, type PaddleOCRCreateOptions } from '@paddleocr/paddleocr-js';
import type { Agency, ExtractedBillData } from '../types/pharmacy';
import { matchAgency } from './agencyMatcherService';

let ocrInstancePromise: Promise<PaddleOCR> | null = null;

function getOfflinePaddleOcrOptions(): PaddleOCRCreateOptions {
  return {
    worker: false,
    ortOptions: {
      backend: 'wasm',
      wasmPaths: './vendor/ort/',
      numThreads: 1,
      simd: true,
    },
    textDetectionModelName: 'PP-OCRv5_mobile_det',
    textDetectionModelAsset: {
      url: './models/paddleocr/PP-OCRv5_mobile_det_onnx_infer.tar',
    },
    textRecognitionModelName: 'PP-OCRv5_mobile_rec',
    textRecognitionModelAsset: {
      url: './models/paddleocr/PP-OCRv5_mobile_rec_onnx_infer.tar',
    },
  };
}

/**
 * Lazily initializes and caches the local PaddleOCR pipeline.
 */
export async function getPaddleOcrInstance(): Promise<PaddleOCR> {
  if (!ocrInstancePromise) {
    ocrInstancePromise = PaddleOCR.create(getOfflinePaddleOcrOptions()).then((instance) => {
      return instance as PaddleOCR;
    }).catch((err) => {
      ocrInstancePromise = null;
      throw err;
    });
  }
  return ocrInstancePromise;
}

/**
 * Converts a base64 / data URL image into an HTMLImageElement for PaddleOCR inference.
 */
function loadImageElement(imageSrc: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load bill image for offline OCR'));
    img.src = imageSrc;
  });
}

/**
 * Groups PaddleOCR bounding-polygon items into reading-order horizontal lines.
 */
export function groupOcrItemsIntoLines(items: OcrResultItem[]): string[] {
  if (!items || items.length === 0) return [];

  const positioned = items
    .filter((item) => item.text && item.text.trim().length > 0 && item.poly && item.poly.length >= 4)
    .map((item) => {
      const ys = item.poly.map((p) => p[1]);
      const xs = item.poly.map((p) => p[0]);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      const minX = Math.min(...xs);
      return {
        text: item.text.trim(),
        centerY: (minY + maxY) / 2,
        height: Math.max(8, maxY - minY),
        minX,
      };
    })
    .sort((a, b) => a.centerY - b.centerY || a.minX - b.minX);

  const rows: Array<typeof positioned> = [];
  for (const box of positioned) {
    const lastRow = rows[rows.length - 1];
    if (lastRow) {
      const rowAvgY = lastRow.reduce((sum, b) => sum + b.centerY, 0) / lastRow.length;
      const rowAvgH = lastRow.reduce((sum, b) => sum + b.height, 0) / lastRow.length;
      if (Math.abs(box.centerY - rowAvgY) <= Math.max(10, rowAvgH * 0.6)) {
        lastRow.push(box);
        continue;
      }
    }
    rows.push([box]);
  }

  return rows.map((row) =>
    row
      .sort((a, b) => a.minX - b.minX)
      .map((b) => b.text)
      .join(' ')
  );
}

const GSTIN_REGEX = /\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/i;
const PHONE_REGEX = /(?:\+91[\s-]?)?[6-9]\d{9}\b/;
const EXPIRY_REGEX = /(?<![\d\/-])(0[1-9]|1[0-2])\s*[\/-]\s*(20\d{2}|\d{2})(?![\d\/-])/;
const INVOICE_NO_REGEX = /(?:inv(?:oice)?|bill|memo)\s*(?:no\.?|number|#|:)?\s*[:\-]?\s*([A-Z0-9\/-]{3,25})/i;
const DATE_REGEX = /\b(\d{1,2})[\/-](\d{1,2})[\/-](20\d{2}|\d{2})\b/;
const TOTAL_REGEX = /(?:grand\s*total|net\s*(?:payable|amount|total)|bill\s*total|total\s*amount|invoice\s*total)\s*[:\-]?\s*(?:rs\.?|inr|₹)?\s*([\d,]+(?:\.\d{1,2})?)/i;

function normalizeDateToIso(rawMatch: RegExpMatchArray | null): string {
  if (!rawMatch) return new Date().toISOString().split('T')[0];
  const day = rawMatch[1].padStart(2, '0');
  const month = rawMatch[2].padStart(2, '0');
  const year = rawMatch[3].length === 2 ? `20${rawMatch[3]}` : rawMatch[3];
  const m = Number(month);
  const d = Number(day);
  if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
    return `${year}-${month}-${day}`;
  }
  return new Date().toISOString().split('T')[0];
}

function parseTableItemLine(line: string): ExtractedBillData['items'][number] | null {
  const expiryMatch = line.match(EXPIRY_REGEX);
  if (!expiryMatch) return null;

  // Skip header/footer metadata lines that happen to contain dates
  if (/(?:invoice|bill)\s*(?:no|date)|print\s*date|\bdate\s*:|gstin|total\s*gst/i.test(line)) {
    return null;
  }

  const expiryDate = `${expiryMatch[1]}/${expiryMatch[2].length === 4 ? expiryMatch[2].slice(-2) : expiryMatch[2]}`;
  const beforeExpiry = line.slice(0, expiryMatch.index ?? line.length).trim();
  const afterExpiry = line.slice((expiryMatch.index ?? 0) + expiryMatch[0].length).trim();

  // Extract trailing batch token from the segment before expiry (stripping leading serial number)
  const beforeTokens = beforeExpiry.replace(/^\d{1,3}[\.\)]?\s+/, '').split(/\s+/).filter(Boolean);
  let batchNumber = 'Needs Review';
  let productTokens = beforeTokens;

  if (beforeTokens.length >= 2) {
    const candidateBatch = beforeTokens[beforeTokens.length - 1];
    if (/^[A-Z0-9-]{3,16}$/i.test(candidateBatch) && /\d/.test(candidateBatch)) {
      batchNumber = candidateBatch;
      productTokens = beforeTokens.slice(0, -1);
    }
  }

  const productName = productTokens.join(' ').trim() || 'Needs Review';

  // Extract numeric columns after expiry: typically Qty, Free, MRP, Rate/PTR, Disc%, GST%, Amount
  const numbers = (afterExpiry.match(/\d+(?:\.\d{1,2})?/g) || []).map((n) => parseFloat(n));
  const quantity = numbers.length >= 1 && numbers[0] > 0 && numbers[0] < 10000 ? Math.round(numbers[0]) : 1;
  const lineTotal = numbers.length >= 2 ? numbers[numbers.length - 1] : 0;
  const purchaseRate = numbers.length >= 3 ? numbers[numbers.length - 2] : (quantity > 0 && lineTotal > 0 ? Number((lineTotal / quantity).toFixed(2)) : 0);
  const mrp = numbers.length >= 4 ? numbers[numbers.length - 3] : purchaseRate;

  const needsNameReview = productName === 'Needs Review' || productName.length < 3;
  const needsBatchReview = batchNumber === 'Needs Review';

  return {
    productName,
    productCode: '',
    batchNumber,
    expiryDate,
    quantity,
    freeQuantity: 0,
    mrp,
    purchaseRate,
    discountPercent: 0,
    gstPercent: 12,
    lineTotal: lineTotal || Number((purchaseRate * quantity).toFixed(2)),
    needsReview: needsNameReview || needsBatchReview || purchaseRate <= 0,
    reviewFields: [
      ...(needsNameReview ? ['productName'] : []),
      ...(needsBatchReview ? ['batchNumber'] : []),
      ...(purchaseRate <= 0 ? ['purchaseRate'] : []),
    ],
    confidence: {
      productName: needsNameReview ? 'NEEDS_REVIEW' : 'REVIEW',
      batchNumber: needsBatchReview ? 'NEEDS_REVIEW' : 'REVIEW',
      expiryDate: 'HIGH',
      purchaseRate: purchaseRate > 0 ? 'REVIEW' : 'NEEDS_REVIEW',
      quantity: numbers.length >= 1 ? 'REVIEW' : 'NEEDS_REVIEW',
    },
  };
}

/**
 * Parses raw OCR lines into structured ExtractedBillData without fabricating missing fields.
 */
export function parseOcrLinesToBillData(
  lines: string[],
  registeredAgencies: Agency[]
): ExtractedBillData {
  const fullText = lines.join('\n');
  const gstinMatch = fullText.match(GSTIN_REGEX);
  const phoneMatch = fullText.match(PHONE_REGEX);
  const invoiceNoMatch = fullText.match(INVOICE_NO_REGEX);
  const dateMatch = fullText.match(DATE_REGEX);
  const totalMatch = fullText.match(TOTAL_REGEX);

  // Use top non-metadata lines as supplier name candidate
  const headerCandidate =
    lines.slice(0, 6).find((l) => l.length >= 4 && !/tax\s*invoice|bill|gstin|phone|date|page/i.test(l)) || '';

  const agencyMatch = matchAgency(
    headerCandidate,
    gstinMatch ? gstinMatch[0] : '',
    phoneMatch ? phoneMatch[0] : '',
    registeredAgencies
  );

  const parsedItems = lines
    .map(parseTableItemLine)
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const computedSum = parsedItems.reduce((sum, item) => sum + (item.lineTotal || 0), 0);
  const parsedTotal = totalMatch ? parseFloat(totalMatch[1].replace(/,/g, '')) : 0;
  const invoiceTotal = parsedTotal > 0 ? parsedTotal : Number(computedSum.toFixed(2));
  const invoiceNumber = invoiceNoMatch ? invoiceNoMatch[1].trim() : `OFFLINE-${Date.now().toString().slice(-5)}`;
  const invoiceDate = normalizeDateToIso(dateMatch);

  const isReceipt = /\b(?:money\s*receipt|payment\s*received|received\s*with\s*thanks)\b/i.test(fullText) && parsedItems.length === 0;

  return {
    documentType: isReceipt ? 'RECEIPT' : 'PURCHASE_BILL',
    classificationConfidence: parsedItems.length > 0 || isReceipt ? 'HIGH' : 'LOW',
    classificationReason: 'Extracted offline via local PaddleOCR PP-OCRv5.',
    agency: {
      detectedName: agencyMatch.matchedAgency?.name || headerCandidate || 'Unknown Supplier (Needs Review)',
      gstin: gstinMatch ? gstinMatch[0].toUpperCase() : '',
      phone: phoneMatch ? phoneMatch[0] : '',
      matchedAgencyId: agencyMatch.matchedAgency?.id || null,
      agencyConfidence: agencyMatch.confidence,
      isNewSupplier: !agencyMatch.matchedAgency,
      needsReview: !agencyMatch.matchedAgency,
    },
    invoice: {
      invoiceNumber,
      invoiceDate,
      invoiceTotal,
      taxableAmount: Number((invoiceTotal / 1.12).toFixed(2)),
      gstAmount: Number((invoiceTotal - invoiceTotal / 1.12).toFixed(2)),
      needsReview: !invoiceNoMatch || invoiceTotal <= 0 || parsedItems.length === 0,
      confidence: {
        invoiceNumber: invoiceNoMatch ? 'REVIEW' : 'NEEDS_REVIEW',
        invoiceDate: dateMatch ? 'REVIEW' : 'NEEDS_REVIEW',
        invoiceTotal: parsedTotal > 0 ? 'REVIEW' : 'NEEDS_REVIEW',
      },
    },
    items: parsedItems.length > 0
      ? parsedItems
      : [
          {
            productName: 'Needs Review',
            productCode: '',
            batchNumber: 'Needs Review',
            expiryDate: '',
            quantity: 1,
            freeQuantity: 0,
            mrp: 0,
            purchaseRate: 0,
            discountPercent: 0,
            gstPercent: 12,
            lineTotal: 0,
            needsReview: true,
            reviewFields: ['productName', 'batchNumber', 'expiryDate', 'purchaseRate', 'quantity'],
            confidence: {
              productName: 'NEEDS_REVIEW',
              batchNumber: 'NEEDS_REVIEW',
              expiryDate: 'NEEDS_REVIEW',
              purchaseRate: 'NEEDS_REVIEW',
              quantity: 'NEEDS_REVIEW',
            },
          },
        ],
  };
}

/**
 * Runs offline PaddleOCR across one or more bill images (or selectable PDF text).
 */
export async function scanBillOfflineWithPaddleOcr(
  images: string[],
  registeredAgencies: Agency[],
  selectablePdfText?: string
): Promise<ExtractedBillData> {
  if (selectablePdfText && selectablePdfText.trim().length > 40) {
    const pdfLines = selectablePdfText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return parseOcrLinesToBillData(pdfLines, registeredAgencies);
  }

  const ocr = await getPaddleOcrInstance();
  const allLines: string[] = [];

  for (const imgSrc of images) {
    const imgEl = await loadImageElement(imgSrc);
    const results = await ocr.predict(imgEl);
    for (const pageResult of results) {
      allLines.push(...groupOcrItemsIntoLines(pageResult.items));
    }
  }

  return parseOcrLinesToBillData(allLines, registeredAgencies);
}
