import React, { useEffect, useMemo, useState } from 'react';
import {
  Wallet,
  ArrowDownLeft,
  ArrowUpRight,
  Plus,
  Calendar,
  ChevronLeft,
  ChevronRight,
  CheckCircle2,
  AlertTriangle,
  Edit2,
  Trash2,
  X,
  Search,
  Landmark,
  IndianRupee,
  RefreshCw,
} from 'lucide-react';
import {
  AccountCategory,
  AccountEntryType,
  AccountPaymentMode,
  AccountTransaction,
  DailyAccountsSummary,
  DailyCashSession,
  Payment,
} from '../../types/pharmacy';
import {
  deleteAccountTransaction,
  getAccountTransactions,
  getCashSessions,
  getDailyAccountsSummary,
  getPayments,
  saveAccountTransaction,
  saveCashSession,
} from '../../db/indexedDb';

const CATEGORY_LABELS: Record<AccountCategory, string> = {
  COUNTER_SALE: 'Counter Sale',
  OTHER_INCOME: 'Other Income',
  AGENCY_PAYMENT: 'Agency Payment',
  SHOP_EXPENSE: 'Shop Expense',
  MISC_EXPENSE: 'Miscellaneous Expense',
  BANK_DEPOSIT: 'Bank Deposit',
  CASH_ADJUSTMENT: 'Cash Adjustment',
};

const MISC_EXPENSE_PRESETS = [
  'Tea & Snacks',
  'Courier / Transport',
  'Stationery / Carry Bags',
  'Cleaning / Maintenance',
  'Staff Misc',
];

const MODE_LABELS: Record<AccountPaymentMode, string> = {
  CASH: 'Cash',
  UPI: 'UPI',
  CARD: 'Card',
  BANK_TRANSFER: 'Bank Transfer',
};

function getTodayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function shiftDateIso(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d + deltaDays);
  const yy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function formatInr(val: number): string {
  return `₹${Number(val || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}`;
}

