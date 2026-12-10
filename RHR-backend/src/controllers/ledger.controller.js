const { customerBalance, recalcCustomerLedger } = require('../services/orderLedger.service');
const { supabaseAdmin } = require('../config/supabase');
const { success, error } = require('../utils/response');
const { buildStatementPDF, buildStatementRows, statementRowsForExcel } = require('../services/statement.service');
const paymentMessages = require('../services/paymentMessages.service');
const { buildExcelBuffer } = require('../services/excel.service');
const { pgrestGet, pgrestGetRaw, pgrestPatch, pgrestDelete } = require('../utils/directQuery');

// Shared access rule: customer sees only their own ledger, salesman only his
// customers' ledgers, admin roles see everything in their company.
const canAccessLedger = async (user, customerId) => {
  if (user.role === 'customer') return customerId === user.id;

  if (user.role === 'salesman') {
    const { data: customer } = await supabaseAdmin
      .from('users')
      .select('salesman_id')
      .eq('id', customerId)
      .single();
    return !!customer && customer.salesman_id === user.id;
  }

  return true;
};

// Name the vendor on direct-vendor-transfer entries so the money trail can be
// verified from the customer side — on screen, in the PDF statement and in Excel.
// Linked entries use reference_id; older ones saved without it (early Sukkur
// entries) are matched to the customer's approved vendor transfer of the same
// amount and day. Best effort: on any lookup failure descriptions stay as stored.
const vendorText = (vendor) => `Direct vendor transfer to ${vendor} — customer balance settled`;
async function nameVendorTransfers(entries, customerId) {
  let data = entries || [];
  const recIds = [...new Set(data.filter(e => e.reference_type === 'recovery' && e.reference_id).map(e => e.reference_id))];
  if (recIds.length) {
    try {
      const recs = await pgrestGetRaw(
        `salesman_recoveries?select=id,suppliers!vendor_id(name)&payment_type=eq.vendor_transfer&id=in.(${recIds.join(',')})`
      );
      const vendorByRec = Object.fromEntries((recs || []).filter(r => r.suppliers?.name).map(r => [r.id, r.suppliers.name]));
      data = data.map(e => {
        const vendor = vendorByRec[e.reference_id];
        if (!vendor) return e;
        if ((e.description || '').includes(vendor)) return { ...e, vendor_name: vendor };
        return { ...e, description: vendorText(vendor), vendor_name: vendor };
      });
    } catch (_) { /* vendor_id column or join unavailable */ }
  }

  const unlinked = data.filter(e => e.reference_type === 'recovery' && !e.reference_id
    && /vendor transfer/i.test(e.description || '') && !/vendor transfer to /i.test(e.description || ''));
  if (unlinked.length) {
    try {
      const recs = await pgrestGetRaw(
        `salesman_recoveries?select=id,amount,recovery_date,created_at,suppliers!vendor_id(name)&payment_type=eq.vendor_transfer&status=eq.approved&customer_id=eq.${customerId}&order=created_at.asc`
      );
      const pool = (recs || []).filter(r => r.suppliers?.name).map(r => ({ ...r, used: false }));
      const vendorByEntry = {};
      for (const e of unlinked) {
        const day = String(e.created_at || '').slice(0, 10);
        const r = pool.find(x => !x.used && Number(x.amount) === Number(e.amount)
          && String(x.recovery_date || x.created_at || '').slice(0, 10) === day);
        if (r) { r.used = true; vendorByEntry[e.id] = r.suppliers.name; }
      }
      data = data.map(e => vendorByEntry[e.id]
        ? { ...e, description: vendorText(vendorByEntry[e.id]), vendor_name: vendorByEntry[e.id] }
        : e);
    } catch (_) { /* vendor_id column or join unavailable */ }
  }
  data = await nameChequeVendors(data, customerId);
  data = await addPaymentMethods(await nameBankTransfers(data, customerId), customerId);
  // Full narration for a vendor transfer: how it was paid (cheque no. / bank / cash)
  // and who got it — "Vendor transfer — Cheque #965651 (NBP) — paid to Aijaz Ali Shaikh".
  return data.map((e) => {
    if (!e.vendor_name || !/^vendor transfer/i.test(e.payment_method_label || '')) return e;
    return { ...e, description: `${e.payment_method_label} — paid to ${e.vendor_name}` };
  });
}

