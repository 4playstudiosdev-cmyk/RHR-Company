const { success, error } = require('../utils/response');
const { resolveCompanyId } = require('../utils/companyScope');
const { pgrestGet, pgrestGetRaw, pgrestPost, pgrestPatch, pgrestDelete } = require('../utils/directQuery');

// PostgREST returns at most 1000 rows per request — read every page.
async function pageAll(path) {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const part = await pgrestGetRaw(`${path}&limit=1000&offset=${offset}`);
    out.push(...(part || []));
    if (!part || part.length < 1000) return out;
  }
}

// Pakistan calendar day (UTC+5) — a UTC date is still yesterday before 5 AM
const pkToday = () => new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 10);

const EXPENSE_CATEGORIES = [
  'Fuel', 'Vehicle Maintenance', 'Office Supplies', 'Utilities', 'Rent',
  'Salaries', 'Transport', 'Raw Material Purchase', 'Equipment', 'Vendor Payment', 'Other'
];

// GET /api/v1/expenses?from=&to=&company_id= — a gte/lte range on the
// same column (expense_date) needs two separate query-string entries,
// which a plain {key: value} params object can't express, so this goes
// through pgrestGetRaw with a hand-built query string instead of pgrestGet.
const getExpenses = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const { from, to } = req.query;

    const filters = [];
    if (companyId) filters.push(`company_id=eq.${companyId}`);
    if (from) filters.push(`expense_date=gte.${from}`);
    if (to)   filters.push(`expense_date=lte.${to}`);
    const filterStr = filters.length ? `&${filters.join('&')}` : '';

    // cash_amount/bank_amount (phase46, for a split cash+online purchase
    // as ONE row), supplier_id (phase45), salesman_id/manufacturing_worker_id
    // (phase44), method/bank_account_id (phase24), driver_id (phase25) and
    // vehicle_id/fuel_*/bags_delivered (phase30) are separate additions —
    // fall back a level at a time if any hasn't run yet, same pattern
    // used for the other phase18 bank_account_id columns, so this never
    // breaks mid-migration.
    // receipt_url (phase67) — photo of the bill. Tried first; if the column
    // hasn't been added yet this fails and the older lists below take over.
    // expense_account_id (phase71) — the person/shop the expense was for.
    // employee_id (phase75) — HRM employee the expense is tied to.
    // manufacturing_head_id (phase76) — Manufacturing Head. Tried first.
    //
    // The live database is missing several foreign keys behind these columns
    // (vehicles, manufacturing_workers/heads, expense_accounts, employees) and
    // has TWO keys to bank_accounts, so the embedded selects below fail and the
    // last fallback returned expenses with no person names at all — which broke
    // "By Person". Read the plain ids and attach every name here instead, so it
    // works with or without those keys.
    try {
      const data = await pageAll(
        `expenses?select=id,company_id,category,amount,description,expense_date,method,bank_account_id,driver_id,vehicle_id,fuel_price_per_liter,fuel_liters,bags_delivered,salesman_id,manufacturing_worker_id,manufacturing_head_id,supplier_id,cash_amount,bank_amount,receipt_url,expense_account_id,employee_id,created_at&order=expense_date.desc,id.desc${filterStr}`
      );
      const rows = data || [];
      const RELATIONS = [
        // [id column, embed name, table, columns]
        ['bank_account_id',         'bank_accounts',         'bank_accounts',         'account_name,bank_name'],
        ['driver_id',               'drivers',               'drivers',               'full_name,car_number'],
        ['vehicle_id',              'vehicles',              'vehicles',              'name,plate_number'],
        ['salesman_id',             'salesmen',              'salesmen',              'full_name'],
        ['manufacturing_worker_id', 'manufacturing_workers', 'manufacturing_workers', 'full_name'],
        ['manufacturing_head_id',   'manufacturing_heads',   'manufacturing_heads',   'full_name'],
        ['supplier_id',             'suppliers',             'suppliers',             'name'],
        ['expense_account_id',      'expense_accounts',      'expense_accounts',      'name'],
        ['employee_id',             'employees',             'employees',             'full_name,city'],
      ];
      const maps = await Promise.all(RELATIONS.map(async ([col, , table, cols]) => {
        const ids = [...new Set(rows.map((e) => e[col]).filter(Boolean))];
        const found = [];
        for (let i = 0; i < ids.length; i += 150) {   // keep the URL short
          const part = await pgrestGetRaw(`${table}?select=id,${cols}&id=in.(${ids.slice(i, i + 150).join(',')})`).catch(() => []);
          found.push(...(part || []));
        }
        return Object.fromEntries(found.map(({ id, ...rest }) => [id, rest]));
      }));
      return success(res, rows.map((e) => {
        const out = { ...e };
        RELATIONS.forEach(([col, embed], i) => { out[embed] = e[col] ? maps[i][e[col]] || null : null; });
        return out;
      }));
    } catch (ePlain) { /* a column is missing — fall through to the older selects */ }

    try {
      const data = await pgrestGetRaw(
        `expenses?select=id,company_id,category,amount,description,expense_date,method,bank_account_id,bank_accounts(account_name,bank_name),driver_id,drivers(full_name,car_number),vehicle_id,vehicles(name,plate_number),fuel_price_per_liter,fuel_liters,bags_delivered,salesman_id,salesmen(full_name),manufacturing_worker_id,manufacturing_workers(full_name),manufacturing_head_id,manufacturing_heads(full_name),supplier_id,suppliers(name),cash_amount,bank_amount,receipt_url,expense_account_id,expense_accounts(name),employee_id,employees(full_name,city),created_at&order=expense_date.desc${filterStr}`
      );
      return success(res, data);
    } catch (eHead) { /* manufacturing_head_id / phase76 not added yet */ }

    try {
      const data = await pgrestGetRaw(
        `expenses?select=id,company_id,category,amount,description,expense_date,method,bank_account_id,bank_accounts(account_name,bank_name),driver_id,drivers(full_name,car_number),vehicle_id,vehicles(name,plate_number),fuel_price_per_liter,fuel_liters,bags_delivered,salesman_id,salesmen(full_name),manufacturing_worker_id,manufacturing_workers(full_name),supplier_id,suppliers(name),cash_amount,bank_amount,receipt_url,expense_account_id,expense_accounts(name),employee_id,employees(full_name,city),created_at&order=expense_date.desc${filterStr}`
      );
      return success(res, data);
    } catch (eEmployee) { /* employee_id / phase75 not added yet */ }

    try {
      const data = await pgrestGetRaw(
        `expenses?select=id,company_id,category,amount,description,expense_date,method,bank_account_id,bank_accounts(account_name,bank_name),driver_id,drivers(full_name,car_number),vehicle_id,vehicles(name,plate_number),fuel_price_per_liter,fuel_liters,bags_delivered,salesman_id,salesmen(full_name),manufacturing_worker_id,manufacturing_workers(full_name),supplier_id,suppliers(name),cash_amount,bank_amount,receipt_url,expense_account_id,expense_accounts(name),created_at&order=expense_date.desc${filterStr}`
      );
      return success(res, data);
    } catch (eAccount) { /* expense_accounts / expense_account_id not added yet */ }

    try {
      const data = await pgrestGetRaw(
        `expenses?select=id,company_id,category,amount,description,expense_date,method,bank_account_id,bank_accounts(account_name,bank_name),driver_id,drivers(full_name,car_number),vehicle_id,vehicles(name,plate_number),fuel_price_per_liter,fuel_liters,bags_delivered,salesman_id,salesmen(full_name),manufacturing_worker_id,manufacturing_workers(full_name),supplier_id,suppliers(name),cash_amount,bank_amount,receipt_url,created_at&order=expense_date.desc${filterStr}`
      );
      return success(res, data);
    } catch (eReceipt) { /* receipt_url column not added yet */ }

    try {
      const data = await pgrestGetRaw(
        `expenses?select=id,company_id,category,amount,description,expense_date,method,bank_account_id,bank_accounts(account_name,bank_name),driver_id,drivers(full_name,car_number),vehicle_id,vehicles(name,plate_number),fuel_price_per_liter,fuel_liters,bags_delivered,salesman_id,salesmen(full_name),manufacturing_worker_id,manufacturing_workers(full_name),supplier_id,suppliers(name),cash_amount,bank_amount,created_at&order=expense_date.desc${filterStr}`
      );
      return success(res, data);
    } catch (eSplit) {
    try {
      const data = await pgrestGetRaw(
        `expenses?select=id,company_id,category,amount,description,expense_date,method,bank_account_id,bank_accounts(account_name,bank_name),driver_id,drivers(full_name,car_number),vehicle_id,vehicles(name,plate_number),fuel_price_per_liter,fuel_liters,bags_delivered,salesman_id,salesmen(full_name),manufacturing_worker_id,manufacturing_workers(full_name),supplier_id,suppliers(name),created_at&order=expense_date.desc${filterStr}`
      );
      return success(res, data);
    } catch (eSupplier) {
    try {
      const data = await pgrestGetRaw(
        `expenses?select=id,company_id,category,amount,description,expense_date,method,bank_account_id,bank_accounts(account_name,bank_name),driver_id,drivers(full_name,car_number),vehicle_id,vehicles(name,plate_number),fuel_price_per_liter,fuel_liters,bags_delivered,salesman_id,salesmen(full_name),manufacturing_worker_id,manufacturing_workers(full_name),created_at&order=expense_date.desc${filterStr}`
      );
      return success(res, data);
    } catch (e0) {
    try {
      const data = await pgrestGetRaw(
        `expenses?select=id,company_id,category,amount,description,expense_date,method,bank_account_id,bank_accounts(account_name,bank_name),driver_id,drivers(full_name,car_number),vehicle_id,vehicles(name,plate_number),fuel_price_per_liter,fuel_liters,bags_delivered,created_at&order=expense_date.desc${filterStr}`
      );
      return success(res, data);
    } catch (e) {
      try {
        const data = await pgrestGetRaw(
          `expenses?select=id,company_id,category,amount,description,expense_date,method,bank_account_id,bank_accounts(account_name,bank_name),driver_id,drivers(full_name,car_number),created_at&order=expense_date.desc${filterStr}`
        );
        return success(res, data);
      } catch (e2) {
        try {
          const data = await pgrestGetRaw(
            `expenses?select=id,company_id,category,amount,description,expense_date,method,bank_account_id,bank_accounts(account_name,bank_name),created_at&order=expense_date.desc${filterStr}`
          );
          return success(res, data);
        } catch (e3) {
          const data = await pgrestGetRaw(
            `expenses?select=id,company_id,category,amount,description,expense_date,created_at&order=expense_date.desc${filterStr}`
          );
          return success(res, data);
        }
      }
    }
    }
    }
    }
  } catch (err) { return error(res, err.message); }
};

