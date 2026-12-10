const { success, error } = require('../utils/response');
const { resolveCompanyId } = require('../utils/companyScope');
const { pgrestGet, pgrestGetRaw, pgrestPost, pgrestPatch, pgrestDelete } = require('../utils/directQuery');
const { recalcSupplierLedger } = require('../services/orderLedger.service');
const { findLinkedRecovery } = require('../services/vendorTransferLink.service');
const { ensureVendorOpeningLine } = require('../services/vendorOpeningBalance.service');

// ─── Supplier Ledger ─────────────────────────────────────────────────────────

// GET /api/v1/suppliers/:id/ledger
const getSupplierLedger = async (req, res) => {
  try {
    const { id } = req.params;
    let data;
    try {
      data = await pgrestGet('supplier_ledger_entries', {
        select: '*',
        supplier_id: `eq.${id}`,
        order: 'created_at.asc',
      });
    } catch (e) {
      return success(res, { entries: [], currentBalance: 0 });
    }

    // Restore an opening balance that was saved but never made it into the ledger
    try {
      if (await ensureVendorOpeningLine(id, data, req.user?.id)) {
        data = await pgrestGet('supplier_ledger_entries', {
          select: '*',
          supplier_id: `eq.${id}`,
          order: 'created_at.asc',
        });
      }
    } catch (e) {
      console.error('Opening balance ledger repair failed:', e.message);
    }
    if (!data?.length) return success(res, { entries: [], currentBalance: 0 });

    // Recalculate on the fly — opening_balance always leads
    const sorted = [...data].sort((a, b) => {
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

    // Name the customer whose balance each vendor transfer cleared, so the payment can be
    // traced back from the vendor side.
    let entries = recalculated;
    if (entries.some(e => e.reference_type === 'vendor_transfer')) {
      try {
        const recs = await pgrestGetRaw(
          `salesman_recoveries?select=id,amount,recovery_date,users!customer_id(full_name,shop_name)&payment_type=eq.vendor_transfer&vendor_id=eq.${id}&status=eq.approved&order=created_at.asc`
        );
        const pool = (recs || []).map(r => ({ ...r, used: false }));
        entries = entries.map(e => {
          if (e.reference_type !== 'vendor_transfer') return e;
          const day = (e.created_at || '').slice(0, 10);
          const sameAmount = pool.filter(r => !r.used && Number(r.amount) === Number(e.amount));
          const match = sameAmount.find(r => (r.recovery_date || '').slice(0, 10) === day)
            || (sameAmount.length === 1 ? sameAmount[0] : null);
          if (!match) return e;
          match.used = true;
          const who = match.users?.shop_name || match.users?.full_name;
          if (!who || (e.description || '').includes(who)) return e;
          return { ...e, description: `${e.description} — from ${who}` };
        });
        // Older Sukkur transfers were also keyed in as a plain vendor "Payment" line;
        // a still-unmatched transfer of the same amount on the same day names it.
        entries = entries.map(e => {
          if (e.reference_type !== 'payment' || e.entry_type !== 'credit' || / — from /.test(e.description || '')) return e;
          const day = (e.created_at || '').slice(0, 10);
          const match = pool.find(r => !r.used && Number(r.amount) === Number(e.amount) && (r.recovery_date || '').slice(0, 10) === day);
          if (!match) return e;
          match.used = true;
          const who = match.users?.shop_name || match.users?.full_name;
          return who ? { ...e, description: `${e.description} — from ${who}` } : e;
        });
      } catch (_) { /* vendor_id column or join unavailable — leave descriptions as stored */ }
    }

    // A payment made with a customer's cheque ("Cheque#10910434" in the text):
    // name that customer (and the salesman who collected it) on the vendor line too.
    const chqNo = (t) => (String(t || '').match(/cheque\s*#[\s#]*([A-Za-z0-9-]+)/i) || [])[1] || null;
    const chqLines = entries.filter(e => e.entry_type === 'credit' && chqNo(e.description) && !/ — from /.test(e.description || ''));
    if (chqLines.length) {
      try {
        const nums = [...new Set(chqLines.map(e => chqNo(e.description)))];
        const sup = (await pgrestGet('suppliers', { select: 'company_id', id: `eq.${id}` }))?.[0];
        const recs = await pgrestGetRaw(
          `salesman_recoveries?select=cheque_number,users!customer_id(full_name,shop_name),salesmen(full_name)&status=eq.approved&cheque_number=in.(${nums.map(n => `"${n}"`).join(',')})${sup?.company_id ? `&company_id=eq.${sup.company_id}` : ''}`
        );
        const byNo = new Map((recs || []).map(r => [String(r.cheque_number), r]));
        entries = entries.map(e => {
          if (!chqLines.includes(e)) return e;
          const r = byNo.get(chqNo(e.description));
          const who = r?.users?.shop_name || r?.users?.full_name;
          if (!who) return e;
          return { ...e, description: `${e.description} — from ${who}${r.salesmen?.full_name ? ` (by ${r.salesmen.full_name})` : ''}` };
        });
      } catch (_) { /* leave descriptions as stored */ }
    }

    // Return in reverse-chronological order for display
    return success(res, { entries: entries.reverse(), currentBalance });
  } catch (err) { return error(res, err.message); }
};

// POST /api/v1/suppliers/:id/ledger/adjustment
const adjustSupplierLedger = async (req, res) => {
  try {
    const { id } = req.params;
    const { entry_type, amount, description, reference_type: refType, receipt_url, payment_method, payment_date, bank_account_id } = req.body;
    if (!entry_type || !amount || !description)
      return error(res, 'entry_type, amount, description are required', 400);
    if (!['debit', 'credit'].includes(entry_type))
      return error(res, 'entry_type must be debit or credit', 400);
    if (isNaN(Number(amount)) || Number(amount) <= 0)
      return error(res, 'amount must be a positive number', 400);

    const suppliers = await pgrestGet('suppliers', { select: 'id,company_id,name', id: `eq.${id}` });
    const supplier = suppliers?.[0];
    if (!supplier) return error(res, 'Supplier not found', 404);
    if (req.user.role !== 'super_admin' && supplier.company_id !== req.user.company_id)
      return error(res, 'Access denied', 403);

    let last;
    try {
      last = await pgrestGet('supplier_ledger_entries', {
        select: 'running_balance',
        supplier_id: `eq.${id}`,
        order: 'created_at.desc',
        limit: '1',
      });
    } catch (e) {
      return error(res, 'Supplier ledger table not set up yet — run phase77_supplier_ledger.sql in Supabase', 500);
    }
    const prevBalance = Number(last?.[0]?.running_balance) || 0;
    const newBalance = entry_type === 'debit'
      ? prevBalance + Number(amount)
      : prevBalance - Number(amount);

    const entryCreatedAt = payment_date ? new Date(payment_date).toISOString() : undefined;
    const baseEntry = {
      company_id:      supplier.company_id,
      supplier_id:     id,
      entry_type,
      amount:          Number(amount),
      running_balance: newBalance,
      description,
      reference_type:  refType || 'adjustment',
      created_by:      req.user.id,
      ...(entryCreatedAt ? { created_at: entryCreatedAt } : {}),
    };
    let data;
    try {
      [data] = await pgrestPost('supplier_ledger_entries', { ...baseEntry, receipt_url: receipt_url || null });
    } catch (e) {
      // receipt_url column may not exist yet — retry without it
      [data] = await pgrestPost('supplier_ledger_entries', baseEntry);
    }

    // Recalculate all stored running_balance values so the next insert reads a correct base
    try { await recalcSupplierLedger(id); } catch (_) {}

    // Create expense when admin records a payment to supplier
    if (entry_type === 'credit' && (refType || 'adjustment') === 'payment') {
      const expDate = payment_date || new Date().toISOString().split('T')[0];
      const expMethod = payment_method === 'bank' ? 'bank' : payment_method === 'cheque' ? 'bank' : 'cash';
      const expenseBase = {
        company_id:   supplier.company_id,
        category:     'Vendor Payment',
        amount:       Number(amount),
        description:  `Vendor payment to ${supplier.name || 'vendor'} — ${description}`,
        expense_date: expDate,
        method:       expMethod,
        created_by:   req.user.id,
        ...(bank_account_id ? { bank_account_id } : {}),
      };
      // Try with supplier_id first; fall back without if the column doesn't exist yet
      try {
        await pgrestPost('expenses', { ...expenseBase, supplier_id: id });
      } catch (_) {
        try { await pgrestPost('expenses', expenseBase); } catch (_2) { /* non-fatal */ }
      }
    }

    return success(res, data, 'Ledger entry added', 201);
  } catch (err) { return error(res, err.message); }
};

// Helper: recalculate running_balance for all entries (opening_balance first, then created_at asc)
async function recalcRunningBalances(entries) {
  const sorted = [...entries].sort((a, b) => {
    const aOp = a.reference_type === 'opening_balance' ? 0 : 1;
    const bOp = b.reference_type === 'opening_balance' ? 0 : 1;
    if (aOp !== bOp) return aOp - bOp;
    return new Date(a.created_at) - new Date(b.created_at);
  });
  let bal = 0;
  for (const e of sorted) {
    bal = e.entry_type === 'debit' ? bal + Number(e.amount) : bal - Number(e.amount);
    if (Number(e.running_balance) !== bal) {
      await pgrestPatch('supplier_ledger_entries', { id: `eq.${e.id}` }, { running_balance: bal });
    }
  }
}

// DELETE /api/v1/suppliers/:id/ledger/:entryId
const deleteSupplierLedgerEntry = async (req, res) => {
  try {
    const { id: supplierId, entryId } = req.params;
    const suppliers = await pgrestGet('suppliers', { select: 'id,company_id', id: `eq.${supplierId}` });
    const supplier = suppliers?.[0];
    if (!supplier) return error(res, 'Supplier not found', 404);
    if (req.user.role !== 'super_admin' && supplier.company_id !== req.user.company_id)
      return error(res, 'Access denied', 403);

    const allEntries = await pgrestGet('supplier_ledger_entries', {
      select: 'id,entry_type,amount,running_balance,reference_type,created_at',
      supplier_id: `eq.${supplierId}`,
      order: 'created_at.asc',
    });
    const entryToDelete = (allEntries || []).find(e => e.id === entryId);
    await pgrestDelete('supplier_ledger_entries', { id: `eq.${entryId}` });
    const remaining = (allEntries || []).filter((e) => e.id !== entryId);
    await recalcRunningBalances(remaining);

    // A payment / vendor-transfer credit is also an expense (and a vendor transfer
    // is also a Salesman Recovery + customer ledger credit) — remove it everywhere.
    // Matching is strict: same supplier, amount and day — never another vendor's row.
    if (entryToDelete?.entry_type === 'credit' &&
        (entryToDelete?.reference_type === 'payment' || entryToDelete?.reference_type === 'vendor_transfer')) {
      const links = require('../services/vendorPaymentLinks.service');
      const entryDate = (entryToDelete.created_at || '').split('T')[0];
      let rec = null;
      if (entryToDelete.reference_type === 'vendor_transfer') {
        rec = await links.findVendorTransfer({ supplierId, amount: entryToDelete.amount, date: entryDate }).catch(() => null);
        if (!rec) rec = await findLinkedRecovery(supplierId, entryToDelete.amount, entryDate); // date was edited
      }
      try {
        const exp = await links.findVendorExpense({
          companyId: supplier.company_id, supplierId, amount: entryToDelete.amount,
          date: rec?.recovery_date || entryDate, salesmanId: rec?.salesman_id,
        });
        if (exp) await require('../services/deletedRecords.service').deleteExpenses({ id: `eq.${exp.id}` }, { userId: req.user?.id, reason: 'Linked vendor ledger entry deleted' });
      } catch (_) { /* non-fatal */ }
      if (rec) {
        try {
          await links.removeCustomerCredit(rec);
          await links.markRecoveryDeleted(rec, `Vendor ledger entry deleted by ${req.user.full_name || 'admin'}`, req.user.id);
        } catch (_) { /* non-fatal */ }
      }
    }

    return success(res, { deleted: true }, 'Ledger entry deleted');
  } catch (err) { return error(res, err.message); }
};

// PATCH /api/v1/suppliers/:id/ledger/:entryId
// Accepts { amount?, entry_date? } — at least one required.
const updateSupplierLedgerEntry = async (req, res) => {
  try {
    const { id: supplierId, entryId } = req.params;
    const { amount, entry_date } = req.body;
    if (!amount && !entry_date)
      return error(res, 'amount or entry_date is required', 400);
    if (amount && (isNaN(Number(amount)) || Number(amount) <= 0))
      return error(res, 'amount must be a positive number', 400);

    const suppliers = await pgrestGet('suppliers', { select: 'id,company_id,name', id: `eq.${supplierId}` });
    const supplier = suppliers?.[0];
    if (!supplier) return error(res, 'Supplier not found', 404);
    if (req.user.role !== 'super_admin' && supplier.company_id !== req.user.company_id)
      return error(res, 'Access denied', 403);

    const entryRows = await pgrestGet('supplier_ledger_entries', {
      select: 'id,entry_type,amount,reference_type,created_at',
      id: `eq.${entryId}`,
      supplier_id: `eq.${supplierId}`,
    });
    const entry = entryRows?.[0];
    if (!entry) return error(res, 'Ledger entry not found', 404);

    const amountChanged = !!amount && Number(amount) !== Number(entry.amount);
    if (amount && !amountChanged && !entry_date) return error(res, 'The amount is unchanged.', 400);

    // A vendor transfer was made on a customer's behalf (salesman recovery + customer ledger +
    // expense all hang off it), so its amount can't be changed in this one ledger alone —
    // it becomes a request that an admin approves in Pending Approvals.
    let pendingRequest = null;
    if (amountChanged && entry.reference_type === 'vendor_transfer') {
      const dup = await pgrestGet('vendor_amount_change_requests', {
        select: 'id', supplier_ledger_entry_id: `eq.${entryId}`, status: 'eq.pending',
      }).catch((e) => { throw new Error('Amount-change approvals are not set up yet — run phase82_vendor_amount_change_requests.sql in Supabase.'); });
      if (dup?.length) return error(res, 'An amount change for this entry is already waiting for approval.', 409);

      const entryDate = String(entry.created_at || '').slice(0, 10);
      const linked = await findLinkedRecovery(supplierId, entry.amount, entryDate);
      const customer = linked?.users;
      [pendingRequest] = await pgrestPost('vendor_amount_change_requests', {
        company_id: supplier.company_id,
        supplier_id: supplierId,
        supplier_name: supplier.name || null,
        supplier_ledger_entry_id: entryId,
        recovery_id: linked?.id || null,
        customer_id: linked?.customer_id || null,
        customer_name: customer?.shop_name || customer?.full_name || null,
        entry_date: entryDate || null,
        old_amount: Number(entry.amount),
        new_amount: Number(amount),
        requested_by: req.user.id,
        requested_by_name: req.user.full_name || req.user.email || 'Admin',
      });
      try {
        await pgrestPost('notifications', {
          company_id: supplier.company_id,
          recipient_role: 'branch_admin',
          title: 'Vendor amount change — pending approval',
          body: `${req.user.full_name || 'An admin'} asked to change a ${supplier.name || 'vendor'} transfer from PKR ${Number(entry.amount).toLocaleString()} to PKR ${Number(amount).toLocaleString()} — approve in Salesman Recovery → Pending Approvals.`,
          type: 'payment',
          reference_id: pendingRequest?.id || null,
        });
      } catch (_) { /* non-fatal */ }
    }

    const patch = {};
    if (amountChanged && !pendingRequest) patch.amount = Number(amount);
    // (the date is moved below, everywhere — not just on this line)

    if (Object.keys(patch).length) {
      await pgrestPatch('supplier_ledger_entries', { id: `eq.${entryId}` }, patch);

      // A plain (admin-recorded) payment has an expense row that must follow its amount.
      if (patch.amount && entry.entry_type === 'credit') {
        try {
          const day = String(entry.created_at || '').slice(0, 10);
          const base = { select: 'id', company_id: `eq.${supplier.company_id}`, category: 'eq.Vendor Payment', amount: `eq.${Number(entry.amount)}`, expense_date: `eq.${day}`, order: 'created_at.desc', limit: '1' };
          let exp = await pgrestGet('expenses', { ...base, supplier_id: `eq.${supplierId}` }).catch(() => []);
          if (!exp?.[0]) exp = await pgrestGet('expenses', { ...base, description: `ilike.*${supplier.name}*` }).catch(() => []);
          if (exp?.[0]) await pgrestPatch('expenses', { id: `eq.${exp[0].id}` }, { amount: patch.amount });
        } catch (_) { /* expense sync is best-effort */ }
      }

      // Re-fetch after patch so sort order reflects any date change
      const allEntries = await pgrestGet('supplier_ledger_entries', {
        select: 'id,entry_type,amount,running_balance,reference_type,created_at',
        supplier_id: `eq.${supplierId}`,
        order: 'created_at.asc',
      });
      await recalcRunningBalances(allEntries || []);
    }

    // Date change = one entry, one date everywhere: this vendor line, its expense
    // (bank / Direct Transfer / Cash in Hand, Daily Report) and — for a vendor
    // transfer — the salesman recovery and the customer ledger.
    let moved = null;
    if (entry_date && /^\d{4}-\d{2}-\d{2}$/.test(entry_date) && String(entry.created_at || '').slice(0, 10) !== entry_date) {
      const { moveSupplierLedgerEntry } = require('../services/entryDates.service');
      const current = { ...entry, amount: patch.amount != null ? patch.amount : entry.amount };
      moved = await moveSupplierLedgerEntry(supplier, current, entry_date);
      require('../services/activity.service').logActivity({
        action: 'entry_date', user: req.user, companyId: supplier.company_id, customerId: null,
        summary: `${supplier.name} vendor entry PKR ${Number(current.amount).toLocaleString('en-US')} date changed: ${String(entry.created_at).slice(0, 10)} → ${entry_date}`,
        details: { supplier_id: supplierId, entry_id: entryId, from: String(entry.created_at).slice(0, 10), to: entry_date, ...moved },
      });
    }

    if (pendingRequest) {
      return success(res, { pending: true, request_id: pendingRequest.id, moved }, 'Amount change sent for approval');
    }
    return success(res, { updated: true, moved }, 'Ledger entry updated');
  } catch (err) { return error(res, err.message); }
};

// GET /api/v1/suppliers?company_id= — active suppliers for the autocomplete
// on Raw Materials → Purchase, and for the standalone Suppliers panel.
const SELECT_FIELDS = 'id,company_id,name,address,contact_number,categories,is_active,created_at';

const getSuppliers = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const params = {
      select: SELECT_FIELDS,
      is_active: 'eq.true',
      order: 'name.asc',
    };
    if (companyId) params.company_id = `eq.${companyId}`;

    let data;
    try {
      data = await pgrestGet('suppliers', params);
    } catch (e) {
      // address/contact_number/categories are a later addition on top of
      // the original phase21 table — fall back to the plain columns if
      // that part hasn't run yet.
      data = await pgrestGet('suppliers', { ...params, select: 'id,company_id,name,is_active,created_at' });
    }
    return success(res, data);
  } catch (err) {
    // suppliers is a phase21 addition — read as empty rather than
    // breaking the purchase modal/Suppliers panel before it's run.
    return success(res, []);
  }
};

// POST /api/v1/suppliers — manual add (the Suppliers panel's own "Add"
// button). Case-insensitive unique per branch (see phase21's index) —
// re-adding an existing name just returns the existing row instead of
// erroring, since from the admin's point of view that's not a failure.
const createSupplier = async (req, res) => {
  try {
    const { name, company_id, address, contact_number, categories } = req.body;
    if (!name || !name.trim()) return error(res, 'name is required', 400);

    const targetCompanyId = req.user.role === 'branch_admin'
      ? req.user.company_id
      : (company_id || req.user.company_id);

    const existing = await pgrestGet('suppliers', {
      select: 'id,company_id,name,is_active',
      company_id: `eq.${targetCompanyId}`,
      name: `ilike.${name.trim()}`,
    });
    if (existing?.[0]) {
      if (!existing[0].is_active) {
        const reactivated = await pgrestPatch('suppliers', { id: `eq.${existing[0].id}` }, { is_active: true });
        return success(res, reactivated?.[0], 'Supplier reactivated', 201);
      }
      return success(res, existing[0], 'Supplier already exists');
    }

    const baseRow = { company_id: targetCompanyId, name: name.trim(), is_active: true };
    let data;
    try {
      [data] = await pgrestPost('suppliers', {
        ...baseRow,
        address: address || null,
        contact_number: contact_number || null,
        categories: Array.isArray(categories) ? categories : [],
      });
    } catch (e) {
      [data] = await pgrestPost('suppliers', baseRow);
    }
    return success(res, data, 'Supplier added', 201);
  } catch (err) { return error(res, err.message); }
};

// PATCH /api/v1/suppliers/:id — edit name/address/contact_number/categories.
const updateSupplier = async (req, res) => {
  try {
    const { name, address, contact_number, categories } = req.body;
    if (name !== undefined && !name.trim()) return error(res, 'name cannot be empty', 400);

    const filter = { id: `eq.${req.params.id}` };
    if (req.user.role !== 'super_admin') filter.company_id = `eq.${req.user.company_id}`;

    const body = {};
    if (name !== undefined) body.name = name.trim();
    if (address !== undefined) body.address = address || null;
    if (contact_number !== undefined) body.contact_number = contact_number || null;
    if (categories !== undefined) body.categories = Array.isArray(categories) ? categories : [];

    const data = await pgrestPatch('suppliers', filter, body);
    if (!data?.[0]) return error(res, 'Supplier not found', 404);
    return success(res, data[0], 'Supplier updated');
  } catch (err) { return error(res, err.message); }
};

// DELETE /api/v1/suppliers/:id — soft delete, same convention as
// salesmen/drivers/customers.
const deleteSupplier = async (req, res) => {
  try {
    const filter = { id: `eq.${req.params.id}` };
    if (req.user.role !== 'super_admin') filter.company_id = `eq.${req.user.company_id}`;
    const data = await pgrestPatch('suppliers', filter, { is_active: false });
    if (!data?.[0]) return error(res, 'Supplier not found', 404);
    return success(res, { deleted: true }, 'Supplier removed');
  } catch (err) { return error(res, err.message); }
};

// Shared by the purchase endpoint — finds a supplier by name (case
// insensitive) for this company, creating it if it doesn't exist yet, so
// a freely-typed new supplier name lands in the list automatically.
async function findOrCreateSupplier(companyId, name) {
  if (!name || !name.trim()) return null;
  const trimmed = name.trim();

  const existing = await pgrestGet('suppliers', {
    select: 'id,name',
    company_id: `eq.${companyId}`,
    name: `ilike.${trimmed}`,
  });
  if (existing?.[0]) return existing[0];

  const [created] = await pgrestPost('suppliers', {
    company_id: companyId,
    name: trimmed,
    is_active: true,
  });
  return created;
}

module.exports = { getSuppliers, createSupplier, updateSupplier, deleteSupplier, findOrCreateSupplier, getSupplierLedger, adjustSupplierLedger, deleteSupplierLedgerEntry, updateSupplierLedgerEntry };
