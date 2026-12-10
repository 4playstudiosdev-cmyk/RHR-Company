const { customerBalances } = require('../services/orderLedger.service');
const XLSX = require('xlsx');
const { supabaseAdmin } = require('../config/supabase');
const { success, error } = require('../utils/response');
const { resolveCompanyId } = require('../utils/companyScope');
const { pgrestGetRaw } = require('../utils/directQuery');

// GET /api/v1/reports/outstanding — same per-customer "last ledger balance"
// computation the Excel export below already does, just returned as JSON
// so the Reports page can show it live instead of only as a download.
const getOutstanding = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const cq = companyId ? `&company_id=eq.${companyId}` : '';
    // paged — a branch can have more than 1000 customers / ledger lines
    const fetchAll = async (path) => {
      const out = [];
      for (let o = 0; ; o += 1000) {
        const page = await pgrestGetRaw(`${path}&limit=1000&offset=${o}`).catch(() => []);
        out.push(...(page || []));
        if (!page || page.length < 1000) break;
      }
      return out;
    };
    const customers = await fetchAll(
      `users?select=id,full_name,phone,shop_name,city,area,credit_limit,salesman_id,company_id&role=eq.customer&is_approved=eq.true${cq}&order=id.asc`
    );
    const ids = customers.map((c) => c.id);
    const [balMap, salesmen, credits] = await Promise.all([
      // Outstanding = sum of each ledger (same as the Ledger page).
      customerBalances(ids),
      fetchAll(`salesmen?select=id,full_name${cq}&order=id.asc`),
      // last money received per customer (newest credit line)
      fetchAll(`ledger_entries?select=customer_id,amount,created_at&entry_type=eq.credit&reference_type=in.(recovery,payment,delivery)${cq}&order=created_at.desc`),
    ]);
    const sn = Object.fromEntries((salesmen || []).map((s) => [s.id, s.full_name]));
    const lastPay = {};
    for (const c of credits) if (!lastPay[c.customer_id]) lastPay[c.customer_id] = c;
    const rows = customers.map((c) => ({
      customer_id: c.id,
      full_name:   c.full_name,
      shop_name:   c.shop_name || null,
      phone:       c.phone,
      city:        c.city || null,
      area:        c.area || null,
      company_id:  c.company_id,
      salesman:    sn[c.salesman_id] || null,
      salesman_id: c.salesman_id || null,
      credit_limit: c.credit_limit != null ? Number(c.credit_limit) : null,
      last_payment_at: lastPay[c.id]?.created_at || null,
      last_payment_amount: lastPay[c.id] ? Number(lastPay[c.id].amount) : null,
      outstanding: Math.round((balMap[c.id] || 0) * 100) / 100,
    }));

    rows.sort((a, b) => b.outstanding - a.outstanding);
    return success(res, rows);
  } catch (err) { return error(res, err.message); }
};