// Attaches the receipt photo (if one was sent) to the expense that was
// just created, then answers. It's a separate write — receipt_url is a
// phase67 column and the insert above has several older fallbacks — so an
// environment that hasn't added the column yet still records the expense
// and tells the caller the photo wasn't kept, instead of losing it silently.
async function respondCreated(res, expense, receiptUrl) {
  if (!receiptUrl) return success(res, expense, 'Expense recorded', 201);
  try {
    const [withReceipt] = await pgrestPatch('expenses', { id: `eq.${expense.id}` }, { receipt_url: receiptUrl });
    return success(res, withReceipt || { ...expense, receipt_url: receiptUrl }, 'Expense recorded', 201);
  } catch (e) {
    return success(res, { ...expense, receipt_saved: false },
      'Expense recorded, but the photo could not be attached — run sql/phase67_expense_receipt_photo.sql in Supabase first', 201);
  }
}

// POST /api/v1/expenses
const createExpense = async (req, res) => {
  try {
    const {
      category, amount, description, expense_date, company_id, method, bank_account_id, driver_id,
      vehicle_id, fuel_price_per_liter, fuel_liters, bags_delivered,
      salesman_id, manufacturing_worker_id, manufacturing_head_id, supplier_id, cash_amount, bank_amount, receipt_url,
      expense_account_id, employee_id,
    } = req.body;
    if (!category || !amount || Number(amount) <= 0)
      return error(res, 'category and a positive amount are required', 400);
    if (!EXPENSE_CATEGORIES.includes(category))
      return error(res, `category must be one of: ${EXPENSE_CATEGORIES.join(', ')}`, 400);
    if (method === 'bank' && !bank_account_id)
      return error(res, 'bank_account_id is required when method is bank', 400);
    if (method === 'split' && Number(bank_amount) > 0 && !bank_account_id)
      return error(res, 'bank_account_id is required when any amount is paid online', 400);

    const targetCompanyId = req.user.role === 'branch_admin'
      ? req.user.company_id
      : (company_id || req.user.company_id);

    const baseRow = {
      company_id:   targetCompanyId,
      category,
      amount:       Number(amount),
      description:  description || null,
      expense_date: expense_date || pkToday(),
      created_by:   req.user.id,
    };

    const resolvedMethod = method === 'split' ? 'split' : method === 'bank' ? 'bank' : 'cash';

    if (manufacturing_head_id) {
      try {
        const [data] = await pgrestPost('expenses', {
          ...baseRow,
          method: resolvedMethod,
          bank_account_id: resolvedMethod !== 'cash' ? bank_account_id : null,
          driver_id: driver_id || null,
          salesman_id: salesman_id || null,
          manufacturing_worker_id: manufacturing_worker_id || null,
          manufacturing_head_id,
          supplier_id: supplier_id || null,
          expense_account_id: expense_account_id || null,
          employee_id: employee_id || null,
          cash_amount: resolvedMethod === 'split' ? Number(cash_amount) || 0 : null,
          bank_amount: resolvedMethod === 'split' ? Number(bank_amount) || 0 : null,
        });
        return respondCreated(res, data, receipt_url);
      } catch (e) {
        return error(res, 'Could not save this expense for the manufacturing head — run sql/phase76_expense_manufacturing_head.sql in Supabase first. (' + e.message + ')', 400);
      }
    }

    if (employee_id) {
      try {
        const [data] = await pgrestPost('expenses', {
          ...baseRow,
          method: resolvedMethod,
          bank_account_id: resolvedMethod !== 'cash' ? bank_account_id : null,
          driver_id: driver_id || null,
          salesman_id: salesman_id || null,
          manufacturing_worker_id: manufacturing_worker_id || null,
          supplier_id: supplier_id || null,
          expense_account_id: expense_account_id || null,
          employee_id,
          cash_amount: resolvedMethod === 'split' ? Number(cash_amount) || 0 : null,
          bank_amount: resolvedMethod === 'split' ? Number(bank_amount) || 0 : null,
        });
        return respondCreated(res, data, receipt_url);
      } catch (e) {
        return error(res, 'Could not save this expense for the employee — run sql/phase75_expense_hrm_employee.sql in Supabase first. (' + e.message + ')', 400);
      }
    }

    if (expense_account_id) {
      try {
        const [data] = await pgrestPost('expenses', {
          ...baseRow,
          method: resolvedMethod,
          bank_account_id: resolvedMethod !== 'cash' ? bank_account_id : null,
          driver_id: driver_id || null,
          salesman_id: salesman_id || null,
          manufacturing_worker_id: manufacturing_worker_id || null,
          supplier_id: supplier_id || null,
          expense_account_id,
          cash_amount: resolvedMethod === 'split' ? Number(cash_amount) || 0 : null,
          bank_amount: resolvedMethod === 'split' ? Number(bank_amount) || 0 : null,
        });
        return respondCreated(res, data, receipt_url);
      } catch (e) {
        return error(res, 'Could not save this expense for the account — run sql/phase71_expense_accounts.sql in Supabase first. (' + e.message + ')', 400);
      }
    }

    // cash_amount/bank_amount (phase46), supplier_id (phase45),
    // salesman_id/manufacturing_worker_id (phase44), method/bank_account_id
    // (phase24), driver_id (phase25) and vehicle_id/fuel_*/bags_delivered
    // (phase30) are separate additions — fall back a level at a time if
    // any hasn't run yet, mirroring getExpenses above.
    try {
      const [data] = await pgrestPost('expenses', {
        ...baseRow,
        method: resolvedMethod,
        bank_account_id: resolvedMethod !== 'cash' ? bank_account_id : null,
        driver_id: driver_id || null,
        vehicle_id: vehicle_id || null,
        fuel_price_per_liter: fuel_price_per_liter ? Number(fuel_price_per_liter) : null,
        fuel_liters: fuel_liters ? Number(fuel_liters) : null,
        bags_delivered: bags_delivered ? Number(bags_delivered) : null,
        salesman_id: salesman_id || null,
        manufacturing_worker_id: manufacturing_worker_id || null,
        supplier_id: supplier_id || null,
        cash_amount: resolvedMethod === 'split' ? Number(cash_amount) || 0 : null,
        bank_amount: resolvedMethod === 'split' ? Number(bank_amount) || 0 : null,
      });
      return respondCreated(res, data, receipt_url);
    } catch (eSplit) {
    try {
      const [data] = await pgrestPost('expenses', {
        ...baseRow,
        method: method === 'bank' ? 'bank' : 'cash',
        bank_account_id: method === 'bank' ? bank_account_id : null,
        driver_id: driver_id || null,
        vehicle_id: vehicle_id || null,
        fuel_price_per_liter: fuel_price_per_liter ? Number(fuel_price_per_liter) : null,
        fuel_liters: fuel_liters ? Number(fuel_liters) : null,
        bags_delivered: bags_delivered ? Number(bags_delivered) : null,
        salesman_id: salesman_id || null,
        manufacturing_worker_id: manufacturing_worker_id || null,
        supplier_id: supplier_id || null,
      });
      return respondCreated(res, data, receipt_url);
    } catch (eSupplier) {
    try {
      const [data] = await pgrestPost('expenses', {
        ...baseRow,
        method: method === 'bank' ? 'bank' : 'cash',
        bank_account_id: method === 'bank' ? bank_account_id : null,
        driver_id: driver_id || null,
        vehicle_id: vehicle_id || null,
        fuel_price_per_liter: fuel_price_per_liter ? Number(fuel_price_per_liter) : null,
        fuel_liters: fuel_liters ? Number(fuel_liters) : null,
        bags_delivered: bags_delivered ? Number(bags_delivered) : null,
        salesman_id: salesman_id || null,
        manufacturing_worker_id: manufacturing_worker_id || null,
      });
      return respondCreated(res, data, receipt_url);
    } catch (e0) {
    try {
      const [data] = await pgrestPost('expenses', {
        ...baseRow,
        method: method === 'bank' ? 'bank' : 'cash',
        bank_account_id: method === 'bank' ? bank_account_id : null,
        driver_id: driver_id || null,
        vehicle_id: vehicle_id || null,
        fuel_price_per_liter: fuel_price_per_liter ? Number(fuel_price_per_liter) : null,
        fuel_liters: fuel_liters ? Number(fuel_liters) : null,
        bags_delivered: bags_delivered ? Number(bags_delivered) : null,
      });
      return respondCreated(res, data, receipt_url);
    } catch (e) {
      try {
        const [data] = await pgrestPost('expenses', {
          ...baseRow,
          method: method === 'bank' ? 'bank' : 'cash',
          bank_account_id: method === 'bank' ? bank_account_id : null,
          driver_id: driver_id || null,
        });
        return respondCreated(res, data, receipt_url);
      } catch (e2) {
        try {
          const [data] = await pgrestPost('expenses', {
            ...baseRow,
            method: method === 'bank' ? 'bank' : 'cash',
            bank_account_id: method === 'bank' ? bank_account_id : null,
          });
          return respondCreated(res, data, receipt_url);
        } catch (e3) {
          const [data] = await pgrestPost('expenses', baseRow);
          return respondCreated(res, data, receipt_url);
        }
      }
    }
    }
    }
    }
  } catch (err) { return error(res, err.message); }
};

