const express = require('express');
const router = express.Router();
const { authenticate } = require('../middleware/auth.middleware');
const { isAdmin } = require('../middleware/role.middleware');
const { pgrestGetRaw } = require('../utils/directQuery');
const { success, error } = require('../utils/response');

// GET /api/v1/cash-ledger?date=2026-11-09&company_id=...
// Cash held by salesmen / drivers on a date: opening (end of the day before) +
// cash collected − deposited = closing. Same figure as Cash Closing / Cash Report.
router.get('/', authenticate, isAdmin, async (req, res) => {
  try {
    // Pakistan date (server clock is UTC)
    const today = new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);
    const date = req.query.date || today;
    const { company_id } = req.query;
    const companyId = req.user.role === 'branch_admin'
      ? req.user.company_id
      : (company_id && company_id !== 'all' ? company_id : req.user.company_id);
    const cf = companyId ? `&company_id=eq.${companyId}` : '';

    // PostgREST stops at 1000 rows — page through so the opening balance is never cut short
    const getAll = async (path) => {
      const out = [];
      for (let o = 0; ; o += 1000) {
        const page = await pgrestGetRaw(`${path}&limit=1000&offset=${o}`).catch(() => null);
        if (!page) return out;
        out.push(...page);
        if (page.length < 1000) return out;
      }
    };
    // Cash the salesmen / drivers hold: approved CASH recoveries (cash-with-order money
    // goes straight to office cash, never to a salesman — same rule as Salesman
    // Recovery cash in hand, Cash Closing and Cash Report) minus approved deposits.
    const notCashOrder = 'or=(payment_method.is.null,payment_method.neq.cash_order)';
    const [prevRec, prevClose, dayRec, dayClose, drivers] = await Promise.all([
      getAll(`salesman_recoveries?select=amount&status=eq.approved&payment_type=eq.cash&${notCashOrder}${cf}&recovery_date=lt.${date}&order=id.asc`),
      getAll(`salesman_cash_closings?select=amount&status=eq.approved${cf}&closing_date=lt.${date}&order=id.asc`),
      getAll(`salesman_recoveries?select=amount,recovery_date,driver_id,users!customer_id(full_name,shop_name),salesmen(full_name)&status=eq.approved&payment_type=eq.cash&${notCashOrder}${cf}&recovery_date=eq.${date}&order=created_at.asc`),
      getAll(`salesman_cash_closings?select=amount,closing_date,deposit_to,notes,salesmen(full_name),drivers(full_name)&status=eq.approved${cf}&closing_date=eq.${date}&order=created_at.asc`),
      pgrestGetRaw(`drivers?select=id,full_name${cf}`).catch(() => []),
    ]);
    const driverName = Object.fromEntries((drivers || []).map((d) => [d.id, d.full_name]));

    const openingBalance =
      (prevRec || []).reduce((s, r) => s + Number(r.amount || 0), 0) -
      (prevClose || []).reduce((s, c) => s + Number(c.amount || 0), 0);

    // Merge and sort by entry order (recoveries first, then closings, both already ordered by created_at)
    const rawEntries = [
      ...(dayRec || []).map(r => ({
        type: 'recovery',
        date: r.recovery_date || date,
        description: `Cash Recovery — ${r.users?.shop_name || r.users?.full_name || 'Customer'}${(r.salesmen?.full_name || driverName[r.driver_id]) ? ` via ${r.salesmen?.full_name || driverName[r.driver_id]}` : ''}`,
        debit: Number(r.amount || 0),
        credit: 0,
      })),
      ...(dayClose || []).map(c => ({
        type: 'deposit',
        date: c.closing_date || date,
        description: `Cash Deposit — ${c.salesmen?.full_name || c.drivers?.full_name || 'Salesman'}${c.deposit_to === 'bank' ? ' (to bank)' : c.deposit_to === 'petty_cash' ? ' (to office cash)' : ''}${c.notes ? ` · ${c.notes}` : ''}`,
        debit: 0,
        credit: Number(c.amount || 0),
      })),
    ];

    let bal = openingBalance;
    const entries = rawEntries.map((e, i) => {
      bal += e.debit - e.credit;
      return { sno: i + 1, ...e, running_balance: bal };
    });

    const totalIn = entries.reduce((s, e) => s + e.debit, 0);
    const totalOut = entries.reduce((s, e) => s + e.credit, 0);
    const closingBalance = openingBalance + totalIn - totalOut;

    return success(res, {
      date,
      opening_balance: openingBalance,
      entries,
      total_in: totalIn,
      total_out: totalOut,
      closing_balance: closingBalance,
    });
  } catch (err) {
    console.error('Cash ledger error:', err);
    return error(res, err.message || 'Failed to fetch cash ledger', 500);
  }
});

module.exports = router;