// A customer's cheque that the office passed on to a vendor (the vendor payment's
// text carries "Cheque#<no>"): the customer's line says which vendor got it.
const chequeNoOf = (t) => (String(t || '').match(/cheque\s*#[\s#]*([A-Za-z0-9-]+)/i) || [])[1] || null;
async function nameChequeVendors(entries, customerId) {
  const lines = (entries || []).filter(e => e.entry_type === 'credit' && chequeNoOf(e.description) && !/paid to /i.test(e.description || ''));
  if (!lines.length) return entries;
  try {
    const cust = (await pgrestGet('users', { select: 'company_id', id: `eq.${customerId}` }))?.[0];
    const exps = await pgrestGetRaw(
      `expenses?select=description&category=eq.Vendor%20Payment&description=ilike.*heque*${cust?.company_id ? `&company_id=eq.${cust.company_id}` : ''}`
    );
    const vendorByNo = new Map();
    for (const x of exps || []) {
      const no = chequeNoOf(x.description);
      const vendor = ((String(x.description || '').match(/Vendor payment to (.+)$/) || [])[1] || '').split(/\s+[—–-]\s|\s+via\s|\s+Ref:|\s*\(/)[0].trim();
      if (no && vendor && !vendorByNo.has(no)) vendorByNo.set(no, vendor);
    }
    return entries.map(e => {
      if (!lines.includes(e)) return e;
      const vendor = vendorByNo.get(chequeNoOf(e.description));
      if (!vendor) return e;
      return { ...e, description: `${e.description} — paid to ${vendor}`, vendor_name: e.vendor_name || vendor };
    });
  } catch (_) { return entries; }
}

// payment_method_label on every payment (credit) line: Cash / Cheque #… / Bank
// Transfer — <account> / EasyPaisa / Vendor transfer — Cash… From the recovery
// the line is linked to (reference_id); older unlinked lines from their wording.
const titleCase = (v) => String(v || '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
function methodOfRecovery(r, acctById) {
  const bank = /^[0-9a-f-]{36}$/i.test(r.reference_number || '') ? bankLabel(acctById[r.reference_number]) : '';
  const cheque = `Cheque${r.cheque_number ? ` #${r.cheque_number}` : ''}${r.cheque_bank ? ` (${r.cheque_bank})` : ''}`;
  const how = (m) => (m === 'bank_transfer' ? `Bank Transfer${bank ? ` — ${bank}` : ''}`
    : m === 'cheque' ? cheque
    : m === 'cash' || !m ? 'Cash'
    : titleCase(m));
  if (r.payment_type === 'vendor_transfer') {
    const m = r.payment_method === 'vendor_transfer' ? 'cash' : r.payment_method;
    return `Vendor transfer — ${how(m)}`;
  }
  if (r.payment_type === 'cash') return 'Cash';
  if (r.payment_type === 'cheque') return cheque;
  return how(r.payment_method);
}
function methodFromText(e) {
  const d = String(e.description || '');
  if (/vendor transfer/i.test(d)) return 'Vendor transfer';
  if (/cheque/i.test(d)) { const m = d.match(/cheque\s*#\s*([\w-]+)(?:\s*\(([^)]+)\))?/i); return m ? `Cheque #${m[1]}${m[2] ? ` (${m[2]})` : ''}` : 'Cheque'; }
  if (/bank transfer/i.test(d)) return e.bank_name ? `Bank Transfer — ${e.bank_name}` : 'Bank Transfer';
  if (/easypaisa/i.test(d)) return 'EasyPaisa';
  if (/jazzcash/i.test(d)) return 'JazzCash';
  if (/cash/i.test(d)) return 'Cash';
  return null;
}
async function addPaymentMethods(entries, customerId) {
  let data = entries || [];
  // Order lines: the order's notes (incl. the note written when dispatching).
  const orderIds = [...new Set(data.filter((e) => e.reference_type === 'order' && e.reference_id).map((e) => e.reference_id))];
  if (orderIds.length) {
    try {
      const orders = await pgrestGetRaw(`orders?select=id,notes,delivery_notes&id=in.(${orderIds.join(',')})`);
      const byId = Object.fromEntries((orders || []).map((o) => [o.id, o]));
      data = data.map((e) => {
        const o = e.reference_type === 'order' && byId[e.reference_id];
        if (!o) return e;
        const text = [cleanOrderNotes(o.notes), o.delivery_notes ? `Delivery: ${o.delivery_notes}` : null].filter(Boolean).join(' · ');
        return text ? { ...e, entry_notes: text } : e;
      });
    } catch (_) { /* notes are extra */ }
  }
  const credits = data.filter((e) => e.entry_type === 'credit' && e.reference_type !== 'opening_balance');
  if (!credits.length) return data;
  let recById = {};
  let acctById = {};
  try {
    const recs = await pgrestGetRaw(
      `salesman_recoveries?select=id,payment_type,payment_method,reference_number,cheque_number,cheque_bank,notes&customer_id=eq.${customerId}`
    );
    recById = Object.fromEntries((recs || []).map((r) => [r.id, r]));
    const acctIds = [...new Set((recs || []).map((r) => r.reference_number).filter((v) => /^[0-9a-f-]{36}$/i.test(v || '')))];
    if (acctIds.length) {
      const accts = await pgrestGetRaw(`bank_accounts?select=id,account_name,bank_name&id=in.(${acctIds.join(',')})`);
      acctById = Object.fromEntries((accts || []).map((a) => [a.id, a]));
    }
  } catch (_) { /* fall back to the wording */ }
  return data.map((e) => {
    if (e.entry_type !== 'credit' || e.reference_type === 'opening_balance') return e;
    const r = e.reference_id && recById[e.reference_id];
    const label = r ? methodOfRecovery(r, acctById) : methodFromText(e);
    const out = label ? { ...e, payment_method_label: label } : { ...e };
    // the note the salesman / admin wrote when recording the payment
    if (r?.notes) out.entry_notes = r.notes;
    return out;
  });
}

// order notes without the internal tags ("[Payment: CASH]")
function cleanOrderNotes(notes) {
  const t = String(notes || '').replace(/\[Payment: CASH\]/g, '').replace(/^Salesman order\s*/, '').replace(/\s{2,}/g, ' ').trim();
  return t;
}

// "Bank transfer approved" → "Bank transfer approved — Meezan Bank": the account
// the money went into (salesman_recoveries.reference_number = bank account id).
// Linked entries use reference_id; older unlinked ones are matched to the
// customer's approved bank-transfer recovery of the same amount and day.
const bankLabel = (a) => {
  if (!a) return '';
  const name = String(a.account_name || '').trim();
  const bank = String(a.bank_name || '').trim();
  if (!name) return bank;
  return bank && !name.toLowerCase().includes(bank.toLowerCase()) ? `${name} (${bank})` : name;
};
async function nameBankTransfers(entries, customerId) {
  let data = entries || [];
  const isBankLine = (e) => e.reference_type === 'recovery' && /^bank transfer approved/i.test(e.description || '')
    && !/ — /.test(e.description || '');
  const targets = data.filter(isBankLine);
  if (!targets.length) return data;
  try {
    const recs = await pgrestGetRaw(
      `salesman_recoveries?select=id,amount,recovery_date,created_at,reference_number,payment_method&customer_id=eq.${customerId}&payment_method=eq.bank_transfer&status=eq.approved&order=created_at.asc`
    );
    const acctIds = [...new Set((recs || []).map(r => r.reference_number).filter(v => /^[0-9a-f-]{36}$/i.test(v || '')))];
    if (!acctIds.length) return data;
    const accts = await pgrestGetRaw(`bank_accounts?select=id,account_name,bank_name&id=in.(${acctIds.join(',')})`);
    const acctById = Object.fromEntries((accts || []).map(a => [a.id, a]));
    const recById = Object.fromEntries((recs || []).map(r => [r.id, r]));
    const used = new Set();
    const bankByEntry = {};
    // linked first, then unlinked by amount + day
    for (const e of targets.filter(t => t.reference_id && recById[t.reference_id])) {
      used.add(e.reference_id);
      const label = bankLabel(acctById[recById[e.reference_id].reference_number]);
      if (label) bankByEntry[e.id] = label;
    }
    for (const e of targets.filter(t => !bankByEntry[t.id] && !(t.reference_id && recById[t.reference_id]))) {
      const day = String(e.created_at || '').slice(0, 10);
      const r = (recs || []).find(x => !used.has(x.id) && Number(x.amount) === Number(e.amount)
        && String(x.recovery_date || x.created_at || '').slice(0, 10) === day);
      if (!r) continue;
      used.add(r.id);
      const label = bankLabel(acctById[r.reference_number]);
      if (label) bankByEntry[e.id] = label;
    }
    data = data.map(e => bankByEntry[e.id]
      ? { ...e, description: `${e.description} — ${bankByEntry[e.id]}`, bank_name: bankByEntry[e.id] }
      : e);
  } catch (_) { /* lookup failed — leave descriptions as stored */ }
  return data;
}

// Opening balance always leads, then chronological (same order everywhere)
const ledgerOrder = (a, b) => {
  const aOp = a.reference_type === 'opening_balance' ? 0 : 1;
  const bOp = b.reference_type === 'opening_balance' ? 0 : 1;
  if (aOp !== bOp) return aOp - bOp;
  return new Date(a.created_at) - new Date(b.created_at);
};

// POST /api/v1/ledger/adjustment
// Admin manually adds a debit or credit entry — opening balance, adjustment, discount, etc.
const adjustLedger = async (req, res) => {
  try {
    const { customer_id, entry_type, amount, description, reference_type, reference_id } = req.body;

    if (!customer_id || !entry_type || !amount || !description)
      return error(res, 'customer_id, entry_type, amount, description are required', 400);

    if (!['debit', 'credit'].includes(entry_type))
      return error(res, 'entry_type must be debit or credit', 400);

    if (isNaN(Number(amount)) || Number(amount) <= 0)
      return error(res, 'amount must be a positive number', 400);

    // Verify the customer exists and belongs to this admin's company
    const { data: customer, error: custErr } = await supabaseAdmin
      .from('users')
      .select('id, company_id')
      .eq('id', customer_id)
      .eq('role', 'customer')
      .single();

    if (custErr || !customer) return error(res, 'Customer not found', 404);
    if (customer.company_id !== req.user.company_id)
      return error(res, 'Access denied', 403);

    // Get last running balance
    const { data: last } = await supabaseAdmin
      .from('ledger_entries')
      .select('running_balance')
      .eq('customer_id', customer_id)
      .order('created_at', { ascending: false })
      .limit(1)
      .single();

    void last; // stored snapshot can be stale — start from the real balance
    const prevBalance = await customerBalance(customer_id);
    const newBalance  = entry_type === 'debit'
      ? prevBalance + Number(amount)
      : prevBalance - Number(amount);

    const { data, error: dbErr } = await supabaseAdmin
      .from('ledger_entries')
      .insert({
        company_id:      req.user.company_id,
        customer_id,
        entry_type,
        amount:          Number(amount),
        running_balance: newBalance,
        description,
        reference_type:  reference_type || 'adjustment',
        reference_id:    reference_id   || null,
        created_by:      req.user.id
      })
      .select()
      .single();

    if (dbErr) throw new Error(dbErr.message);
    await recalcCustomerLedger(customer_id);
    return success(res, data, 'Ledger entry added', 201);
  } catch (err) { return error(res, err.message); }
};

// PATCH /api/v1/ledger/:customerId/balance — super admin only.
// Sets a customer's outstanding balance to an exact figure. The ledger itself is
// never rewritten: the difference between the current balance and the new one is
// posted as a normal debit (balance goes up) or credit (balance goes down) entry,
// so the customer's ledger, statement, the salesman's view and the apps all show
// it right away, with the running balance landing on exactly the new number.
// A negative figure means the customer is in credit (has paid in advance).
const setOutstandingBalance = async (req, res) => {
  try {
    const { customerId } = req.params;
    const target = Number(req.body?.balance);
    if (!Number.isFinite(target)) return error(res, 'balance must be a number', 400);
    const note = String(req.body?.note || '').trim().slice(0, 200);

    const { data: customer } = await supabaseAdmin
      .from('users').select('id, company_id, full_name, shop_name, phone, whatsapp_phone, salesman_id').eq('id', customerId).eq('role', 'customer').single();
    if (!customer) return error(res, 'Customer not found', 404);

    const { data: last } = await supabaseAdmin
      .from('ledger_entries').select('running_balance')
      .eq('customer_id', customerId).order('created_at', { ascending: false }).limit(1).maybeSingle();
    void last; // the newest stored snapshot can be stale — use the real balance
    const current = await customerBalance(customerId);
    const diff = Math.round((target - current) * 100) / 100;
    if (diff === 0) return success(res, { balance: current, changed: false }, 'Balance is already that amount');

    const fmt = (n) => 'PKR ' + n.toLocaleString('en-US');
    const { data, error: dbErr } = await supabaseAdmin
      .from('ledger_entries')
      .insert({
        company_id:      customer.company_id,
        customer_id:     customerId,
        entry_type:      diff > 0 ? 'debit' : 'credit',
        amount:          Math.abs(diff),
        running_balance: target,
        description:     'Balance adjusted by admin: ' + fmt(current) + ' → ' + fmt(target) + (note ? ' — ' + note : ''),
        reference_type:  'adjustment',
        created_by:      req.user.id,
      })
      .select()
      .single();
    if (dbErr) throw new Error(dbErr.message);
    await recalcCustomerLedger(customerId);

    // tell the customer and their salesman (app + push + WhatsApp); never blocks the response
    paymentMessages.balanceChanged({ customer, previous: current, current: target });

    return success(res, { balance: target, previous: current, changed: true, entry: data }, 'Outstanding balance updated');
  } catch (err) { return error(res, err.message); }
};

const getLedger = async (req, res) => {
  try {
    const { customerId } = req.params;
    const { from_date, to_date } = req.query;
    const user = req.user;

    if (!(await canAccessLedger(user, customerId)))
      return error(res, 'Access denied', 403);

    // Fetch ALL entries sorted ASC to recompute running_balance correctly.
    // created_at is set to recovery_date for backdated entries, so the stored
    // running_balance snapshot can be wrong; recomputing fixes the display.
    const { data: allData, error: dbError } = await supabaseAdmin
      .from('ledger_entries')
      .select('*')
      .eq('customer_id', customerId)
      .order('created_at', { ascending: true });
    if (dbError) throw new Error(dbError.message);

    // Opening balance always leads, then chronological
    const sorted = [...(allData || [])].sort((a, b) => {
      const aOp = a.reference_type === 'opening_balance' ? 0 : 1;
      const bOp = b.reference_type === 'opening_balance' ? 0 : 1;
      if (aOp !== bOp) return aOp - bOp;
      return new Date(a.created_at) - new Date(b.created_at);
    });

    let bal = 0;
    const recalculated = sorted.map(entry => {
      bal = entry.entry_type === 'debit' ? bal + Number(entry.amount) : bal - Number(entry.amount);
      return { ...entry, running_balance: bal };
    });
    const currentBalance = bal;

    // Apply date filter and return newest-first
    let data = recalculated;
    if (from_date) data = data.filter(e => e.created_at >= from_date);
    if (to_date)   data = data.filter(e => e.created_at <= to_date + 'T23:59:59.999Z');

    data = await nameVendorTransfers(data, customerId);
    data = [...data].reverse();

    return success(res, { entries: data, currentBalance });
  } catch (err) { return error(res, err.message); }
};

// Everything a ledger statement (PDF or Excel) shows: customer, company and the
// Excel-style rows (one row per product of each order — see statement.service).
async function loadStatement(customerId, from_date, to_date) {
  const { data: customer, error: custErr } = await supabaseAdmin
    .from('users')
    .select('full_name, phone, shop_name, shop_address, company_id')
    .eq('id', customerId)
    .single();
  if (custErr || !customer) return null;

  const { data: company } = await supabaseAdmin
    .from('companies')
    .select('name, city, phone, address')
    .eq('id', customer.company_id)
    .single();

  const { data: allRaw, error: dbError } = await supabaseAdmin
    .from('ledger_entries')
    .select('*')
    .eq('customer_id', customerId)
    .order('created_at', { ascending: true });
  if (dbError) throw new Error(dbError.message);

  // Recompute running_balance sequentially (same order and maths as getLedger)
  let bal = 0;
  const recalculated = [...(allRaw || [])].sort(ledgerOrder).map(entry => {
    bal = entry.entry_type === 'debit' ? bal + Number(entry.amount) : bal - Number(entry.amount);
    return { ...entry, running_balance: bal };
  });

  // Date filter; what was owed before the period is carried in as "B/F"
  let entries = recalculated;
  let broughtForward = null;
  if (from_date) {
    const before = recalculated.filter(e => e.created_at < from_date);
    entries = entries.filter(e => e.created_at >= from_date);
    if (before.length) broughtForward = before[before.length - 1].running_balance;
  }
  if (to_date) entries = entries.filter(e => e.created_at <= to_date + 'T23:59:59.999Z');

  const currentBalance = entries.length > 0 ? entries[entries.length - 1].running_balance : (broughtForward || 0);
  entries = await nameVendorTransfers(entries, customerId);

  // Products of every order in the statement (rate, quantity, bag/kg, amount)
  const orderIds = [...new Set(entries.filter((e) => e.reference_type === 'order' && e.reference_id).map((e) => e.reference_id))];
  const itemsByOrderId = {}; const orderInfo = {};
  if (orderIds.length) {
    try {
      const [{ data: items }, { data: orders }] = await Promise.all([
        supabaseAdmin.from('order_items').select('order_id, product_name, quantity, unit_price, subtotal, products(unit)').in('order_id', orderIds),
        supabaseAdmin.from('orders').select('id, order_number, invoice_with_tax, invoice_conveyance').in('id', orderIds),
      ]);
      (items || []).forEach((it) => {
        (itemsByOrderId[it.order_id] = itemsByOrderId[it.order_id] || []).push({ ...it, unit: it.products?.unit || '' });
      });
      (orders || []).forEach((o) => { orderInfo[o.id] = o; });
    } catch (e) { /* non-fatal: orders fall back to one row */ }
  }
  // Payment type of each payment line (V-No: CP = cash, VP = vendor transfer)
  const recIds = [...new Set(entries.filter((e) => e.reference_type === 'recovery' && e.reference_id).map((e) => e.reference_id))];
  const paymentTypes = {};
  if (recIds.length) {
    try {
      const { data: recs } = await supabaseAdmin.from('salesman_recoveries').select('id, payment_type').in('id', recIds);
      (recs || []).forEach((r) => { paymentTypes[r.id] = r.payment_type; });
    } catch (e) { /* non-fatal: falls back to the line's text */ }
  }
  const rows = buildStatementRows(entries, { itemsByOrderId, orderInfo, broughtForward, paymentTypes });
  return { customer, company, rows, currentBalance };
}

// GET /api/v1/ledger/:customerId/statement
// Streams a PDF ledger statement for the given customer/date range
const downloadStatement = async (req, res) => {
  try {
    const { customerId } = req.params;
    const { from_date, to_date } = req.query;
    if (!(await canAccessLedger(req.user, customerId)))
      return error(res, 'Access denied', 403);

    const st = await loadStatement(customerId, from_date, to_date);
    if (!st) return error(res, 'Customer not found', 404);

    const pdfBuffer = await buildStatementPDF({
      customer: st.customer, company: st.company, rows: st.rows,
      fromDate: from_date, toDate: to_date, currentBalance: st.currentBalance,
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="statement-${customerId}.pdf"`);
    return res.send(pdfBuffer);
  } catch (err) { return error(res, err.message); }
};

// GET /api/v1/ledger/:customerId/statement/excel
// Same rows as the PDF statement, as an .xlsx sheet
const downloadStatementExcel = async (req, res) => {
  try {
    const { customerId } = req.params;
    const { from_date, to_date } = req.query;
    if (!(await canAccessLedger(req.user, customerId)))
      return error(res, 'Access denied', 403);

    const st = await loadStatement(customerId, from_date, to_date);
    if (!st) return error(res, 'Customer not found', 404);

    const buffer = buildExcelBuffer('Statement', statementRowsForExcel(st.rows));

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="statement-${customerId}.xlsx"`);
    return res.send(buffer);
  } catch (err) { return error(res, err.message); }
};

// DELETE /api/v1/ledger/:customerId/entry/:entryId
// Deletes a customer ledger entry and cascades to vendor ledger + salesman recovery.
const deleteLedgerEntry = async (req, res) => {
  try {
    const { customerId, entryId } = req.params;
    if (!await canAccessLedger(req.user, customerId))
      return error(res, 'Access denied', 403);

    // Fetch the entry to delete
    const entryRows = await pgrestGetRaw(
      `ledger_entries?select=id,customer_id,amount,entry_type,reference_type,reference_id,created_at&id=eq.${entryId}&customer_id=eq.${customerId}&limit=1`
    ).catch(() => []);
    const entry = entryRows?.[0];
    if (!entry) return error(res, 'Ledger entry not found', 404);

    // Delete the customer ledger entry
    await pgrestDelete('ledger_entries', { id: `eq.${entryId}` });

    // Recalc customer running balance
    try {
      const allLed = await pgrestGetRaw(
        `ledger_entries?select=id,amount,entry_type&customer_id=eq.${customerId}&order=created_at.asc&limit=1000`
      ).catch(() => []);
      let bal = 0;
      for (const le of (allLed || [])) {
        bal = le.entry_type === 'debit' ? bal + Number(le.amount) : bal - Number(le.amount);
        await pgrestPatch('ledger_entries', { id: `eq.${le.id}` }, { running_balance: bal });
      }
    } catch (_) {}

    // Cascade: if entry is linked to a salesman_recovery, delete it + vendor ledger + expense
    const recoveryId = entry.reference_id;
    if (recoveryId && (entry.reference_type === 'recovery' || entry.reference_type === 'vendor_transfer')) {
      try {
        const recRows = await pgrestGetRaw(
          `salesman_recoveries?select=id,amount,recovery_date,payment_type,vendor_id,company_id,salesman_id,notes,status&id=eq.${recoveryId}&limit=1`
        ).catch(() => []);
        const rec = recRows?.[0];
        if (rec && rec.status !== 'deleted') {
          const links = require('../services/vendorPaymentLinks.service');
          const expDate = (rec.recovery_date || '').split('T')[0];

          if (rec.payment_type === 'vendor_transfer') {
            // Expense + vendor ledger line of the SAME supplier, amount and day only.
            try {
              const exp = await links.findVendorExpense({ companyId: rec.company_id, supplierId: rec.vendor_id, amount: rec.amount, date: expDate, salesmanId: rec.salesman_id });
              if (exp) await require('../services/deletedRecords.service').deleteExpenses({ id: `eq.${exp.id}` }, { userId: req.user?.id, reason: 'Linked vendor transfer removed from the customer ledger' });
            } catch (_) {}
            try {
              const line = await links.findSupplierCredit({ supplierId: rec.vendor_id, amount: rec.amount, date: expDate, preferType: 'vendor_transfer' });
              if (line) {
                await pgrestDelete('supplier_ledger_entries', { id: `eq.${line.id}` });
                const { recalcSupplierLedger } = require('../services/orderLedger.service');
                try { await recalcSupplierLedger(line.supplier_id); } catch (_) {}
              }
            } catch (_) {}
          }

          // Keep the recovery for the record (Salesman Recovery → Removed), counted nowhere.
          await links.markRecoveryDeleted(rec, `Customer ledger entry deleted by ${req.user.full_name || 'admin'}`, req.user.id);
        }
      } catch (_) { /* non-fatal */ }
    }

    return success(res, { deleted: true }, 'Ledger entry deleted');
  } catch (err) { return error(res, err.message); }
};

// PATCH /api/v1/ledger/:customerId/entry/:entryId
// Accepts { entry_date } — updates created_at and recalculates running balances.
const updateLedgerEntry = async (req, res) => {
  try {
    const { customerId, entryId } = req.params;
    const { entry_date } = req.body;
    if (!entry_date) return error(res, 'entry_date is required', 400);
    if (!await canAccessLedger(req.user, customerId))
      return error(res, 'Access denied', 403);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry_date)) return error(res, 'entry_date must be YYYY-MM-DD', 400);

    // One entry = one date everywhere: a payment moves in Salesman Recovery, Daily
    // Report, bank, vendor ledger and expense too; an order moves its order date.
    const { moveCustomerLedgerEntry } = require('../services/entryDates.service');
    const result = await moveCustomerLedgerEntry(customerId, entryId, entry_date);
    require('../services/activity.service').logActivity({
      action: 'entry_date', user: req.user, customerId,
      summary: `Ledger entry date changed to ${entry_date} (${result.kind === 'recovery' ? 'payment — moved everywhere' : result.kind === 'order' ? 'order — order date moved too' : 'this line'})`,
      details: { entry_id: entryId, to: entry_date, ...result },
    });

    return success(res, { updated: true, ...result }, 'Entry date updated everywhere');
  } catch (err) { return error(res, err.message); }
};

module.exports = { getLedger, adjustLedger, setOutstandingBalance, downloadStatement, downloadStatementExcel, deleteLedgerEntry, updateLedgerEntry };