const exportReport = async (req, res) => {
  try {
    const { type = 'sales' } = req.query;
    const companyId = resolveCompanyId(req);
    let data = [], sheetName = 'Report';

    if (type === 'sales') {
      let salesQuery = supabaseAdmin
        .from('orders')
        .select('order_number, status, total_amount, created_at, users!customer_id(full_name, phone)')
        .is('invoice_deleted_at', null)
        .order('created_at', { ascending: false });
      if (companyId) salesQuery = salesQuery.eq('company_id', companyId);
      const { data: orders } = await salesQuery;
      data = orders.map(o => ({
        'Order No':    o.order_number,
        'Customer':    o.users?.full_name,
        'Phone':       o.users?.phone,
        'Status':      o.status,
        'Amount (PKR)':o.total_amount,
        'Date':        new Date(o.created_at).toLocaleDateString('en-GB'),
      }));
      sheetName = 'Sales Report';
    }

    if (type === 'payments') {
      let paymentsQuery = supabaseAdmin
        .from('payments')
        .select('amount, method, status, created_at, users!customer_id(full_name, phone)')
        .order('created_at', { ascending: false });
      if (companyId) paymentsQuery = paymentsQuery.eq('company_id', companyId);
      const { data: payments } = await paymentsQuery;
      data = payments.map(p => ({
        'Customer':    p.users?.full_name,
        'Phone':       p.users?.phone,
        'Amount (PKR)':p.amount,
        'Method':      p.method,
        'Status':      p.status,
        'Date':        new Date(p.created_at).toLocaleDateString('en-GB'),
      }));
      sheetName = 'Payments Report';
    }

    if (type === 'outstanding') {
      let outstandingQuery = supabaseAdmin
        .from('users')
        .select('id, full_name, phone, shop_name')
        .eq('role', 'customer')
        .eq('is_approved', true);
      if (companyId) outstandingQuery = outstandingQuery.eq('company_id', companyId);
      const { data: customers } = await outstandingQuery;

      const balMap = await customerBalances((customers || []).map((c) => c.id));
      for (const c of customers) {
        data.push({
          'Customer':       c.full_name,
          'Shop Name':      c.shop_name || '—',
          'Phone':          c.phone,
          'Outstanding (PKR)': balMap[c.id] || 0,
        });
      }
      sheetName = 'Outstanding Report';
    }

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(data);
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=${type}-report.xlsx`);
    res.send(buffer);
  } catch (err) { return error(res, err.message); }
};

// GET /api/v1/reports/purchases?from=&to=&company_id= — raw material
// purchases (raw_material_stock_logs rows with quantity > 0, i.e. stock
// added rather than consumed by production), grouped back into the
// original purchase event via purchase_id so multi-item purchases show
// as one row with a total, matching the Purchase Report spec (Date |
// Supplier | Items | Total Amount). purchase_id/supplier_name/
// price_per_unit are a phase18 addition — rows from before that
// migration (or the older addStock flow, which never set them) fall
// ── shared helpers for the Reports page ─────────────────────────────────────
const fetchAllRaw = async (path) => {
  const out = [];
  for (let o = 0; o < 50000; o += 1000) {
    const page = await pgrestGetRaw(`${path}${path.includes('?') ? '&' : '?'}limit=1000&offset=${o}`).catch(() => []);
    out.push(...(page || []));
    if (!page || page.length < 1000) break;
  }
  return out;
};
const pkDay = (ts) => (ts ? new Date(new Date(ts).getTime() + 5 * 3600e3).toISOString().slice(0, 10) : '');
const inRange = (day, from, to) => (!from || day >= from) && (!to || day <= to);
// A raw-material purchase is stored in stock units (kg / pieces); the price is per
// PURCHASE unit (bag, carton…). The entered quantity is kept in the note
// ("… — 700 bag × 50 kg/bag"), so the bill = that quantity × price.
const purchaseQtyOf = (r) => {
  if (r.purchase_qty != null) return { qty: Number(r.purchase_qty), unit: r.purchase_unit || '' };
  const m = String(r.note || '').match(/—\s*([\d,.]+)\s+([A-Za-z]+)\s+×/);
  if (m) return { qty: Number(m[1].replace(/,/g, '')), unit: m[2] };
  return { qty: Number(r.quantity), unit: r.raw_materials?.unit || '' };
};

// GET /api/v1/reports/purchases?from=&to=&company_id= — raw-material purchases,
// each bill = entered quantity × price per purchase unit.
const getPurchasesReport = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const { from, to } = req.query;
    const parts = ['select=id,quantity,purchase_qty,purchase_unit,supplier_name,purchase_id,price_per_unit,logged_date,note,raw_materials(name,unit)', 'quantity=gt.0', 'supplier_name=not.is.null', 'order=logged_date.desc'];
    if (companyId) parts.push(`company_id=eq.${companyId}`);
    if (from) parts.push(`logged_date=gte.${from}`);
    if (to) parts.push(`logged_date=lte.${to}`);
    const rows = await fetchAllRaw(`raw_material_stock_logs?${parts.join('&')}`);
    const groups = new Map();
    for (const r of rows) {
      const key = r.purchase_id || r.id;
      if (!groups.has(key)) groups.set(key, { purchase_id: key, date: r.logged_date, supplier_name: r.supplier_name || 'Direct Purchase', items: [], total_amount: 0 });
      const g = groups.get(key);
      const { qty, unit } = purchaseQtyOf(r);
      const price = r.price_per_unit != null ? Number(r.price_per_unit) : null;
      g.items.push({ material_name: r.raw_materials?.name || 'Unknown', unit, quantity: qty, price_per_unit: price, stock_added: Number(r.quantity), stock_unit: r.raw_materials?.unit || '' });
      if (price !== null) g.total_amount += qty * price;
    }
    const purchases = Array.from(groups.values()).sort((a, b) => new Date(b.date) - new Date(a.date));
    return success(res, { purchases, grand_total: purchases.reduce((s, p) => s + p.total_amount, 0) });
  } catch (err) { return error(res, err.message); }
};

// GET /api/v1/reports/expenses?from=&to=&company_id= — expense rows plus
// a total, for the Reports page's read-only Expense report tab (adding an
// expense itself is Expenses.js's job, via /api/v1/expenses). Same full
// select (vehicle/paid-from included) as expenses.controller.js#getExpenses,
// with the same progressive migration fallback, so both pages show
// identical detail.
const getExpensesReport = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const { from, to } = req.query;

    const filters = [];
    if (companyId) filters.push(`company_id=eq.${companyId}`);
    if (from) filters.push(`expense_date=gte.${from}`);
    if (to)   filters.push(`expense_date=lte.${to}`);
    const filterStr = filters.length ? `&${filters.join('&')}` : '';

    let expenses;
    try {
      expenses = await pgrestGetRaw(
        `expenses?select=id,company_id,category,amount,description,expense_date,method,bank_account_id,bank_accounts!expenses_bank_account_id_fkey(account_name,bank_name),driver_id,drivers(full_name,car_number),vehicle_id,vehicles(name,plate_number),salesman_id,salesmen(full_name),manufacturing_worker_id,manufacturing_workers(full_name),created_at&order=expense_date.desc${filterStr}`
      );
    } catch (e00) {
    try {
      expenses = await pgrestGetRaw(
        `expenses?select=id,company_id,category,amount,description,expense_date,method,bank_account_id,bank_accounts!expenses_bank_account_id_fkey(account_name,bank_name),driver_id,drivers(full_name,car_number),vehicle_id,vehicles(name,plate_number),created_at&order=expense_date.desc${filterStr}`
      );
    } catch (e) {
      try {
        expenses = await pgrestGetRaw(
          `expenses?select=id,company_id,category,amount,description,expense_date,method,bank_account_id,bank_accounts!expenses_bank_account_id_fkey(account_name,bank_name),driver_id,drivers(full_name,car_number),created_at&order=expense_date.desc${filterStr}`
        );
      } catch (e2) {
        expenses = await pgrestGetRaw(`expenses?select=id,category,amount,description,expense_date&order=expense_date.desc${filterStr}`);
      }
    }
    }

    const totalAmount = (expenses || []).reduce((s, e) => s + Number(e.amount), 0);

    return success(res, { expenses: expenses || [], total_amount: totalAmount });
  } catch (err) { return error(res, err.message); }
};

// GET /reports/sale-detail — DELIVERED orders (invoice not deleted), on their order
// date — the same rule as the Daily Report and Dashboard. One row per product, plus
// a row for sales tax / conveyance so the total equals what was billed.
const getSaleReport = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const { from, to, customer_id, salesman_id, product } = req.query;
    const parts = ['select=id,order_number,total_amount,order_date,updated_at,invoice_with_tax,invoice_conveyance,users!customer_id(id,full_name,shop_name),salesmen(id,full_name),order_items(id,product_name,quantity,unit_price,subtotal,products(unit))', 'status=eq.delivered', 'invoice_deleted_at=is.null', 'order=updated_at.desc'];
    if (companyId) parts.push(`company_id=eq.${companyId}`);
    if (customer_id) parts.push(`customer_id=eq.${customer_id}`);
    if (salesman_id) parts.push(`salesman_id=eq.${salesman_id}`);
    const orders = (await fetchAllRaw(`orders?${parts.join('&')}`)).filter((o) => inRange(pkDay(o.order_date || o.updated_at), from, to));
    const rows = [];
    for (const o of orders) {
      const base = { date: o.order_date || o.updated_at, order_number: o.order_number, customer: o.users?.shop_name || o.users?.full_name || '—', salesman: o.salesmen?.full_name || '—' };
      let itemsTotal = 0;
      for (const item of o.order_items || []) {
        itemsTotal += Number(item.subtotal || 0);
        if (product && !item.product_name?.toLowerCase().includes(product.toLowerCase())) continue;
        rows.push({ ...base, product_name: item.product_name, unit: item.products?.unit || '—', quantity: Number(item.quantity), unit_price: Number(item.unit_price), subtotal: Number(item.subtotal) });
      }
      const extra = Math.round((Number(o.total_amount) - itemsTotal) * 100) / 100;
      if (!product && Math.abs(extra) > 0.009) rows.push({ ...base, product_name: o.invoice_with_tax ? 'Sales Tax (18%) / Conveyance' : 'Conveyance', unit: '—', quantity: 0, unit_price: extra, subtotal: extra });
    }
    return success(res, { rows, total_qty: rows.reduce((s, r) => s + r.quantity, 0), grand_total: rows.reduce((s, r) => s + r.subtotal, 0) });
  } catch (err) { return error(res, err.message); }
};

// GET /reports/customer-summary — per customer: delivered sales, recoveries that
// count (approved — a cheque is approved when it clears; same as the ledger), and the ledger balance (same as Outstanding).
const getCustomerSummary = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const cq = companyId ? `&company_id=eq.${companyId}` : '';
    const customers = await fetchAllRaw(`users?select=id,full_name,shop_name,phone,salesman_id,salesmen(full_name)&role=eq.customer&is_approved=eq.true${cq}&order=full_name.asc`);
    const [balMap, orders, recs, pays] = await Promise.all([
      customerBalances(customers.map((c) => c.id)),
      fetchAllRaw(`orders?select=customer_id,total_amount&status=eq.delivered&invoice_deleted_at=is.null${cq}`),
      fetchAllRaw(`salesman_recoveries?select=customer_id,amount,payment_type,cheque_status&status=eq.approved${cq}`),
      fetchAllRaw(`payments?select=customer_id,amount&status=eq.approved${cq}`),
    ]);
    const sales = {}, recovered = {};
    orders.forEach((o) => { sales[o.customer_id] = (sales[o.customer_id] || 0) + Number(o.total_amount); });
    recs.forEach((r) => { recovered[r.customer_id] = (recovered[r.customer_id] || 0) + Number(r.amount); });
    pays.forEach((p) => { recovered[p.customer_id] = (recovered[p.customer_id] || 0) + Number(p.amount); });
    return success(res, customers.map((c) => ({
      customer_id: c.id, full_name: c.full_name, shop_name: c.shop_name, phone: c.phone,
      salesman: c.salesmen?.full_name || '—',
      total_sales: sales[c.id] || 0, total_recovery: recovered[c.id] || 0, current_balance: balMap[c.id] || 0,
    })));
  } catch (err) { return error(res, err.message); }
};

// GET /reports/customer-ledger/:id?from=&to= — the customer's ledger with debit /
// credit columns and a running balance (opening balance first, same order as the Ledger page).
const getCustomerLedger = async (req, res) => {
  try {
    const { id } = req.params;
    const { from, to } = req.query;
    const all = await fetchAllRaw(`ledger_entries?select=id,entry_type,amount,description,reference_type,created_at&customer_id=eq.${id}&order=created_at.asc,id.asc`);
    all.sort((a, b) => (a.reference_type === 'opening_balance' ? 0 : 1) - (b.reference_type === 'opening_balance' ? 0 : 1));
    let bal = 0;
    const rows = all.map((e) => {
      const amt = Number(e.amount);
      bal = Math.round((bal + (e.entry_type === 'debit' ? amt : -amt)) * 100) / 100;
      return { id: e.id, created_at: e.created_at, entry_type: e.entry_type, description: e.description, debit: e.entry_type === 'debit' ? amt : 0, credit: e.entry_type === 'credit' ? amt : 0, running_balance: bal };
    });
    return success(res, rows.filter((r) => inRange(pkDay(r.created_at), from, to)));
  } catch (err) { return error(res, err.message); }
};

// GET /reports/vendor-summary — from the VENDOR LEDGER (same as the Vendor Ledgers page):
// purchases billed (not the opening balance), payments, and the balance owed.
const getVendorSummary = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const cq = companyId ? `&company_id=eq.${companyId}` : '';
    const [sups, lines] = await Promise.all([
      fetchAllRaw(`suppliers?select=id,name${cq}`),
      fetchAllRaw(`supplier_ledger_entries?select=supplier_id,entry_type,amount,reference_type${cq}`),
    ]);
    const map = new Map();
    for (const l of lines) {
      const s = sups.find((x) => x.id === l.supplier_id); if (!s) continue;
      if (!map.has(s.id)) map.set(s.id, { supplier_id: s.id, supplier_name: s.name, total_purchases: 0, transaction_count: 0, opening_balance: 0, total_paid: 0, balance: 0 });
      const g = map.get(s.id); const amt = Number(l.amount);
      if (l.entry_type === 'debit') { if (l.reference_type === 'opening_balance') g.opening_balance += amt; else { g.total_purchases += amt; g.transaction_count += 1; } g.balance += amt; }
      else { g.total_paid += amt; g.balance -= amt; }
    }
    return success(res, Array.from(map.values()).filter((v) => v.total_purchases > 0 || v.opening_balance > 0).sort((a, b) => b.total_purchases - a.total_purchases));
  } catch (err) { return success(res, []); }
};

// GET /reports/vendor-ledger?vendor=<name> — that vendor's purchases (vendor ledger).
const getVendorLedger = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const { vendor, from, to } = req.query;
    if (!vendor) return error(res, 'vendor name required', 400);
    const sups = await fetchAllRaw(`suppliers?select=id,name${companyId ? `&company_id=eq.${companyId}` : ''}`);
    const s = sups.find((x) => x.name === vendor) || sups.find((x) => x.name.replace(/\s+/g, ' ').trim() === String(vendor).replace(/\s+/g, ' ').trim());
    if (!s) return success(res, []);
    const lines = await fetchAllRaw(`supplier_ledger_entries?select=entry_type,amount,description,reference_type,created_at&supplier_id=eq.${s.id}&entry_type=eq.debit&reference_type=neq.opening_balance&order=created_at.asc`);
    let running = 0;
    return success(res, lines.filter((l) => inRange(pkDay(l.created_at), from, to)).map((l) => {
      running += Number(l.amount);
      return { date: l.created_at, description: l.description, debit: Number(l.amount), credit: 0, running_balance: running };
    }));
  } catch (err) { return success(res, []); }
};

// GET /reports/recovery — EVERY recovery (cash, bank/online, cheque, vendor transfer)
// from Salesman Recovery, on its recovery date, with where the money went.
const getRecoveryReport = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const { from, to, customer_id, salesman_id, method, status } = req.query;
    const parts = ['select=id,amount,payment_type,payment_method,status,recovery_date,created_at,notes,reference_number,vendor_id,cheque_number,cheque_date,cheque_status,cleared_bank_account_id,customer:users!customer_id(full_name,shop_name),salesman:salesmen!salesman_id(full_name),vendor:suppliers!vendor_id(name)', 'order=recovery_date.desc,created_at.desc'];
    if (companyId) parts.push(`company_id=eq.${companyId}`);
    if (from) parts.push(`recovery_date=gte.${from}`);
    if (to) parts.push(`recovery_date=lte.${to}`);
    if (customer_id) parts.push(`customer_id=eq.${customer_id}`);
    if (salesman_id) parts.push(`salesman_id=eq.${salesman_id}`);
    const [recs, accts] = await Promise.all([
      fetchAllRaw(`salesman_recoveries?${parts.join('&')}`),
      fetchAllRaw(`bank_accounts?select=id,account_name,bank_name${companyId ? `&company_id=eq.${companyId}` : ''}`),
    ]);
    const A = Object.fromEntries(accts.map((a) => [a.id, a.account_name]));
    const kind = (r) => (r.payment_type === 'cheque' ? 'cheque' : r.payment_type === 'vendor_transfer' ? 'vendor_transfer' : r.payment_type === 'cash' ? (r.payment_method === 'cash_order' ? 'cash_order' : 'cash') : 'bank_transfer');
    const state = (r) => (r.payment_type === 'cheque' && r.status === 'approved' && r.cheque_status === 'cleared' ? 'cleared' : r.status);
    let rows = recs.map((r) => {
      const k = kind(r);
      const to = k === 'cash' ? 'Salesman cash' : k === 'cash_order' ? 'Office Cash in Hand'
        : k === 'vendor_transfer' ? `Vendor: ${r.vendor?.name || '—'}` : (A[r.cleared_bank_account_id] || A[r.reference_number] || '—');
      return {
        id: r.id, date: r.recovery_date || r.created_at, customer: r.customer?.shop_name || r.customer?.full_name || '—',
        salesman: r.salesman?.full_name || '—', method: k, deposit_to: to,
        cheque_number: r.cheque_number || '—', cheque_date: r.cheque_date ? new Date(r.cheque_date).toLocaleDateString('en-GB') : '—',
        status: state(r), amount: Number(r.amount), source: 'recovery',
      };
    });
    if (method && method !== 'all') rows = rows.filter((r) => r.method === method || (method === 'cash' && r.method === 'cash_order'));
    if (status && status !== 'all') rows = rows.filter((r) => r.status === status);
    const counts = (r) => r.status === 'approved' || r.status === 'cleared';
    return success(res, {
      rows,
      total_cleared: rows.filter(counts).reduce((s, r) => s + r.amount, 0),
      total_pending: rows.filter((r) => r.status === 'pending').reduce((s, r) => s + r.amount, 0),
    });
  } catch (err) { return error(res, err.message); }
};

// GET /reports/cash-complete?from=&to=&company_id=
// Cash Report — all the company's physical cash, in two places:
//   • with salesmen / drivers: cash they collected and haven't deposited yet
//     (cash recoveries in, deposits out — same rule as Salesman Recovery cash in hand)
//   • office cash: the "Cash in Hand" account, exactly as on the Bank page
//     (salesmen's deposits in, cash-with-order payments in, cash expenses out, …)
// A salesman depositing cash to the office only MOVES cash from one place to the
// other, so it is listed but changes nothing; only deposits into a bank take cash out.
// The running balance starts from the cash held before the period (opening).
const getCashReport = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const { from, to } = req.query;
    const cf = companyId ? `&company_id=eq.${companyId}` : '';
    const upTo = to ? `&recovery_date=lte.${to}` : '';

    const [recoveries, closings, cashAccounts, drivers] = await Promise.all([
      fetchAllRaw(`salesman_recoveries?select=id,amount,payment_method,driver_id,recovery_date,created_at,notes,salesmen(full_name),users!customer_id(full_name,shop_name)&payment_type=eq.cash&status=eq.approved${cf}${upTo}&order=recovery_date.asc`),
      fetchAllRaw(`salesman_cash_closings?select=id,amount,deposit_to,bank_account,closing_date,created_at,notes,salesmen(full_name),drivers(full_name)&status=eq.approved${cf}${to ? `&closing_date=lte.${to}` : ''}&order=closing_date.asc`),
      pgrestGetRaw(`bank_accounts?select=id,account_name,account_number,bank_name,opening_balance,opening_balance_date,company_id,created_at&is_active=eq.true&or=(bank_name.eq.Cash,account_name.ilike.*cash%20in%20hand*)${cf}`).catch(() => []),
      pgrestGetRaw(`drivers?select=id,full_name${cf}`).catch(() => []),
    ]);
    const driverName = Object.fromEntries((drivers || []).map((d) => [d.id, d.full_name]));
    const { buildAccountLedger } = require('./bank.controller');
    const office = (await Promise.all((cashAccounts || []).map((a) => buildAccountLedger(a).catch(() => [])))).flat();

    const dayOf = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) ? String(d) : pkDay(d));
    const all = [];
    // Cash collected in the field (cash-with-order money goes straight to office cash — below)
    for (const r of recoveries || []) {
      if (r.payment_method === 'cash_order') continue;
      all.push({
        date: r.recovery_date || dayOf(r.created_at), type: 'recovery', label: 'Cash Recovery',
        person: r.salesmen?.full_name || driverName[r.driver_id] || '—',
        customer: r.users?.shop_name || r.users?.full_name || '—',
        description: r.notes || 'Cash collected from customer',
        amount_in: Number(r.amount || 0), amount_out: 0, moved: 0, where: 'field',
      });
    }
    for (const c of closings || []) {
      const toOffice = c.deposit_to !== 'bank';
      all.push({
        date: c.closing_date || dayOf(c.created_at), type: 'deposit',
        label: toOffice ? 'Deposit to Office' : 'Deposit to Bank',
        person: c.salesmen?.full_name || c.drivers?.full_name || '—', customer: '—',
        description: toOffice ? `Handed to office cash${c.notes ? ` · ${c.notes}` : ''}` : `Deposited to bank${c.bank_account ? ` (${c.bank_account})` : ''}${c.notes ? ` · ${c.notes}` : ''}`,
        // to office: cash only changes hands (salesman → office), total cash stays the same
        amount_in: 0, amount_out: toOffice ? 0 : Number(c.amount || 0), moved: toOffice ? Number(c.amount || 0) : 0, where: 'field',
      });
    }
    const OFFICE_LABEL = { expense: 'Cash Expense', cash_order_in: 'Cash with Order', cash_vt_in: 'Vendor Transfer (cash)', direct_in: 'Direct Transfer In', direct_out: 'Direct Transfer Out', transfer_in: 'Money In', cheque_in: 'Cheque Cashed' };
    let officeOpening = 0;
    for (const e of office) {
      if (e.type === 'opening') { officeOpening += Number(e.debit || 0) - Number(e.credit || 0); continue; }
      if (e.type === 'petty_cash_in') continue; // already listed as "Deposit to Office"
      const day = dayOf(e.date);
      if (to && day > to) continue;
      all.push({
        date: day, type: e.type === 'expense' ? 'expense' : (e.type === 'cash_order_in' ? 'payment' : 'other'),
        label: OFFICE_LABEL[e.type] || 'Office Cash', person: 'Office', customer: '—',
        description: e.description || '', amount_in: Number(e.debit || 0), amount_out: Number(e.credit || 0), moved: 0, where: 'office',
      });
    }

    const net = (r) => r.amount_in - r.amount_out;
    const before = all.filter((r) => from && r.date < from);
    const rows = all.filter((r) => !from || r.date >= from)
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    const opening = officeOpening + before.reduce((t, r) => t + net(r), 0);
    const totalIn = rows.reduce((t, r) => t + r.amount_in, 0);
    const totalOut = rows.reduce((t, r) => t + r.amount_out, 0);

    // where the closing cash is: with salesmen / drivers vs in the office
    const fieldEnd = all.filter((r) => r.where === 'field').reduce((t, r) => t + net(r) - r.moved, 0);
    const officeEnd = officeOpening + all.filter((r) => r.where === 'office').reduce((t, r) => t + net(r), 0)
      + all.filter((r) => r.moved).reduce((t, r) => t + r.moved, 0);

    return success(res, {
      rows, opening_balance: opening, total_in: totalIn, total_out: totalOut,
      net: totalIn - totalOut, closing_balance: opening + totalIn - totalOut,
      field_cash: fieldEnd, office_cash: officeEnd,
    });
  } catch (err) { return error(res, err.message); }
};

module.exports = { exportReport, getOutstanding, getPurchasesReport, getExpensesReport, getSaleReport, getCustomerSummary, getCustomerLedger, getVendorSummary, getVendorLedger, getRecoveryReport, getCashReport };
