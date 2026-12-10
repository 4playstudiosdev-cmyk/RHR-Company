// ONE ENTRY = ONE DATE, EVERYWHERE.
//
// A recovery / vendor transfer / cheque / order shows up in several places:
//   Salesman Recovery (salesman_recoveries.recovery_date, cheque cleared_at)
//   customer ledger   (ledger_entries.created_at)
//   Daily Report      (recovery_date / expense_date / order_date)
//   bank ledger       (recovery_date, cleared_at, expense_date — incl. Direct
//                      Transfer IN/OUT mirrors and Cash in Hand)
//   vendor ledger     (supplier_ledger_entries.created_at)
//   expenses          (expense_date — vendor transfer / vendor payment)
// When an admin changes the date on ANY screen, every one of those moves to the
// new date. All date-edit endpoints go through this file.
const { pgrestGet, pgrestGetRaw, pgrestPatch } = require('../utils/directQuery');
const { recalcCustomerLedger, recalcSupplierLedger } = require('./orderLedger.service');
const links = require('./vendorPaymentLinks.service');

const day = (v) => String(v || '').slice(0, 10);
const ledgerTs = (d) => `${d}T00:00:00.000Z`;
// cheque cleared_at: midday PKT so it stays on the same calendar day in PKT
const clearedTs = (d) => `${d}T07:00:00.000Z`;

// Customer ledger line(s) of a recovery: linked by reference_id, or (older lines)
// same customer + amount + credit, at the approval/clearing moment or on the old day.
async function recoveryLedgerLines(rec, oldDate) {
  if (!rec.customer_id) return [];
  const linked = await pgrestGetRaw(`ledger_entries?select=id,created_at&customer_id=eq.${rec.customer_id}&reference_id=eq.${rec.id}`).catch(() => []);
  if (linked?.length) return linked;
  const cands = await pgrestGetRaw(
    `ledger_entries?select=id,created_at&customer_id=eq.${rec.customer_id}&entry_type=eq.credit&amount=eq.${Number(rec.amount)}&reference_type=eq.recovery&reference_id=is.null&order=created_at.asc`
  ).catch(() => []);
  const near = (t, ref) => ref && Math.abs(new Date(t) - new Date(ref)) <= 10 * 60 * 1000;
  const pick = (cands || []).find((c) => near(c.created_at, rec.cleared_at))
    || (cands || []).find((c) => near(c.created_at, rec.approved_at))
    || (cands || []).find((c) => day(c.created_at) === oldDate)
    || ((cands || []).length === 1 ? cands[0] : null);
  return pick ? [pick] : [];
}

/**
 * Move a salesman recovery (cash / bank / cheque / vendor transfer) to newDate everywhere.
 * opts.skipSupplierLine — the vendor-ledger line was already moved by the caller.
 * Returns what moved.
 */
async function moveRecoveryDate(recId, newDate, opts = {}) {
  const rows = await pgrestGet('salesman_recoveries', {
    select: 'id,company_id,customer_id,salesman_id,vendor_id,amount,payment_type,recovery_date,approved_at,cleared_at,cheque_status',
    id: `eq.${recId}`,
  });
  const rec = rows?.[0];
  if (!rec) throw Object.assign(new Error('Recovery not found'), { status: 404 });
  const oldDate = day(rec.recovery_date);
  const moved = { recovery: false, cheque_cleared: false, customer_ledger: 0, expense: false, vendor_ledger: false };

  // 1. the recovery itself (Salesman Recovery, Daily Report, bank transfers / DT)
  const patch = { recovery_date: newDate };
  // a cleared cheque sits in the bank and the ledger on its cleared date — move it too
  if (rec.payment_type === 'cheque' && rec.cleared_at) { patch.cleared_at = clearedTs(newDate); moved.cheque_cleared = true; }
  await pgrestPatch('salesman_recoveries', { id: `eq.${rec.id}` }, patch);
  moved.recovery = true;

  // 2. customer ledger line (linked so the next change finds it directly)
  const oldLedgerDay = rec.payment_type === 'cheque' && rec.cleared_at ? day(rec.cleared_at) : oldDate;
  const lines = await recoveryLedgerLines(rec, oldLedgerDay);
  for (const l of lines) {
    await pgrestPatch('ledger_entries', { id: `eq.${l.id}` }, { created_at: ledgerTs(newDate), reference_id: rec.id });
    moved.customer_ledger++;
  }
  if (lines.length) { try { await recalcCustomerLedger(rec.customer_id); } catch (_) {} }

  // 3. vendor transfer: its expense (bank / DT / Cash in Hand) and vendor-ledger line
  if (rec.payment_type === 'vendor_transfer') {
    try {
      const exp = await links.findVendorExpense({ companyId: rec.company_id, supplierId: rec.vendor_id, amount: rec.amount, date: oldDate, salesmanId: rec.salesman_id });
      if (exp) { await pgrestPatch('expenses', { id: `eq.${exp.id}` }, { expense_date: newDate }); moved.expense = true; }
    } catch (_) {}
    if (!opts.skipSupplierLine) {
      try {
        const line = await links.findSupplierCredit({ supplierId: rec.vendor_id, amount: rec.amount, date: oldDate, preferType: 'vendor_transfer' });
        if (line) {
          await pgrestPatch('supplier_ledger_entries', { id: `eq.${line.id}` }, { created_at: ledgerTs(newDate) });
          try { await recalcSupplierLedger(line.supplier_id); } catch (_) {}
          moved.vendor_ledger = true;
        }
      } catch (_) {}
    }
  }
  return { rec, oldDate, moved };
}

