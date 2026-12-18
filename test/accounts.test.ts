import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeDailyAccountsSummary } from '../src/db/indexedDb';
import type { AccountTransaction, DailyCashSession, Payment } from '../src/types/pharmacy';

describe('Accounts & Inbuilt Cash Summary', () => {
  it('carries forward opening cash and syncs CASH agency payments', () => {
    const transactions: AccountTransaction[] = [
      {
        id: 't1',
        date: '2026-12-16',
        type: 'INFLOW',
        category: 'COUNTER_SALE',
        paymentMode: 'CASH',
        amount: 5000,
        title: 'Day 1 Counter Cash',
        createdAt: '2026-12-16T10:00:00.000Z',
        updatedAt: '2026-12-16T10:00:00.000Z',
      },
      {
        id: 't2',
        date: '2026-12-16',
        type: 'OUTFLOW',
        category: 'SHOP_EXPENSE',
        paymentMode: 'CASH',
        amount: 500,
        title: 'Tea & Cleaning',
        createdAt: '2026-12-16T12:00:00.000Z',
        updatedAt: '2026-12-16T12:00:00.000Z',
      },
      {
        id: 't3',
        date: '2026-12-17',
        type: 'INFLOW',
        category: 'COUNTER_SALE',
        paymentMode: 'CASH',
        amount: 3000,
        title: 'Day 2 Cash Sales',
        createdAt: '2026-12-17T10:00:00.000Z',
        updatedAt: '2026-12-17T10:00:00.000Z',
      },
      {
        id: 't4',
        date: '2026-12-17',
        type: 'INFLOW',
        category: 'COUNTER_SALE',
        paymentMode: 'UPI',
        amount: 2200,
        title: 'Day 2 UPI Sales',
        createdAt: '2026-12-17T11:00:00.000Z',
        updatedAt: '2026-12-17T11:00:00.000Z',
      },
    ];

    const payments: Payment[] = [
      {
        id: 'p1',
        agencyId: 'a1',
        agencyName: 'Venu Medical',
        paymentDate: '2026-12-17',
        amount: 1200,
        paymentMethod: 'CASH',
        createdAt: '2026-12-17T13:00:00.000Z',
        updatedAt: '2026-12-17T13:00:00.000Z',
      },
      {
        id: 'p2',
        agencyId: 'a2',
        agencyName: 'Vikas Pharma',
        paymentDate: '2026-12-17',
        amount: 4000,
        paymentMethod: 'UPI',
        createdAt: '2026-12-17T14:00:00.000Z',
        updatedAt: '2026-12-17T14:00:00.000Z',
      },
    ];

    const sessions: DailyCashSession[] = [
      {
        date: '2026-12-17',
        actualCountedCash: 6250,
        updatedAt: '2026-12-17T20:00:00.000Z',
      },
    ];

    const day2 = computeDailyAccountsSummary('2026-12-17', transactions, payments, sessions);

    // Day 1 closing = 0 + 5000 - 500 = 4500 -> carried to Day 2 opening
    assert.equal(day2.openingCash, 4500);
    assert.equal(day2.isOpeningOverride, false);
    assert.equal(day2.cashIn, 3000);
    assert.equal(day2.cashOutManual, 0);
    assert.equal(day2.cashOutAgency, 1200);
    assert.equal(day2.totalCashOut, 1200);
    // Expected closing = 4500 + 3000 - 1200 = 6300
    assert.equal(day2.expectedClosingCash, 6300);
    assert.equal(day2.digitalIn, 2200);
    assert.equal(day2.digitalOut, 4000);
    assert.equal(day2.actualCountedCash, 6250);
    assert.equal(day2.cashDifference, -50);
  });

  it('respects manual openingCashOverride', () => {
    const sessions: DailyCashSession[] = [
      {
        date: '2026-12-17',
        openingCashOverride: 2000,
        updatedAt: '2026-12-17T09:00:00.000Z',
      },
    ];
    const summary = computeDailyAccountsSummary('2026-12-17', [], [], sessions);
    assert.equal(summary.openingCash, 2000);
    assert.equal(summary.isOpeningOverride, true);
    assert.equal(summary.expectedClosingCash, 2000);
  });

  it('deducts manual MISC_EXPENSE cash and digital outflows accurately', () => {
    const transactions: AccountTransaction[] = [
      {
        id: 'm1',
        date: '2026-12-18',
        type: 'INFLOW',
        category: 'COUNTER_SALE',
        paymentMode: 'CASH',
        amount: 1500,
        title: 'Morning Counter Cash',
        createdAt: '2026-12-18T09:00:00.000Z',
        updatedAt: '2026-12-18T09:00:00.000Z',
      },
      {
        id: 'm2',
        date: '2026-12-18',
        type: 'OUTFLOW',
        category: 'MISC_EXPENSE',
        paymentMode: 'CASH',
        amount: 150,
        title: 'Tea & Snacks',
        createdAt: '2026-12-18T11:00:00.000Z',
        updatedAt: '2026-12-18T11:00:00.000Z',
      },
      {
        id: 'm3',
        date: '2026-12-18',
        type: 'OUTFLOW',
        category: 'MISC_EXPENSE',
        paymentMode: 'UPI',
        amount: 250,
        title: 'Courier / Transport',
        createdAt: '2026-12-18T12:00:00.000Z',
        updatedAt: '2026-12-18T12:00:00.000Z',
      },
    ];
    const summary = computeDailyAccountsSummary('2026-12-18', transactions, [], []);
    assert.equal(summary.cashIn, 1500);
    assert.equal(summary.cashOutManual, 150);
    assert.equal(summary.digitalOut, 250);
    assert.equal(summary.expectedClosingCash, 1350);
  });
});