// DELETE /api/v1/expenses/:id
const deleteExpense = async (req, res) => {
  try {
    const filter = { id: `eq.${req.params.id}` };
    if (req.user.role !== 'super_admin') filter.company_id = `eq.${req.user.company_id}`;

    const reason = String(req.body?.reason || req.query?.reason || '').trim();
    const { deleteExpenses } = require('../services/deletedRecords.service');
    const deleted = await deleteExpenses(filter, { userId: req.user.id, reason: reason || null });
    const expense = deleted?.[0];
    if (!expense) return error(res, 'Expense not found or access denied', 404);

    // A vendor payment is also in the vendor ledger (and, for a vendor transfer,
    // in Salesman Recovery + the customer ledger) — remove it there too.
    let cascade = null;
    if (expense.category === 'Vendor Payment' && expense.supplier_id) {
      try {
        const { cascadeDeletedVendorExpense } = require('../services/vendorPaymentLinks.service');
        cascade = await cascadeDeletedVendorExpense(expense, { userId: req.user.id, adminName: req.user.full_name });
      } catch (e) { console.error('[deleteExpense] vendor cascade failed:', e.message); }
    }
    const also = [cascade?.supplierLine && 'vendor ledger', cascade?.recovery && 'customer ledger and salesman recovery'].filter(Boolean);
    return success(res, { deleted: true, cascade }, also.length ? `Expense deleted — also removed from ${also.join(' and ')}` : 'Expense deleted');
  } catch (err) { return error(res, err.message); }
};