export const AccountsView: React.FC = () => {
  const [selectedDate, setSelectedDate] = useState<string>(getTodayIso());
  const [transactions, setTransactions] = useState<AccountTransaction[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [sessions, setSessions] = useState<DailyCashSession[]>([]);
  const [summary, setSummary] = useState<DailyAccountsSummary | null>(null);
  const [loading, setLoading] = useState(true);

  // Filters
  const [modeFilter, setModeFilter] = useState<'ALL' | 'CASH' | 'DIGITAL'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');

  // Quick Entry Modal
  const [showEntryModal, setShowEntryModal] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [entryType, setEntryType] = useState<AccountEntryType>('INFLOW');
  const [category, setCategory] = useState<AccountCategory>('COUNTER_SALE');
  const [paymentMode, setPaymentMode] = useState<AccountPaymentMode>('CASH');
  const [amount, setAmount] = useState<string>('');
  const [title, setTitle] = useState<string>('');
  const [notes, setNotes] = useState<string>('');
  const [entryDate, setEntryDate] = useState<string>(getTodayIso());

  // Opening Cash Override Modal
  const [showOpeningModal, setShowOpeningModal] = useState(false);
  const [openingInput, setOpeningInput] = useState<string>('');

  // EOD Cash Tally
  const [countedCashInput, setCountedCashInput] = useState<string>('');
  const [tallyNotesInput, setTallyNotesInput] = useState<string>('');
  const [savingTally, setSavingTally] = useState(false);

  // Quick Manual & Miscellaneous Expense state
  const [miscTitle, setMiscTitle] = useState<string>('');
  const [miscAmount, setMiscAmount] = useState<string>('');
  const [miscMode, setMiscMode] = useState<AccountPaymentMode>('CASH');
  const [miscNotes, setMiscNotes] = useState<string>('');
  const [savingMisc, setSavingMisc] = useState(false);

  const loadData = async (dateToLoad = selectedDate) => {
    setLoading(true);
    try {
      const [txs, pays, sess, sum] = await Promise.all([
        getAccountTransactions(),
        getPayments(),
        getCashSessions(),
        getDailyAccountsSummary(dateToLoad),
      ]);
      setTransactions(txs);
      setPayments(pays);
      setSessions(sess);
      setSummary(sum);

      const currentSession = sess.find((s) => s.date === dateToLoad);
      setCountedCashInput(
        currentSession?.actualCountedCash !== undefined
          ? String(currentSession.actualCountedCash)
          : ''
      );
      setTallyNotesInput(currentSession?.tallyNotes || '');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData(selectedDate);
  }, [selectedDate]);

  const openNewEntryModal = (defaultType: AccountEntryType) => {
    setEditingId(null);
    setEntryType(defaultType);
    setCategory(defaultType === 'INFLOW' ? 'COUNTER_SALE' : 'SHOP_EXPENSE');
    setPaymentMode('CASH');
    setAmount('');
    setTitle('');
    setNotes('');
    setEntryDate(selectedDate);
    setShowEntryModal(true);
  };

  const openEditEntryModal = (tx: AccountTransaction) => {
    setEditingId(tx.id);
    setEntryType(tx.type);
    setCategory(tx.category);
    setPaymentMode(tx.paymentMode);
    setAmount(String(tx.amount));
    setTitle(tx.title);
    setNotes(tx.notes || '');
    setEntryDate(tx.date);
    setShowEntryModal(true);
  };

  const handleSaveEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    const numericAmount = Number(amount);
    if (!numericAmount || numericAmount <= 0) {
      alert('Please enter an amount greater than zero.');
      return;
    }

    const nowIso = new Date().toISOString();
    const resolvedTitle =
      title.trim() || CATEGORY_LABELS[category] || (entryType === 'INFLOW' ? 'Cash In' : 'Expense');

    const record: AccountTransaction = {
      id: editingId || `acc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      date: entryDate,
      type: entryType,
      category,
      paymentMode,
      amount: numericAmount,
      title: resolvedTitle,
      notes: notes.trim() || undefined,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    await saveAccountTransaction(record);
    setShowEntryModal(false);
    await loadData(selectedDate);
  };

  const handleDeleteEntry = async (id: string) => {
    if (!confirm('Delete this account entry? Inbuilt cash balance will be recalculated.')) return;
    await deleteAccountTransaction(id);
    await loadData(selectedDate);
  };

  const handleSaveOpeningOverride = async (e: React.FormEvent) => {
    e.preventDefault();
    const existing = sessions.find((s) => s.date === selectedDate);
    const trimmed = openingInput.trim();
    const updated: DailyCashSession = {
      date: selectedDate,
      openingCashOverride: trimmed === '' ? undefined : Number(trimmed),
      actualCountedCash: existing?.actualCountedCash,
      tallyNotes: existing?.tallyNotes,
      updatedAt: new Date().toISOString(),
    };
    await saveCashSession(updated);
    setShowOpeningModal(false);
    await loadData(selectedDate);
  };

  const handleSaveTally = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingTally(true);
    try {
      const existing = sessions.find((s) => s.date === selectedDate);
      const trimmed = countedCashInput.trim();
      const updated: DailyCashSession = {
        date: selectedDate,
        openingCashOverride: existing?.openingCashOverride,
        actualCountedCash: trimmed === '' ? undefined : Number(trimmed),
        tallyNotes: tallyNotesInput.trim() || undefined,
        updatedAt: new Date().toISOString(),
      };
      await saveCashSession(updated);
      await loadData(selectedDate);
    } finally {
      setSavingTally(false);
    }
  };

  const handleQuickMiscExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    const numericAmount = Number(miscAmount);
    if (!numericAmount || numericAmount <= 0) {
      alert('Please enter a valid expense amount greater than zero.');
      return;
    }

    setSavingMisc(true);
    try {
      const nowIso = new Date().toISOString();
      const record: AccountTransaction = {
        id: `misc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        date: selectedDate,
        type: 'OUTFLOW',
        category: 'MISC_EXPENSE',
        paymentMode: miscMode,
        amount: numericAmount,
        title: miscTitle.trim() || 'Miscellaneous Expense',
        notes: miscNotes.trim() || undefined,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await saveAccountTransaction(record);
      setMiscTitle('');
      setMiscAmount('');
      setMiscNotes('');
      await loadData(selectedDate);
    } finally {
      setSavingMisc(false);
    }
  };

  const miscExpenseRows = useMemo(
    () =>
      transactions.filter(
        (t) =>
          t.date === selectedDate &&
          t.type === 'OUTFLOW' &&
          (t.category === 'MISC_EXPENSE' || t.category === 'SHOP_EXPENSE')
      ),
    [transactions, selectedDate]
  );

  const miscExpenseTotal = useMemo(
    () => miscExpenseRows.reduce((sum, t) => sum + (Number(t.amount) || 0), 0),
    [miscExpenseRows]
  );

  // Combine manual account entries + agency payments for the selected date
  const ledgerRows = useMemo(() => {
    const manualRows = transactions
      .filter((t) => t.date === selectedDate)
      .map((t) => ({
        id: t.id,
        source: 'MANUAL' as const,
        type: t.type,
        title: t.title,
        categoryLabel: CATEGORY_LABELS[t.category],
        mode: t.paymentMode,
        isCash: t.paymentMode === 'CASH',
        amount: t.amount,
        notes: t.notes,
        raw: t,
      }));

    const agencyRows = payments
      .filter((p) => p.paymentDate === selectedDate)
      .map((p) => ({
        id: `sync-${p.id}`,
        source: 'AGENCY_SYNC' as const,
        type: 'OUTFLOW' as const,
        title: `Agency: ${p.agencyName}`,
        categoryLabel: 'Agency Payment (Auto-Synced)',
        mode: p.paymentMethod,
        isCash: p.paymentMethod === 'CASH',
        amount: p.amount,
        notes: p.referenceNumber ? `Ref: ${p.referenceNumber}` : p.notes,
        raw: null,
      }));

    const combined = [...manualRows, ...agencyRows];

    return combined.filter((row) => {
      if (modeFilter === 'CASH' && !row.isCash) return false;
      if (modeFilter === 'DIGITAL' && row.isCash) return false;
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        return (
          row.title.toLowerCase().includes(q) ||
          row.categoryLabel.toLowerCase().includes(q) ||
          (row.notes || '').toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [transactions, payments, selectedDate, modeFilter, searchQuery]);

  const expectedClosing = summary?.expectedClosingCash ?? 0;
  const liveDiff =
    summary?.cashDifference !== undefined
      ? summary.cashDifference
      : countedCashInput.trim() !== '' && !Number.isNaN(Number(countedCashInput))
      ? Number(countedCashInput) - expectedClosing
      : undefined;

  return (
    <div className="space-y-5 pb-10">
      {/* Header & Date Navigator */}
      <div className="spatial-card p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-400/30 flex items-center justify-center">
              <Wallet className="w-5 h-5 text-emerald-400" />
            </div>
            <div>
              <h1 className="text-xl sm:text-2xl font-black text-white tracking-tight">
                Accounts &amp; Inbuilt Cash
              </h1>
              <p className="text-xs text-slate-400">
                Daily payments, counter cash drawer, and auto-synced agency cash payouts
              </p>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center bg-slate-900/80 border border-slate-700/70 rounded-xl p-1">
            <button
              type="button"
              onClick={() => setSelectedDate(shiftDateIso(selectedDate, -1))}
              className="p-1.5 rounded-lg text-slate-300 hover:bg-slate-800 cursor-pointer"
              title="Previous Day"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <div className="flex items-center gap-1.5 px-2">
              <Calendar className="w-3.5 h-3.5 text-sky-400" />
              <input
                type="date"
                value={selectedDate}
                onChange={(e) => e.target.value && setSelectedDate(e.target.value)}
                className="bg-transparent text-xs font-bold text-white focus:outline-none cursor-pointer"
              />
            </div>
            <button
              type="button"
              onClick={() => setSelectedDate(shiftDateIso(selectedDate, 1))}
              className="p-1.5 rounded-lg text-slate-300 hover:bg-slate-800 cursor-pointer"
              title="Next Day"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>

          {selectedDate !== getTodayIso() && (
            <button
              type="button"
              onClick={() => setSelectedDate(getTodayIso())}
              className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-bold text-sky-300 border border-sky-500/30 cursor-pointer"
            >
              Today
            </button>
          )}

          <button
            type="button"
            onClick={() => openNewEntryModal('INFLOW')}
            className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 shadow-lg shadow-emerald-500/20 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Add Inflow</span>
          </button>

          <button
            type="button"
            onClick={() => openNewEntryModal('OUTFLOW')}
            className="px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold flex items-center gap-1.5 shadow-lg shadow-rose-500/20 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Add Expense / Out</span>
          </button>
        </div>
      </div>

      {/* Inbuilt Cash Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
        {/* Opening Cash */}
        <div className="spatial-card p-4 border border-slate-700/60">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-bold text-slate-400 uppercase tracking-wider">
              Opening Cash
            </span>
            <button
              type="button"
              onClick={() => {
                setOpeningInput(
                  summary?.isOpeningOverride ? String(summary.openingCash) : ''
                );
                setShowOpeningModal(true);
              }}
              className="text-[11px] font-bold text-sky-400 hover:text-sky-300 flex items-center gap-1 cursor-pointer"
            >
              <Edit2 className="w-3 h-3" />
              <span>{summary?.isOpeningOverride ? 'Edited' : 'Adjust'}</span>
            </button>
          </div>
          <div className="text-2xl font-black text-white">
            {loading ? '...' : formatInr(summary?.openingCash ?? 0)}
          </div>
          <p className="text-[11px] text-slate-400 mt-1">
            {summary?.isOpeningOverride
              ? 'Manual opening override for this date'
              : 'Auto-carried from previous closing'}
          </p>
        </div>

        {/* Cash In */}
        <div className="spatial-card p-4 border border-emerald-500/25 bg-emerald-950/15">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-bold text-emerald-300 uppercase tracking-wider">
              Today&apos;s Cash In
            </span>
            <ArrowDownLeft className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="text-2xl font-black text-emerald-300">
            {loading ? '...' : formatInr(summary?.cashIn ?? 0)}
          </div>
          <p className="text-[11px] text-slate-400 mt-1">
            Counter cash sales &amp; cash inflows
          </p>
        </div>

        {/* Cash Out */}
        <div className="spatial-card p-4 border border-rose-500/25 bg-rose-950/15">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-bold text-rose-300 uppercase tracking-wider">
              Today&apos;s Cash Out
            </span>
            <ArrowUpRight className="w-4 h-4 text-rose-400" />
          </div>
          <div className="text-2xl font-black text-rose-300">
            {loading ? '...' : formatInr(summary?.totalCashOut ?? 0)}
          </div>
          <p className="text-[11px] text-slate-400 mt-1">
            Manual: {formatInr(summary?.cashOutManual ?? 0)} • Agency Cash:{' '}
            {formatInr(summary?.cashOutAgency ?? 0)}
          </p>
        </div>

        {/* Live Inbuilt Cash */}
        <div className="spatial-card p-4 border border-sky-500/40 bg-gradient-to-br from-sky-950/40 to-indigo-950/30">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-bold text-sky-300 uppercase tracking-wider">
              Inbuilt Cash (Live)
            </span>
            <IndianRupee className="w-4 h-4 text-sky-400" />
          </div>
          <div className="text-2xl font-black text-white">
            {loading ? '...' : formatInr(expectedClosing)}
          </div>
          <p className="text-[11px] text-sky-200/80 mt-1">
            Expected cash in counter drawer
          </p>
        </div>
      </div>

      {/* Digital / UPI / Bank Summary Strip */}
      <div className="spatial-card px-4 py-3 flex flex-wrap items-center justify-between gap-3 border border-slate-700/60">
        <div className="flex items-center gap-2 text-xs text-slate-300 font-semibold">
          <Landmark className="w-4 h-4 text-indigo-400" />
          <span>Digital / UPI / Bank Flow ({selectedDate}):</span>
        </div>
        <div className="flex flex-wrap items-center gap-4 text-xs font-bold">
          <span className="text-emerald-300">
            Digital In: {formatInr(summary?.digitalIn ?? 0)}
          </span>
          <span className="text-rose-300">
            Digital Out: {formatInr(summary?.digitalOut ?? 0)}
          </span>
          <button
            type="button"
            onClick={() => loadData(selectedDate)}
            className="text-sky-400 hover:text-sky-300 flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Main Grid: Daily Ledger + EOD Cash Tally */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        {/* Left 2 Columns: Daily Ledger */}
        <div className="lg:col-span-2 spatial-card p-4 sm:p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <h2 className="text-base font-black text-white">
              Daily Ledger ({ledgerRows.length})
            </h2>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search entries..."
                  className="pl-8 pr-3 py-1.5 rounded-lg bg-slate-900/90 border border-slate-700 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-sky-500"
                />
              </div>

              <div className="flex items-center bg-slate-900/90 border border-slate-700 rounded-lg p-0.5 text-xs font-bold">
                {(['ALL', 'CASH', 'DIGITAL'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setModeFilter(m)}
                    className={`px-2.5 py-1 rounded-md cursor-pointer transition-colors ${
                      modeFilter === m
                        ? 'bg-sky-500/25 text-sky-300'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {ledgerRows.length === 0 ? (
            <div className="text-center py-10 border border-dashed border-slate-700/70 rounded-xl">
              <Wallet className="w-8 h-8 text-slate-500 mx-auto mb-2" />
              <p className="text-sm font-semibold text-slate-300">
                No entries for {selectedDate}
              </p>
              <p className="text-xs text-slate-500 mt-1">
                Use &quot;Add Inflow&quot; or &quot;Add Expense / Out&quot; to record daily accounts.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {ledgerRows.map((row) => (
                <div
                  key={row.id}
                  className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 hover:border-slate-700 flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`text-[10px] font-black px-2 py-0.5 rounded-md border ${
                          row.type === 'INFLOW'
                            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                            : 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                        }`}
                      >
                        {row.type === 'INFLOW' ? 'IN' : 'OUT'}
                      </span>
                      <span className="text-sm font-bold text-white truncate">
                        {row.title}
                      </span>
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                        {row.mode}
                      </span>
                      {row.source === 'AGENCY_SYNC' && (
                        <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30">
                          Agency Sync
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-400 mt-1 truncate">
                      {row.categoryLabel}
                      {row.notes ? ` • ${row.notes}` : ''}
                    </div>
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    <span
                      className={`text-sm font-black ${
                        row.type === 'INFLOW' ? 'text-emerald-300' : 'text-rose-300'
                      }`}
                    >
                      {row.type === 'INFLOW' ? '+' : '-'}
                      {formatInr(row.amount)}
                    </span>

                    {row.source === 'MANUAL' && row.raw && (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => openEditEntryModal(row.raw!)}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-sky-300 hover:bg-slate-800 cursor-pointer"
                          title="Edit entry"
                        >
                          <Edit2 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteEntry(row.id)}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-slate-800 cursor-pointer"
                          title="Delete entry"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Right Column: End-of-Day Cash Tally */}
        <div className="spatial-card p-4 sm:p-5 space-y-4 h-fit">
          <div>
            <h2 className="text-base font-black text-white">End-of-Day Cash Tally</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Compare counter physical cash against inbuilt expected cash
            </p>
          </div>

          <div className="p-3 rounded-xl bg-slate-900/80 border border-slate-800 space-y-1.5 text-xs">
            <div className="flex justify-between text-slate-400">
              <span>Expected Inbuilt Cash:</span>
              <span className="font-bold text-white">{formatInr(expectedClosing)}</span>
            </div>
            {liveDiff !== undefined && (
              <div className="flex justify-between items-center pt-1.5 border-t border-slate-800">
                <span className="text-slate-400">Difference:</span>
                {Math.abs(liveDiff) < 0.01 ? (
                  <span className="inline-flex items-center gap-1 font-bold text-emerald-300">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Matched (₹0)
                  </span>
                ) : (
                  <span
                    className={`inline-flex items-center gap-1 font-bold ${
                      liveDiff > 0 ? 'text-sky-300' : 'text-amber-300'
                    }`}
                  >
                    <AlertTriangle className="w-3.5 h-3.5" />
                    {liveDiff > 0
                      ? `Excess +${formatInr(liveDiff)}`
                      : `Shortage -${formatInr(Math.abs(liveDiff))}`}
                  </span>
                )}
              </div>
            )}
          </div>

          <form onSubmit={handleSaveTally} className="space-y-3">
            <div>
              <label className="block text-xs font-bold text-slate-300 mb-1">
                Actual Physical Cash Counted (₹)
              </label>
              <input
                type="number"
                step="0.01"
                value={countedCashInput}
                onChange={(e) => setCountedCashInput(e.target.value)}
                placeholder="Enter counted cash..."
                className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-sm text-white focus:outline-none focus:border-sky-500"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-300 mb-1">
                Tally Notes (Optional)
              </label>
              <textarea
                rows={2}
                value={tallyNotesInput}
                onChange={(e) => setTallyNotesInput(e.target.value)}
                placeholder="E.g., ₹500 notes x 10, loose coins..."
                className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white focus:outline-none focus:border-sky-500"
              />
            </div>

            <button
              type="submit"
              disabled={savingTally}
              className="w-full py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-black shadow-lg shadow-sky-500/20 cursor-pointer disabled:opacity-60"
            >
              {savingTally ? 'Saving...' : 'Save Cash Tally'}
            </button>
          </form>
        </div>
      </div>

      {/* Manual & Miscellaneous Expenses Section */}
      <div className="spatial-card p-4 sm:p-5 space-y-4 border border-amber-500/25">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-black text-white">
              Manual &amp; Miscellaneous Expenses
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Quickly record daily petty cash, tea/snacks, courier, stationery, and other shop expenses for {selectedDate}
            </p>
          </div>
          <div className="px-3 py-1.5 rounded-xl bg-amber-500/15 border border-amber-500/30 text-xs font-black text-amber-300 w-fit">
            Total Misc / Shop Out: {formatInr(miscExpenseTotal)}
          </div>
        </div>

        {/* Quick Preset Chips */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-bold text-slate-400 mr-1">Quick fill:</span>
          {MISC_EXPENSE_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              onClick={() => setMiscTitle(preset)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border cursor-pointer transition-colors ${
                miscTitle === preset
                  ? 'bg-amber-500/20 text-amber-200 border-amber-400/50'
                  : 'bg-slate-900/80 text-slate-300 border-slate-700 hover:border-slate-500'
              }`}
            >
              {preset}
            </button>
          ))}
        </div>

        {/* Inline Add Form */}
        <form
          onSubmit={handleQuickMiscExpense}
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-2.5 items-end"
        >
          <div className="lg:col-span-4">
            <label className="block text-[11px] font-bold text-slate-300 mb-1">
              Expense Item / Reason
            </label>
            <input
              type="text"
              value={miscTitle}
              onChange={(e) => setMiscTitle(e.target.value)}
              placeholder="E.g., Tea, Courier, Carry bags..."
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-amber-400"
            />
          </div>

          <div className="lg:col-span-2">
            <label className="block text-[11px] font-bold text-slate-300 mb-1">
              Amount (₹)
            </label>
            <input
              type="number"
              step="0.01"
              required
              value={miscAmount}
              onChange={(e) => setMiscAmount(e.target.value)}
              placeholder="0.00"
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs font-bold text-white focus:outline-none focus:border-amber-400"
            />
          </div>

          <div className="lg:col-span-2">
            <label className="block text-[11px] font-bold text-slate-300 mb-1">
              Paid From
            </label>
            <select
              value={miscMode}
              onChange={(e) => setMiscMode(e.target.value as AccountPaymentMode)}
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white focus:outline-none focus:border-amber-400"
            >
              {Object.entries(MODE_LABELS).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          </div>

          <div className="lg:col-span-2">
            <label className="block text-[11px] font-bold text-slate-300 mb-1">
              Notes (Optional)
            </label>
            <input
              type="text"
              value={miscNotes}
              onChange={(e) => setMiscNotes(e.target.value)}
              placeholder="Bill / person..."
              className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-amber-400"
            />
          </div>

          <div className="lg:col-span-2">
            <button
              type="submit"
              disabled={savingMisc}
              className="w-full py-2 px-3 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-xs font-black flex items-center justify-center gap-1.5 shadow-lg shadow-amber-500/20 cursor-pointer disabled:opacity-60"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{savingMisc ? 'Adding...' : 'Add Expense'}</span>
            </button>
          </div>
        </form>

        {/* Today's Manual & Misc Expenses List */}
        {miscExpenseRows.length > 0 && (
          <div className="space-y-2 pt-2 border-t border-slate-800/80">
            {miscExpenseRows.map((tx) => (
              <div
                key={tx.id}
                className="px-3 py-2.5 rounded-xl bg-slate-900/70 border border-slate-800 flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-bold text-white truncate">
                      {tx.title}
                    </span>
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                      {CATEGORY_LABELS[tx.category]}
                    </span>
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                      {tx.paymentMode}
                    </span>
                  </div>
                  {tx.notes && (
                    <div className="text-[11px] text-slate-400 mt-0.5 truncate">
                      {tx.notes}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-xs font-black text-rose-300">
                    -{formatInr(tx.amount)}
                  </span>
                  <button
                    type="button"
                    onClick={() => openEditEntryModal(tx)}
                    className="p-1.5 rounded-lg text-slate-400 hover:text-sky-300 hover:bg-slate-800 cursor-pointer"
                    title="Edit expense"
                  >
                    <Edit2 className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteEntry(tx.id)}
                    className="p-1.5 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-slate-800 cursor-pointer"
                    title="Delete expense"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Add / Edit Entry Modal */}
      {showEntryModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md spatial-card p-5 border border-slate-700 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-black text-white">
                {editingId ? 'Edit Account Entry' : 'New Daily Account Entry'}
              </h3>
              <button
                type="button"
                onClick={() => setShowEntryModal(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveEntry} className="space-y-3.5">
              {/* Type Toggle */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setEntryType('INFLOW');
                    if (
                      category === 'SHOP_EXPENSE' ||
                      category === 'MISC_EXPENSE' ||
                      category === 'BANK_DEPOSIT'
                    ) {
                      setCategory('COUNTER_SALE');
                    }
                  }}
                  className={`py-2 rounded-xl text-xs font-black border cursor-pointer ${
                    entryType === 'INFLOW'
                      ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/50'
                      : 'bg-slate-900 text-slate-400 border-slate-700'
                  }`}
                >
                  + Money In (Inflow)
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setEntryType('OUTFLOW');
                    if (category === 'COUNTER_SALE' || category === 'OTHER_INCOME') {
                      setCategory('SHOP_EXPENSE');
                    }
                  }}
                  className={`py-2 rounded-xl text-xs font-black border cursor-pointer ${
                    entryType === 'OUTFLOW'
                      ? 'bg-rose-500/20 text-rose-300 border-rose-500/50'
                      : 'bg-slate-900 text-slate-400 border-slate-700'
                  }`}
                >
                  - Money Out (Outflow)
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-300 mb-1">
                    Category
                  </label>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value as AccountCategory)}
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white focus:outline-none focus:border-sky-500"
                  >
                    {entryType === 'INFLOW' ? (
                      <>
                        <option value="COUNTER_SALE">Counter Sale</option>
                        <option value="OTHER_INCOME">Other Income</option>
                        <option value="CASH_ADJUSTMENT">Cash Adjustment</option>
                      </>
                    ) : (
                      <>
                        <option value="SHOP_EXPENSE">Shop Expense</option>
                        <option value="MISC_EXPENSE">Miscellaneous Expense</option>
                        <option value="BANK_DEPOSIT">Bank Deposit</option>
                        <option value="CASH_ADJUSTMENT">Cash Adjustment</option>
                      </>
                    )}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-300 mb-1">
                    Payment Mode
                  </label>
                  <select
                    value={paymentMode}
                    onChange={(e) => setPaymentMode(e.target.value as AccountPaymentMode)}
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white focus:outline-none focus:border-sky-500"
                  >
                    {Object.entries(MODE_LABELS).map(([k, label]) => (
                      <option key={k} value={k}>
                        {label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-300 mb-1">
                    Amount (₹)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    required
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    placeholder="0.00"
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-sm font-bold text-white focus:outline-none focus:border-sky-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-300 mb-1">
                    Date
                  </label>
                  <input
                    type="date"
                    required
                    value={entryDate}
                    onChange={(e) => setEntryDate(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white focus:outline-none focus:border-sky-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-300 mb-1">
                  Title / Description
                </label>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="E.g., Morning Counter Cash, Staff Tea, Rent"
                  className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white focus:outline-none focus:border-sky-500"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-300 mb-1">
                  Notes (Optional)
                </label>
                <input
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Reference or extra details..."
                  className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white focus:outline-none focus:border-sky-500"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowEntryModal(false)}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-bold text-slate-300 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-xs font-black text-white cursor-pointer"
                >
                  {editingId ? 'Update Entry' : 'Save Entry'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Opening Cash Override Modal */}
      {showOpeningModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-sm spatial-card p-5 border border-slate-700 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-black text-white">
                Adjust Opening Cash ({selectedDate})
              </h3>
              <button
                type="button"
                onClick={() => setShowOpeningModal(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSaveOpeningOverride} className="space-y-3">
              <p className="text-xs text-slate-400">
                Leave blank to auto-carry from the previous day&apos;s closing cash.
              </p>
              <input
                type="number"
                step="0.01"
                value={openingInput}
                onChange={(e) => setOpeningInput(e.target.value)}
                placeholder="Opening cash (₹)"
                className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-sm font-bold text-white focus:outline-none focus:border-sky-500"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowOpeningModal(false)}
                  className="px-3.5 py-2 rounded-xl bg-slate-800 text-xs font-bold text-slate-300 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-3.5 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-xs font-black text-white cursor-pointer"
                >
                  Save
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
