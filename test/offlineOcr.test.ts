import test from 'node:test';
import assert from 'node:assert/strict';
import { groupOcrItemsIntoLines, parseOcrLinesToBillData } from '../src/services/offlineOcrService.js';
import type { Agency } from '../src/types/pharmacy.js';

test('groupOcrItemsIntoLines sorts bounding boxes into horizontal reading rows', () => {
  const lines = groupOcrItemsIntoLines([
    { text: '120.00', score: 0.98, poly: [[300, 100], [360, 100], [360, 118], [300, 118]] },
    { text: 'AUGMENTIN 625', score: 0.99, poly: [[20, 102], [150, 102], [150, 120], [20, 120]] },
    { text: 'BT2409', score: 0.95, poly: [[170, 101], [230, 101], [230, 119], [170, 119]] },
    { text: 'GRAND TOTAL 120.00', score: 0.97, poly: [[20, 200], [200, 200], [200, 218], [20, 218]] },
  ]);

  assert.equal(lines.length, 2);
  assert.equal(lines[0], 'AUGMENTIN 625 BT2409 120.00');
  assert.equal(lines[1], 'GRAND TOTAL 120.00');
});

test('parseOcrLinesToBillData extracts GSTIN, invoice metadata, and medicine rows', () => {
  const agencies: Agency[] = [
    {
      id: 'ag-1',
      name: 'Sri Sai Pharma Distributors',
      gstin: '36ABCDE1234F1Z5',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
  ];

  const lines = [
    'Sri Sai Pharma Distributors',
    'GSTIN: 36ABCDE1234F1Z5',
    'Invoice No: INV-2026-884 Date: 15/11/2026',
    '1 AUGMENTIN 625 DUO TAB BT2409 05/28 10 245.00 185.00 1850.00',
    '2 PAN 40 TAB PN9012 11/2027 5 155.00 110.00 550.00',
    'Grand Total: Rs. 2400.00',
  ];

  const result = parseOcrLinesToBillData(lines, agencies);

  assert.equal(result.documentType, 'PURCHASE_BILL');
  assert.equal(result.agency.matchedAgencyId, 'ag-1');
  assert.equal(result.agency.gstin, '36ABCDE1234F1Z5');
  assert.equal(result.invoice.invoiceNumber, 'INV-2026-884');
  assert.equal(result.invoice.invoiceDate, '2026-11-15');
  assert.equal(result.invoice.invoiceTotal, 2400);
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].productName, 'AUGMENTIN 625 DUO TAB');
  assert.equal(result.items[0].batchNumber, 'BT2409');
  assert.equal(result.items[0].expiryDate, '05/28');
  assert.equal(result.items[0].quantity, 10);
  assert.equal(result.items[0].lineTotal, 1850);
  assert.equal(result.items[1].expiryDate, '11/27');
});