// ── Expense accounts (phase71/80): the people / shops expenses are recorded against ──
// GET /api/v1/expenses/accounts?company_id= — active accounts of the branch (empty list if
// phase71 hasn't been run yet, so the picker still works for drivers and salesmen).
const getAccounts = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const params = { select: 'id,company_id,name,opening_balance', is_active: 'eq.true', order: 'name.asc' };
    if (companyId) params.company_id = `eq.${companyId}`;
    const data = await pgrestGet('expense_accounts', params).catch(() => {
      // phase80 not run yet — fall back without opening_balance
      const p2 = { select: 'id,company_id,name', is_active: 'eq.true', order: 'name.asc' };
      if (companyId) p2.company_id = `eq.${companyId}`;
      return pgrestGet('expense_accounts', p2).catch(() => []);
    });
    return success(res, data || []);
  } catch (err) { return error(res, err.message); }
};

// POST /api/v1/expenses/accounts { name, opening_balance?, company_id? }
const createAccount = async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim().slice(0, 200);
    if (name.length < 2) return error(res, 'Account name is required', 400);
    const openingBalance = Number(req.body?.opening_balance || 0);
    const companyId = req.user.role === 'branch_admin'
      ? req.user.company_id
      : (req.body?.company_id || req.user.company_id);
    try {
      const payload = { company_id: companyId, name };
      if (openingBalance) payload.opening_balance = openingBalance;
      const [row] = await pgrestPost('expense_accounts', payload);
      return success(res, row, 'Account added', 201);
    } catch (e) {
      // already there (maybe switched off earlier) -> bring it back / return it
      const existing = await pgrestGet('expense_accounts', { select: 'id,company_id,name,is_active,opening_balance', company_id: `eq.${companyId}`, name: `eq.${name}` }).catch(() => []);
      if (existing?.[0]) {
        if (!existing[0].is_active) await pgrestPatch('expense_accounts', { id: `eq.${existing[0].id}` }, { is_active: true });
        return success(res, { ...existing[0], is_active: true }, 'Account already exists');
      }
      return error(res, 'Could not add the account — run sql/phase71_expense_accounts.sql in Supabase first. (' + e.message + ')', 400);
    }
  } catch (err) { return error(res, err.message); }
};

