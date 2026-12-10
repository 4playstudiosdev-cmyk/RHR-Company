const express = require('express');
const router = express.Router();
const { authenticate } = require('../middleware/auth.middleware');
const { isAdmin } = require('../middleware/role.middleware');
const { pgrestGet, pgrestGetRaw } = require('../utils/directQuery');
const { success, error } = require('../utils/response');

// Today's date in Pakistan (UTC+5) — the server runs on UTC, so before 5 am PKT
// new Date() would still give yesterday.
const pkToday = () => new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 10);

// GET /api/v1/daily-report?date=2026-09-23&company_id=...
// Full daily operations report — expenses with running balance, salesman
// recoveries, delivered orders (sales), production, and a summary box.
// Powers the Daily Report page's on-screen tables and its PDF download.
router.get('/', authenticate, isAdmin, async (req, res) => {
  try {
    const date = req.query.date || pkToday();
    const { company_id } = req.query;
    const companyId = req.user.role === 'branch_admin'
      ? req.user.company_id
      : (company_id && company_id !== 'all' ? company_id : req.user.company_id);
    const cf = companyId ? `&company_id=eq.${companyId}` : '';
    const cfObj = companyId ? { company_id: `eq.${companyId}` } : {};

    const [expenses, recoveries, orders, productions, bankAccounts, prevCashRec, prevCashClose, bankExpenses, bankPayments, bankTransfers, allTimeBankTransfers, allTimeCheques, allTimeBankExp, allTimePettyCashClosings, allTimeCashExpenses, cashClosingsOnDate] = await Promise.all([

      // Expenses for the date — try with full joins, degrade gracefully
      pgrestGetRaw(
        `expenses?select=id,category,description,amount,expense_date,method,bank_account_id,bank_accounts!expenses_bank_account_id_fkey(account_name,bank_name),salesman_id,salesmen(full_name),supplier_id,suppliers(name),driver_id,drivers(full_name,car_number),expense_account_id,employee_id,manufacturing_worker_id,manufacturing_head_id,vehicle_id&expense_date=eq.${date}${cf}&order=created_at.asc`
      ).catch(() =>
        pgrestGet('expenses', { select: 'id,category,description,amount,expense_date,method,bank_account_id,salesman_id,supplier_id,driver_id,expense_account_id,employee_id,manufacturing_worker_id,manufacturing_head_id,vehicle_id', expense_date: `eq.${date}`, ...cfObj, order: 'created_at.asc' })
      ),

      // Approved recoveries for the date
      pgrestGet('salesman_recoveries', {
        select: 'id,salesman_id,customer_id,amount,payment_type,payment_method,recovery_date,notes,salesmen(full_name),users!customer_id(full_name,shop_name)',
        status: 'eq.approved',
        recovery_date: `eq.${date}`,
        ...cfObj,
        order: 'created_at.asc',
      }).catch(() =>
        pgrestGet('salesman_recoveries', {
          select: 'id,salesman_id,customer_id,amount,payment_type,recovery_date,notes',
          status: 'eq.approved',
          recovery_date: `eq.${date}`,
          ...cfObj,
          order: 'created_at.asc',
        }).catch(() => [])
      ),

      // Delivered orders with items — use order_date if set, else fall back
      // to updated_at so back-dated orders appear on their back-dated day.
      pgrestGetRaw(
        `orders?select=id,order_number,total_amount,invoice_with_tax,invoice_conveyance,updated_at,created_at,order_date,users!customer_id(full_name,shop_name),order_items(id,product_id,product_name,quantity,unit_price,subtotal,products(unit))` +
        `&status=eq.delivered&invoice_deleted_at=is.null${cf}` +
        `&or=(order_date.eq.${date},and(order_date.is.null,updated_at.gte.${date}T00:00:00,updated_at.lte.${date}T23:59:59))` +
        `&order=updated_at.asc`
      ).catch(() =>
        pgrestGet('orders', {
          select: 'id,order_number,total_amount,updated_at,created_at,users!customer_id(full_name,shop_name),order_items(id,product_id,product_name,quantity,unit_price,subtotal,products(unit))',
          status: 'eq.delivered',
          invoice_deleted_at: 'is.null',
          ...cfObj,
          updated_at: `gte.${date}T00:00:00`,
          order: 'updated_at.asc',
        }).then(rows => (rows || []).filter(o => (o.updated_at || '') <= `${date}T23:59:59`))
      ),

      // Productions for the date — join products via finished_item_id FK
      pgrestGetRaw(
        `productions?select=id,qty_produced,total_cost,date,products!finished_item_id(name,unit)&date=eq.${date}${cf}&order=created_at.asc`
      ).catch(() =>
        pgrestGet('productions', { select: 'id,qty_produced,total_cost,date', date: `eq.${date}`, ...cfObj, order: 'created_at.asc' })
      ),

      // Active bank accounts
      pgrestGet('bank_accounts', {
        select: 'id,account_name,account_number,bank_name,opening_balance,opening_balance_date,company_id,created_at',
        is_active: 'eq.true',
        ...cfObj,
        order: 'account_name.asc',
      }).catch(() => []),

      // Cash collected by salesmen / drivers up to and including this date (cash still in
      // the field = collected − deposited). Cash-with-order payments never sit with a
      // salesman, so they are left out — same rule as the Salesman Recovery cash in hand.
      pgrestGetRaw(
        `salesman_recoveries?select=amount,recovery_date,payment_method,users!customer_id(full_name,shop_name),salesmen(full_name)&status=eq.approved&payment_type=eq.cash${cf}&recovery_date=lte.${date}&order=recovery_date.asc,created_at.asc`
      ).catch(() =>
        pgrestGet('salesman_recoveries', { select: 'amount,recovery_date,payment_method', status: 'eq.approved', payment_type: 'eq.cash', ...cfObj, recovery_date: `lte.${date}`, order: 'recovery_date.asc' })
      ).then(rows => (rows || []).filter(r => r.payment_method !== 'cash_order')),

      // Approved deposits (cash closings) up to and including this date
      pgrestGetRaw(
        `salesman_cash_closings?select=amount,closing_date,salesmen(full_name),drivers(full_name)&status=eq.approved${cf}&closing_date=lte.${date}&order=closing_date.asc,created_at.asc`
      ).catch(() =>
        pgrestGet('salesman_cash_closings', { select: 'amount,closing_date', status: 'eq.approved', ...cfObj, closing_date: `lte.${date}`, order: 'closing_date.asc' })
      ),

      // Bank expenses for this date (money OUT of each bank account)
      pgrestGet('expenses', {
        select: 'amount,bank_account_id',
        bank_account_id: 'not.is.null',
        expense_date: `eq.${date}`,
        ...cfObj,
      }).catch(() => []),

      // Bank inflows for this date: cheques cleared to bank
      pgrestGetRaw(
        `salesman_recoveries?select=amount,cleared_bank_account_id,cleared_at&cheque_status=eq.cleared&cleared_at=gte.${date}T00:00:00&cleared_at=lte.${date}T23:59:59${cf}`
      ).then(rows => (rows || []).filter(r => r.cleared_bank_account_id))
        .catch(() => []),

      // Approved bank transfers for this date (reference_number = bank_account_id)
      pgrestGet('salesman_recoveries', {
        select: 'amount,reference_number',
        payment_method: 'eq.bank_transfer',
        status: 'eq.approved',
        recovery_date: `eq.${date}`,
        ...cfObj,
      }).catch(() => []),

      // Bank transfers up to and including report date (for balance as of date)
      pgrestGet('salesman_recoveries', {
        select: 'amount,reference_number',
        payment_method: 'eq.bank_transfer',
        status: 'eq.approved',
        recovery_date: `lte.${date}`,
        ...cfObj,
      }).catch(() => []),

      // Cleared cheques into bank up to report date (for balance as of date)
      pgrestGetRaw(
        `salesman_recoveries?select=amount,cleared_bank_account_id&cleared_bank_account_id=not.is.null&status=eq.approved&cleared_at=lte.${date}T23:59:59${cf}`
      ).catch(() => []),

      // Bank expenses up to and including report date (for balance as of date)
      pgrestGet('expenses', {
        select: 'amount,bank_account_id',
        bank_account_id: 'not.is.null',
        expense_date: `lte.${date}`,
        ...cfObj,
      }).catch(() => []),

      // Petty_cash closings up to and including report date (for Cash balance as of date)
      pgrestGet('salesman_cash_closings', {
        select: 'amount',
        deposit_to: 'eq.petty_cash',
        status: 'eq.approved',
        closing_date: `lte.${date}`,
        ...cfObj,
      }).catch(() => []),

      // Cash expenses up to and including report date (for Cash balance as of date)
      pgrestGet('expenses', {
        select: 'amount',
        method: 'eq.cash',
        bank_account_id: 'is.null',
        expense_date: `lte.${date}`,
        ...cfObj,
      }).catch(() => []),

      // Petty cash closings ON this date (Cash account day_debit)
      pgrestGet('salesman_cash_closings', {
        select: 'amount',
        deposit_to: 'eq.petty_cash',
        status: 'eq.approved',
        closing_date: `eq.${date}`,
        ...cfObj,
      }).catch(() => []),
    ]);

    // ── Cost-per-unit map: latest production cost for each sold product
    // Used to compute true COGS (cost of goods sold) for the profit figure.
    const allProductIds = [...new Set(
      (orders || []).flatMap(o => (o.order_items || []).map(it => it.product_id).filter(Boolean))
    )];
    let costMap = {};
    if (allProductIds.length > 0) {
      try {
        const prodCosts = await pgrestGetRaw(
          `productions?select=finished_item_id,total_cost,qty_produced&finished_item_id=in.(${allProductIds.join(',')})${cf}&order=date.desc`
        );
        for (const p of prodCosts || []) {
          if (!costMap[p.finished_item_id] && Number(p.qty_produced) > 0) {
            costMap[p.finished_item_id] = Number(p.total_cost) / Number(p.qty_produced);
          }
        }
      } catch (e) { /* no production records — cost defaults to 0 */ }
    }

    // ── Who each expense was for (expense account / person). These tables have no
    // foreign key from expenses in the live DB, so names are looked up by id.
    const nameMaps = {};
    await Promise.all([
      ['expense_account_id',      'expense_accounts',      'name'],
      ['employee_id',             'employees',             'full_name'],
      ['manufacturing_worker_id', 'manufacturing_workers', 'full_name'],
      ['manufacturing_head_id',   'manufacturing_heads',   'full_name'],
      ['vehicle_id',              'vehicles',              'name'],
    ].map(async ([col, table, field]) => {
      const ids = [...new Set((expenses || []).map(e => e[col]).filter(Boolean))];
      if (!ids.length) { nameMaps[col] = {}; return; }
      const rows = await pgrestGetRaw(`${table}?select=id,${field}&id=in.(${ids.join(',')})`).catch(() => []);
      nameMaps[col] = Object.fromEntries((rows || []).map(r => [r.id, r[field]]));
    }));
    const personOf = (e) =>
      nameMaps.expense_account_id?.[e.expense_account_id]
      || (e.drivers ? `${e.drivers.full_name}${e.drivers.car_number ? ` — ${e.drivers.car_number}` : ''}` : '')
      || e.salesmen?.full_name
      || nameMaps.employee_id?.[e.employee_id]
      || nameMaps.manufacturing_head_id?.[e.manufacturing_head_id]
      || nameMaps.manufacturing_worker_id?.[e.manufacturing_worker_id]
      || e.suppliers?.name
      || (nameMaps.vehicle_id?.[e.vehicle_id] ? `Vehicle — ${nameMaps.vehicle_id[e.vehicle_id]}` : '')
      || '';

    // ── Expenses with running balance
    let runBalance = 0;
    const expenseList = (expenses || []).map((e, i) => {
      runBalance += Number(e.amount || 0);
      const paidFrom = e.bank_accounts
        ? `${e.bank_accounts.bank_name} — ${e.bank_accounts.account_name}`
        : (e.method === 'cash' ? 'Cash' : '');
      return {
        sno: i + 1,
        date: e.expense_date,
        category: e.category || 'Other',
        description: e.description || '',
        person: personOf(e),          // who the expense was for (A/C Name)
        paid_from: paidFrom,          // cash / which bank it was paid from
        account: paidFrom || e.salesmen?.full_name || e.suppliers?.name || '',
        amount: Number(e.amount || 0),
        running_balance: runBalance,
        bank_account_id: e.bank_account_id || null,
      };
    });
    const totalExpenses = runBalance;

    // ── Outstanding balance of each customer who paid, as of the end of the report
    // date (all ledger debits − credits up to that day), for the Customer Recovery table.
    const outstandingByCustomer = {};
    const payerIds = [...new Set((recoveries || []).map(r => r.customer_id).filter(Boolean))];
    for (let i = 0; i < payerIds.length; i += 100) {
      const part = payerIds.slice(i, i + 100);
      const rows = await pgrestGetRaw(
        `ledger_entries?select=customer_id,entry_type,amount&customer_id=in.(${part.join(',')})&created_at=lte.${date}T23:59:59.999Z`
      ).catch(() => null);
      if (!rows) continue;
      part.forEach(id => { outstandingByCustomer[id] = 0; });
      rows.forEach(l => {
        outstandingByCustomer[l.customer_id] += (l.entry_type === 'debit' ? 1 : -1) * Number(l.amount || 0);
      });
    }

    // ── Recovery list
    const recoveryList = (recoveries || []).map((r, i) => ({
      sno: i + 1,
      date: r.recovery_date,
      salesman_id: r.salesman_id || null,
      salesman: r.salesmen?.full_name || '',
      customer_id: r.customer_id || null,
      customer: r.users?.shop_name || r.users?.full_name || '',
      payment_type: r.payment_type,
      payment_method: r.payment_method || null,
      notes: r.notes || '',
      amount: Number(r.amount || 0),
      outstanding: r.customer_id && outstandingByCustomer[r.customer_id] !== undefined ? outstandingByCustomer[r.customer_id] : null,
    }));
    const totalRecovery = recoveryList.reduce((s, r) => s + r.amount, 0);

    // ── Sales list (delivered orders)
    const salesList = (orders || []).map((o, i) => {
      const items = o.order_items || [];
      // BAG: items whose unit is NOT a pure-weight unit (KG/G/GRAM)
      // KG: items with pure KG unit (qty = kg directly) + bag items multiplied by kg/bag
      const PURE_WEIGHT = /^(kg|g|gram|grams|ltr|liter|litre|ml)$/i;
      const totalBags = items.reduce((s, it) => {
        const unit = (it.products?.unit || '').trim();
        return PURE_WEIGHT.test(unit) ? s : s + Number(it.quantity || 0);
      }, 0);
      const totalKg = items.reduce((s, it) => {
        const unit = (it.products?.unit || '').trim().toLowerCase();
        if (PURE_WEIGHT.test(unit)) return s + Number(it.quantity || 0);
        const kgM = unit.match(/(\d+)\s*kg/);
        return kgM ? s + Number(it.quantity || 0) * Number(kgM[1]) : s;
      }, 0);
      const orderCOGS = items.reduce((s, it) => {
        const cpUnit = costMap[it.product_id] || 0;
        return s + Number(it.quantity || 0) * cpUnit;
      }, 0);
      return {
        sno: i + 1,
        order_id: o.id,
        date: o.order_date || (o.updated_at || o.created_at || '').split('T')[0],
        order_number: o.order_number,
        customer: o.users?.shop_name || o.users?.full_name || '',
        products: items.map(it => it.product_name).join(', '),
        bags: totalBags,
        kg: totalKg > 0 ? totalKg : null,
        total_amount: Number(o.total_amount || 0),
        invoice_with_tax: !!o.invoice_with_tax,
        invoice_conveyance: Number(o.invoice_conveyance || 0),
        cogs: orderCOGS,
        items: items.map(it => ({
          product_name: it.product_name,
          unit: it.products?.unit || '',
          quantity: Number(it.quantity || 0),
          unit_price: Number(it.unit_price || 0),
          subtotal: Number(it.subtotal || 0),
        })),
      };
    });
    const totalSales = salesList.reduce((s, o) => s + o.total_amount, 0);
    const totalCOGS = salesList.reduce((s, o) => s + o.cogs, 0);
    const totalSaleBags = salesList.reduce((s, o) => s + o.bags, 0);
    const totalSaleKg = salesList.reduce((s, o) => s + (o.kg || 0), 0);

    // ── Production list
    const productionList = (productions || []).map((p, i) => {
      const bags = Number(p.qty_produced || 0);
      const unitStr = (p.products?.unit || '').trim();
      const kgM = unitStr.match(/(\d+(?:\.\d+)?)\s*kg/i);
      const kgPerBag = kgM ? Number(kgM[1]) : null;
      return {
        sno: i + 1,
        date: p.date,
        product: p.products?.name || 'Product',
        bags,
        kg_per_bag: kgPerBag,
        total_kg: kgPerBag ? bags * kgPerBag : null,
        total_cost: Number(p.total_cost || 0),
      };
    });
    const totalProdBags = productionList.reduce((s, p) => s + p.bags, 0);
    const totalProdKg = productionList.reduce((s, p) => s + (p.total_kg || 0), 0);
    const totalProdCost = productionList.reduce((s, p) => s + p.total_cost, 0);

    // ── Cash still with salesmen / drivers (collected, not yet deposited)
    const sumAmt = (rows) => (rows || []).reduce((s, r) => s + Number(r.amount || 0), 0);
    const fieldCashEnd = sumAmt(prevCashRec) - sumAmt(prevCashClose);
    const fieldCashStart = sumAmt((prevCashRec || []).filter(r => r.recovery_date < date))
      - sumAmt((prevCashClose || []).filter(c => c.closing_date < date));

    // ── Ledger of the cash with salesmen before this date (collections − deposits)
    const prevLedgerEntries = [
      ...(prevCashRec || []).filter(r => r.recovery_date < date).map(r => ({
        date: r.recovery_date,
        description: `Cash Recovery — ${r.users?.shop_name || r.users?.full_name || 'Customer'}${r.salesmen?.full_name ? ` via ${r.salesmen.full_name}` : ''}`,
        debit: Number(r.amount || 0),
        credit: 0,
      })),
      ...(prevCashClose || []).filter(c => c.closing_date < date).map(c => ({
        date: c.closing_date,
        description: `Cash Deposit — ${c.salesmen?.full_name || c.drivers?.full_name || 'Salesman'}`,
        debit: 0,
        credit: Number(c.amount || 0),
      })),
    ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

    let prevLedgerBal = 0;
    const previousCashLedger = prevLedgerEntries.map((e, i) => {
      prevLedgerBal += e.debit - e.credit;
      return { sno: i + 1, ...e, running_balance: prevLedgerBal };
    });

    // ── All-time balance maps (for current balance per account)
    const allTimeInMap = {};
    (allTimeBankTransfers || []).forEach(r => {
      const id = r.reference_number;
      if (id) allTimeInMap[id] = (allTimeInMap[id] || 0) + Number(r.amount || 0);
    });
    (allTimeCheques || []).forEach(r => {
      const id = r.cleared_bank_account_id;
      if (id) allTimeInMap[id] = (allTimeInMap[id] || 0) + Number(r.amount || 0);
    });
    const allTimeOutMap = {};
    (allTimeBankExp || []).forEach(e => {
      const id = e.bank_account_id;
      if (id) allTimeOutMap[id] = (allTimeOutMap[id] || 0) + Number(e.amount || 0);
    });

    // ── Physical Cash in Hand: opening + petty_cash_closings up to date − cash_expenses up to date
    const cashAccount = (bankAccounts || []).find(a => a.bank_name === 'Cash');
    const physicalCashInHand = Number(cashAccount?.opening_balance || 0)
      + (allTimePettyCashClosings || []).reduce((s, c) => s + Number(c.amount || 0), 0)
      - (allTimeCashExpenses      || []).reduce((s, e) => s + Number(e.amount || 0), 0)
      + (cashAccount ? (allTimeInMap[cashAccount.id] || 0) : 0)
      - (cashAccount ? (allTimeOutMap[cashAccount.id] || 0) : 0);

    // ── Bank detail: debit (in) and credit (out) per account for this date
    const bankExpMap = {};
    (bankExpenses || []).forEach(e => {
      const id = e.bank_account_id;
      bankExpMap[id] = (bankExpMap[id] || 0) + Number(e.amount || 0);
    });
    const bankInMap = {};
    (bankPayments || []).forEach(r => {
      const id = r.cleared_bank_account_id;
      if (id) bankInMap[id] = (bankInMap[id] || 0) + Number(r.amount || 0);
    });
    (bankTransfers || []).forEach(r => {
      const id = r.reference_number;
      if (id) bankInMap[id] = (bankInMap[id] || 0) + Number(r.amount || 0);
    });

    // Cash account day activity: petty_cash closings = debit, cash expenses = credit
    const cashDepositsOnDate = (cashClosingsOnDate || []).reduce((s, c) => s + Number(c.amount || 0), 0);
    const cashExpensesOnDate = expenseList
      .filter(e => !e.bank_account_id)
      .reduce((s, e) => s + e.amount, 0);

    // Bank detail = each account's REAL ledger (same as the Bank page): money in /
    // out on this date and the balance at the end of it — including Direct
    // Transfer IN/OUT mirrors, cheques, vendor transfers and petty cash, which the
    // old simplified formula here missed (DT showed −59 lakh instead of 1.5 lakh).
    const { accountBalancesAsOf } = require('../controllers/bank.controller');
    const ledgerBalances = await accountBalancesAsOf(bankAccounts || [], date).catch(() => null);
    const bankDetail = ledgerBalances
      ? ledgerBalances.map(({ account: b, day_debit, day_credit, balance }) => ({
          id: b.id,
          account_name: b.account_name,
          bank_name: b.bank_name,
          account_number: b.account_number,
          day_debit,
          day_credit,
          current_balance: balance,
        }))
      : (bankAccounts || []).map(b => ({
          id: b.id, account_name: b.account_name, bank_name: b.bank_name, account_number: b.account_number,
          day_debit: b.bank_name === 'Cash' ? cashDepositsOnDate : (bankInMap[b.id] || 0),
          day_credit: b.bank_name === 'Cash' ? cashExpensesOnDate : (bankExpMap[b.id] || 0),
          current_balance: b.bank_name === 'Cash' ? physicalCashInHand
            : Number(b.opening_balance || 0) + (allTimeInMap[b.id] || 0) - (allTimeOutMap[b.id] || 0),
        }));
    const cashRow = bankDetail.find((b) => b.bank_name === 'Cash');
    const cashInHandNow = cashRow ? cashRow.current_balance : physicalCashInHand;

    // ── Balance = all the company's money: every bank / cash account (same balances as
    // the Bank page) + cash still with salesmen and drivers. Previous = end of the day
    // before, Net = end of this day. Recovery and expenses explain most of the change;
    // the rest (cheques clearing on a later day than their payment date, Direct Transfer
    // money paid straight to vendors, opening-balance edits) is shown as Other.
    const accountsEnd = bankDetail.reduce((s, b) => s + Number(b.current_balance || 0), 0);
    const accountsStart = bankDetail.reduce((s, b) => s + Number(b.current_balance || 0) - Number(b.day_debit || 0) + Number(b.day_credit || 0), 0);
    const previousCashBalance = accountsStart + fieldCashStart;
    const netCash = accountsEnd + fieldCashEnd;
    const otherMovements = netCash - (previousCashBalance + totalRecovery - totalExpenses);

    return success(res, {
      date,
      expenses: expenseList,
      recovery: recoveryList,
      sales: salesList,
      production: productionList,
      previous_cash_ledger: previousCashLedger,
      bank_detail: bankDetail,
      summary: {
        previous_cash_balance: previousCashBalance,
        previous_accounts_balance: accountsStart,
        previous_field_cash: fieldCashStart,
        total_recovery: totalRecovery,
        total_expenses: totalExpenses,
        other_movements: Math.abs(otherMovements) < 0.5 ? 0 : otherMovements,
        net_cash: netCash,
        accounts_balance: accountsEnd,
        field_cash: fieldCashEnd,
        cash_in_hand: cashInHandNow,
        total_production_bags: totalProdBags,
        total_production_kg: totalProdKg,
        total_sale_bags: totalSaleBags,
        total_sale_kg: totalSaleKg,
        total_sales: totalSales,
        total_cogs: totalCOGS,
        profit: totalSales - totalCOGS,
      },
    });
  } catch (err) { return error(res, err.message); }
});

// GET /api/v1/daily-report/quick-stats
// Lightweight endpoint for the sidebar widget — today's recovery vs sales only.
router.get('/quick-stats', authenticate, isAdmin, async (req, res) => {
  try {
    const today = pkToday();
    const companyId = req.user.company_id;
    const cf = companyId ? `&company_id=eq.${companyId}` : '';
    const cfObj = companyId ? { company_id: `eq.${companyId}` } : {};

    const [recoveries, orders] = await Promise.all([
      pgrestGet('salesman_recoveries', {
        select: 'amount',
        status: 'eq.approved',
        recovery_date: `eq.${today}`,
        ...cfObj,
      }).catch(() => []),
      pgrestGetRaw(
        `orders?select=total_amount&status=eq.delivered&invoice_deleted_at=is.null${cf}` +
        `&or=(order_date.eq.${today},and(order_date.is.null,updated_at.gte.${today}T00:00:00,updated_at.lte.${today}T23:59:59))`
      ).catch(() => []),
    ]);

    const totalRecovery = (recoveries || []).reduce((s, r) => s + Number(r.amount || 0), 0);
    const totalSales = (orders || []).reduce((s, o) => s + Number(o.total_amount || 0), 0);

    return success(res, {
      date: today,
      total_recovery: totalRecovery,
      total_sales: totalSales,
      market_difference: totalRecovery - totalSales,
    });
  } catch (err) { return error(res, err.message); }
});

module.exports = router;