/** Move an order to newDate: order_date (Daily Report sales) + its customer ledger line(s). */
async function moveOrderDate(orderId, newDate, companyFilter = {}) {
  const prev = (await pgrestGet('orders', { select: 'id,order_date,order_number,customer_id,company_id', id: `eq.${orderId}`, ...companyFilter }))?.[0];
  if (!prev) return null;
  await pgrestPatch('orders', { id: `eq.${orderId}` }, { order_date: newDate });
  const lines = await pgrestGetRaw(`ledger_entries?select=id&reference_type=eq.order&reference_id=eq.${orderId}`).catch(() => []);
  for (const l of lines || []) await pgrestPatch('ledger_entries', { id: `eq.${l.id}` }, { created_at: ledgerTs(newDate) });
  if (lines?.length && prev.customer_id) { try { await recalcCustomerLedger(prev.customer_id); } catch (_) {} }
  // a cash order's receipt (recovery + ledger credit + office cash) moves too
  try { await require('./cashOrders.service').moveCashOrderDate(orderId, newDate); } catch (_) {}
  // the stock that went out with this order (stock history) moves to the new date too
  try { await pgrestPatch('product_stock_logs', { reference_type: 'eq.order', reference_id: `eq.${orderId}`, movement_type: 'eq.sale' }, { logged_date: newDate }); } catch (_) {}
  return { prev, ledger_lines: (lines || []).length };
}

/**
 * Customer ledger entry date changed: move the entry it belongs to everywhere.
 * recovery → the recovery (and its vendor transfer parts); order → the order; else just the line.
 */
async function moveCustomerLedgerEntry(customerId, entryId, newDate) {
  const e = (await pgrestGet('ledger_entries', { select: 'id,customer_id,amount,entry_type,reference_type,reference_id,created_at', id: `eq.${entryId}`, customer_id: `eq.${customerId}` }))?.[0];
  if (!e) throw Object.assign(new Error('Ledger entry not found'), { status: 404 });

  if (e.reference_type === 'order' && e.reference_id) {
    await moveOrderDate(e.reference_id, newDate);
    return { kind: 'order' };
  }
  if (e.reference_type === 'recovery') {
    let recId = e.reference_id;
    if (!recId) {
      // older unlinked line: the approved recovery of this customer with this amount
      // approved / cleared at that moment or dated that day
      const cands = await pgrestGet('salesman_recoveries', {
        select: 'id,approved_at,cleared_at,recovery_date',
        customer_id: `eq.${customerId}`, amount: `eq.${Number(e.amount)}`, status: 'eq.approved',
      }).catch(() => []);
      const near = (t) => t && Math.abs(new Date(t) - new Date(e.created_at)) <= 10 * 60 * 1000;
      const pick = (cands || []).find((r) => near(r.cleared_at) || near(r.approved_at))
        || (cands || []).find((r) => day(r.recovery_date) === day(e.created_at));
      recId = pick?.id || null;
    }
    if (recId) {
      await moveRecoveryDate(recId, newDate);
      // make sure THIS line moved (and is linked) even if matching picked another
      await pgrestPatch('ledger_entries', { id: `eq.${e.id}` }, { created_at: ledgerTs(newDate), reference_id: recId });
      try { await recalcCustomerLedger(customerId); } catch (_) {}
      return { kind: 'recovery', recovery_id: recId };
    }
  }
  // opening balance / adjustment / unmatched: just this line
  await pgrestPatch('ledger_entries', { id: `eq.${e.id}` }, { created_at: ledgerTs(newDate) });
  try { await recalcCustomerLedger(customerId); } catch (_) {}
  return { kind: 'line' };
}

/**
 * Vendor ledger entry date changed: the line, its expense (bank / DT / cash) and,
 * for a vendor transfer, the recovery + customer ledger.
 */
async function moveSupplierLedgerEntry(supplier, entry, newDate) {
  const oldDate = day(entry.created_at);
  await pgrestPatch('supplier_ledger_entries', { id: `eq.${entry.id}` }, { created_at: ledgerTs(newDate) });
  const out = { expense: false, recovery: null };
  if (entry.entry_type === 'credit' && ['payment', 'vendor_transfer'].includes(entry.reference_type)) {
    let rec = null;
    if (entry.reference_type === 'vendor_transfer') {
      rec = await links.findVendorTransfer({ supplierId: supplier.id, amount: entry.amount, date: oldDate }).catch(() => null);
    }
    if (rec) {
      const r = await moveRecoveryDate(rec.id, newDate, { skipSupplierLine: true });
      out.recovery = rec.id; out.expense = r.moved.expense;
    } else {
      const exp = await links.findVendorExpense({ companyId: supplier.company_id, supplierId: supplier.id, amount: entry.amount, date: oldDate }).catch(() => null);
      if (exp) { await pgrestPatch('expenses', { id: `eq.${exp.id}` }, { expense_date: newDate }); out.expense = true; }
    }
  }
  try { await recalcSupplierLedger(supplier.id); } catch (_) {}
  return out;
}

module.exports = { moveRecoveryDate, moveOrderDate, moveCustomerLedgerEntry, moveSupplierLedgerEntry };