// DELETE /api/v1/expenses/accounts/:id — switched off, not erased, so old expenses keep their name.
const deleteAccount = async (req, res) => {
  try {
    const filter = { id: `eq.${req.params.id}` };
    if (req.user.role !== 'super_admin') filter.company_id = `eq.${req.user.company_id}`;
    const rows = await pgrestPatch('expense_accounts', filter, { is_active: false });
    if (!rows?.[0]) return error(res, 'Account not found or access denied', 404);
    return success(res, { deleted: true }, 'Account removed');
  } catch (err) { return error(res, err.message); }
};

// ── Expense account payments (phase80) ──
// GET /api/v1/expenses/accounts/:id/payments
const getAccountPayments = async (req, res) => {
  try {
    const { id } = req.params;
    const data = await pgrestGet('expense_account_payments', {
      select: 'id,expense_account_id,company_id,amount,notes,payment_date,created_at',
      expense_account_id: `eq.${id}`,
      order: 'payment_date.asc,created_at.asc',
    }).catch(() => []);
    return success(res, data || []);
  } catch (err) { return error(res, err.message); }
};

// POST /api/v1/expenses/accounts/:id/payments { amount, notes?, payment_date? }
const createAccountPayment = async (req, res) => {
  try {
    const { id } = req.params;
    const amount = Number(req.body?.amount || 0);
    if (!amount || amount <= 0) return error(res, 'Amount must be positive', 400);
    // the payment belongs to the account's own city (an admin may be viewing another city)
    const [acct] = await pgrestGet('expense_accounts', { select: 'id,company_id', id: `eq.${id}` }).catch(() => []);
    if (!acct) return error(res, 'Account not found', 404);
    if (req.user.role !== 'super_admin' && acct.company_id !== req.user.company_id) return error(res, 'Access denied', 403);
    const companyId = acct.company_id;
    const [row] = await pgrestPost('expense_account_payments', {
      expense_account_id: id,
      company_id: companyId,
      amount,
      notes: req.body?.notes || null,
      payment_date: req.body?.payment_date || pkToday(),
    });
    return success(res, row, 'Payment recorded', 201);
  } catch (err) {
    if (err.message?.includes('expense_account_payments')) {
      return error(res, 'Run sql/phase80_expense_account_payments.sql in Supabase first.', 400);
    }
    return error(res, err.message);
  }
};

// DELETE /api/v1/expenses/accounts/payments/:id
const deleteAccountPayment = async (req, res) => {
  try {
    const filter = { id: `eq.${req.params.pid}` };
    if (req.user.role !== 'super_admin') filter.company_id = `eq.${req.user.company_id}`;
    await pgrestDelete('expense_account_payments', filter);
    return success(res, { deleted: true }, 'Payment removed');
  } catch (err) { return error(res, err.message); }
};

module.exports = { getExpenses, createExpense, deleteExpense, getAccounts, createAccount, deleteAccount, getAccountPayments, createAccountPayment, deleteAccountPayment, EXPENSE_CATEGORIES };
