const { success, error } = require('../utils/response');
const { resolveCompanyId } = require('../utils/companyScope');
const { pgrestGet, pgrestGetRaw, pgrestPost, pgrestPatch, pgrestDelete } = require('../utils/directQuery');

// ─── "Direct Transfer" pass-through accounts ────────────────────────────────
// Money in a Direct Transfer account went from a customer straight to a vendor:
// it comes IN and goes OUT at once and never sits with us, so the account
// always nets to zero. Only one side of each movement is stored, so the other
// side is added here:
//   • Expense / vendor payment (OUT) → matching IN line just before it
//   • Bank transfer received (IN)   → matching OUT line just after it
//   • Cheque cleared (IN)           → matching OUT line just after it
// A vendor payment made by cheque #N and cheque #N cleared into the same
// account are already the two sides of one movement — neither is mirrored.
// Likewise a vendor transfer (customer → vendor, recorded from the app or by an
// admin) stores both sides itself: the recovery (IN) and its Vendor Payment
// expense (OUT, same amount and date) — neither is mirrored either.
const isDirectTransferAccount = (a) => !!a && /direct\s*transfer/i.test(`${a.account_name || ''} ${a.bank_name || ''}`);
// tolerates typos like "Cheque# #57156295"
const chequeNoFrom = (text) => (String(text || '').match(/cheque\s*#[\s#]*([A-Za-z0-9-]+)/i) || [])[1] || null;
const expenseBankAmount = (e) => (e.method === 'split' ? Number(e.bank_amount || 0) : Number(e.amount || 0));
const directInDescription = (e, payer) => {
  const who = payer?.customer?.shop_name || payer?.customer?.full_name || '';
  return `Direct Transfer In — ${e.description || 'vendor payment'}${who ? ` — from ${who}` : ''}`;
};
const directOutDescription = (src) => `Direct Transfer Out — paid on to vendor (${src})`;

const customerName = (r) => r?.customer?.shop_name || r?.customer?.full_name || '';

// Vendor-transfer recoveries paired with the Vendor Payment expense written for
// them on approval (same account, amount and day; "salesman transfer" ones first).
// → Map(expenseId → recovery). Works for any account, not only Direct Transfer.
function pairVendorTransfers(transfers = [], expenses = []) {
  const pairs = new Map();
  const used = new Set();
  const candidates = (expenses || [])
    .filter((e) => e.category === 'Vendor Payment')
    .sort((a, b) => Number(/salesman transfer/i.test(b.description || '')) - Number(/salesman transfer/i.test(a.description || '')));
  const vts = (transfers || [])
    .filter((t) => t.payment_type === 'vendor_transfer')
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  for (const t of vts) {
    const day = String(t.recovery_date || t.created_at || '').slice(0, 10);
    const e = candidates.find((x) => !used.has(x.id)
      && expenseBankAmount(x) === Number(t.amount || 0)
      && String(x.expense_date || '').slice(0, 10) === day
      && (!x.supplier_id || !t.vendor_id || x.supplier_id === t.vendor_id));
    if (e) { used.add(e.id); pairs.set(e.id, t); }
  }
  // A transfer only partly paid to its vendor and the rest spent on something else
  // (e.g. 250,000 in: 33,000 to the vendor + 217,000 rent): its vendor payment that
  // day plus the expenses naming that customer within a week add up to the transfer.
  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const paidIds = new Set([...pairs.values()].map((t) => t.id));
  for (const t of vts) {
    if (paidIds.has(t.id)) continue;
    const day = String(t.recovery_date || t.created_at || '').slice(0, 10);
    const who = norm(t.customer?.shop_name || t.customer?.full_name);
    const within = (d) => { const x = String(d || '').slice(0, 10); return x >= day && (new Date(x) - new Date(day)) <= 7 * 864e5; };
    const group = (expenses || []).filter((x) => !used.has(x.id) && !pairs.has(x.id) && (
      (x.category === 'Vendor Payment' && t.vendor_id && x.supplier_id === t.vendor_id && String(x.expense_date || '').slice(0, 10) === day)
      || (who && norm(x.description).includes(who) && within(x.expense_date))));
    const sum = group.reduce((s, x) => s + expenseBankAmount(x), 0);
    if (group.length > 1 && Math.abs(sum - Number(t.amount || 0)) < 0.01) {
      group.forEach((x) => { used.add(x.id); pairs.set(x.id, t); });
      paidIds.add(t.id);
    }
  }
  return pairs;
}

// Approved vendor transfers of a company (or all, when cid is null) — many do not
// record which bank they went through, so they are matched to their vendor
// payment only to name the paying customer on it.
const VT_SELECT = 'id,amount,recovery_date,created_at,payment_type,vendor_id,customer:users!customer_id(full_name,shop_name),salesman:salesmen!salesman_id(full_name)';
const loadVendorTransfers = (cid) => pgrestGetRaw(
  `salesman_recoveries?select=${VT_SELECT}&payment_type=eq.vendor_transfer&status=eq.approved${cid ? `&company_id=eq.${cid}` : ''}&order=created_at.asc`
).catch(() => []);
// Expense id → paying customer's recovery, using the account's own transfers first.
// A vendor payment made with a customer's cheque (#N in its description) that
// was cleared into the same account names that cheque's customer.
function payerPairs(transfers, vendorTransfers, expenses, cheques = []) {
  const seen = new Set((transfers || []).map((t) => t.id));
  const pairs = pairVendorTransfers([...(transfers || []), ...(vendorTransfers || []).filter((t) => !seen.has(t.id))], expenses);
  const byNo = new Map((cheques || []).filter((c) => c.cheque_number).map((c) => [String(c.cheque_number), c]));
  for (const e of (expenses || [])) {
    if (pairs.has(e.id)) continue;
    const c = byNo.get(chequeNoFrom(e.description) || '');
    if (c) pairs.set(e.id, c);
  }
  return pairs;
}
// Expense line text; a vendor transfer's / cheque's payment also names the paying
// customer and the salesman who handled it. In Cash in Hand (`cash`), a vendor
// transfer is also marked as paid in cash.
function expenseDescription(e, pairs, { cash = false } = {}) {
  const base = `${e.category || 'Expense'}${e.description ? ` — ${e.description}` : ''}`;
  const p = pairs?.get(e.id);
  const who = customerName(p);
  if (!who || base.includes(`from ${who}`)) return base;
  const how = cash && p.payment_type === 'vendor_transfer' ? ' — vendor transfer paid in cash' : '';
  const by = p.salesman?.full_name;
  return `${base}${how} — from ${who}${by ? ` (by ${by})` : ''}`;
}

// A salesman vendor transfer paid in cash: the customer's cash came in and went
// straight out to the vendor, so Cash in Hand shows both sides (IN then OUT) and
// is not reduced by it. Only the OUT (the expense) is stored; the IN is added.
const isCashVendorTransfer = (payer) => payer?.payment_type === 'vendor_transfer';
function cashVendorTransferInText(e, payer) {
  const who = customerName(payer) || 'customer';
  const by = payer?.salesman?.full_name;
  const vendor = (String(e.description || '').match(/Vendor payment to (.+?)(?:\s+—|$)/) || [])[1];
  return `Cash In — vendor transfer from ${who}${by ? ` (by ${by})` : ''}${vendor ? ` for ${vendor.trim()}` : ''}`;
}

// A payment and the cheque / transfer that funded it are one movement: keep the
// IN line first and its OUT line right after it, at the LATER of the two dates (e.g. when the
// cheque actually cleared) so the ledger stays in date order,
// instead of all the day's payments going out before the cheques come in.
// Expense entries carry `payerId` (the funding recovery's id).
function keepPairsTogether(entries) {
  const anchors = new Map(entries.filter((x) => x.type === 'cheque_in' || x.type === 'transfer_in').map((x) => [x.id, x]));
  let i = 0;
  for (const x of entries) {
    if (x.type !== 'expense' || !x.payerId) continue;
    const a = anchors.get(x.payerId);
    if (!a) continue;
    // +1 / +2 (never +0) so a pair never shares a slot with an unrelated line of the same time
    if (a.sortKey != null) {
      // the transfer already has a paying-out line (split transfer): keep it where it is,
      // this one goes after it (or on its own later date)
      x.sortKey = Math.max(a.sortKey + 1 + (i++) * 3, new Date(x.date).getTime());
      continue;
    }
    const k = Math.max(new Date(a.date).getTime(), new Date(x.date).getTime()) + (i++) * 3;
    a.sortKey = k + 1;
    x.sortKey = k + 2;
  }
}
const sortKeyOf = (e) => (e.sortKey != null ? e.sortKey : new Date(e.date).getTime());

// "Entry details" shown when a bank-ledger line is expanded — where the money
// came from (customer, salesman, cheque) or went (vendor), for every account
// type. Adds `details: [[label, value], …]` to each entry from the rows the
// ledger was built from; entries that already have details are left alone.
function attachEntryDetails(entries, { transfers = [], cheques = [], expenses = [], closings = [], cashExpenses = [], payers = new Map(), cashPayers = new Map(), direct = false } = {}) {
  const byId = (rows) => new Map((rows || []).map((r) => [String(r.id), r]));
  const T = byId(transfers), C = byId(cheques), E = byId(expenses), P = byId(closings), X = byId(cashExpenses);
  const who = (r) => r?.customer?.shop_name || r?.customer?.full_name || '';
  const by = (r) => r?.salesman?.full_name || r?.salesmen?.full_name || '';
  // vendor name = text after "Vendor payment to" up to the first dash / "via" / "Ref:" / "("
  const vendorOf = (e) => {
    const rest = (String(e?.description || '').match(/Vendor payment to (.+)$/) || [])[1] || '';
    return rest.split(/\s+[—–-]\s|\s+via\s|\s+Ref:|\s*\(/)[0].trim();
  };
  const day = (d) => String(d || '').slice(0, 10);
  const keep = (pairs) => pairs.filter(([, v]) => v != null && String(v).trim() !== '');
  const customerOrUnknown = (p) => who(p) || 'Not recorded';

  for (const en of entries) {
    if (en.details || en.type === 'opening') continue;
    const id = String(en.id).replace(/^(dout|din|cin|cexp)-/, '');
    let d = null;
    if (en.type === 'transfer_in' && T.has(id)) {
      const r = T.get(id);
      d = keep([['Received from', who(r)], ['Collected by', by(r)], ['Payment', r.payment_type === 'vendor_transfer' ? 'Vendor transfer (bank)' : 'Bank transfer'],
        ['Recovery date', day(r.recovery_date || r.created_at)], ['Note', (r.notes || '').replace(/Bank:\s*[^·]+·?\s*/i, '').trim()]]);
    } else if (en.type === 'cheque_in' && C.has(id)) {
      const c = C.get(id);
      d = keep([['Received from', who(c)], ['Collected by', by(c)], ['Cheque no.', c.cheque_number], ['Cheque bank', c.cheque_bank], ['Cleared on', day(c.cleared_at)]]);
    } else if (en.type === 'direct_out' && (T.has(id) || C.has(id))) {
      const r = T.get(id) || C.get(id);
      d = keep([['Customer money', who(r)], ['Collected by', by(r)], ['Passed on', 'Paid straight to the vendor (Direct Transfer)']]);
    } else if ((en.type === 'direct_in' || en.type === 'expense') && E.has(id)) {
      const e = E.get(id);
      const p = payers.get(e.id) || payers.get(id);
      const isVendor = e.category === 'Vendor Payment';
      d = keep([
        [isVendor ? 'Paid to vendor' : 'Category', isVendor ? vendorOf(e) : e.category],
        // Direct Transfer: a customer paid the vendor — say so even when unrecorded.
        // RHR's own bank: only when a customer really funded it.
        ['Money from customer', p ? customerOrUnknown(p) : (direct && isVendor ? 'Not recorded' : '')],
        ['Collected by', by(p)],
        ['Cheque no.', p?.cheque_number],
        ['Date', day(e.expense_date)],
        ['Description', e.description],
      ]);
    } else if ((en.type === 'cash_vt_in' || String(en.id).startsWith('cexp-')) && X.has(id)) {
      const e = X.get(id);
      const p = cashPayers.get(e.id) || cashPayers.get(id);
      d = keep([
        [e.category === 'Vendor Payment' ? 'Paid to vendor' : 'Category', e.category === 'Vendor Payment' ? vendorOf(e) : e.category],
        ['Money from customer', p ? who(p) : ''],
        ['Collected by', by(p)],
        ['Paid', p ? 'Cash (vendor transfer)' : 'Cash'],
        ['Date', day(e.expense_date)],
        ['Description', e.description],
      ]);
    } else if (en.type === 'petty_cash_in' && P.has(id)) {
      const c = P.get(id);
      d = keep([['Deposited by', by(c)], ['Closing date', day(c.closing_date)], ['Note', c.notes]]);
    }
    if (d && d.length) en.details = d;
  }
}

// → { inForExpense, outForTransfer, outForCheque }: Sets of source row ids to mirror
function directTransferMirrors({ transfers = [], cheques = [], expenses = [] }) {
  // every expense here was paid by a customer directly — not only vendor payments
  const vendorPays = expenses || [];
  const clearedNos = new Set((cheques || []).map((c) => c.cheque_number).filter(Boolean).map(String));
  const paidNos = new Set(vendorPays.map((e) => chequeNoFrom(e.description)).filter(Boolean));
  const pairs = pairVendorTransfers(transfers, expenses);
  const pairedTransferIds = new Set([...pairs.values()].map((t) => t.id));
  return {
    inForExpense: new Set(vendorPays.filter((e) => {
      if (pairs.has(e.id)) return false;
      const no = chequeNoFrom(e.description);
      return !(no && clearedNos.has(no));
    }).map((e) => e.id)),
    outForTransfer: new Set((transfers || []).filter((t) => !pairedTransferIds.has(t.id)).map((t) => t.id)),
    outForCheque: new Set((cheques || []).filter((c) => !(c.cheque_number && paidNos.has(String(c.cheque_number)))).map((c) => c.id)),
  };
}
const NO_MIRRORS = { inForExpense: new Set(), outForTransfer: new Set(), outForCheque: new Set() };

// GET /api/v1/bank/accounts?company_id=
const getBankAccounts = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const params = {
      select: 'id,company_id,account_name,account_number,bank_name,branch_name,is_active,opening_balance,opening_balance_date,created_at',
      is_active: 'eq.true',
      order: 'account_name.asc',
    };
    if (companyId) params.company_id = `eq.${companyId}`;

    const data = await pgrestGet('bank_accounts', params);
    return success(res, data);
  } catch (err) {
    // bank_accounts is a phase18 addition — read as empty rather than
    // breaking the Bank page before that migration has run.
    return success(res, []);
  }
};

// POST /api/v1/bank/accounts
const createBankAccount = async (req, res) => {
  try {
    const { account_name, account_number, bank_name, branch_name, company_id } = req.body;
    if (!account_name || !account_number || !bank_name)
      return error(res, 'account_name, account_number, bank_name are required', 400);

    const targetCompanyId = req.user.role === 'branch_admin'
      ? req.user.company_id
      : (company_id || req.user.company_id);

    const { opening_balance, opening_balance_date } = req.body;

    const [data] = await pgrestPost('bank_accounts', {
      company_id:            targetCompanyId,
      account_name,
      account_number,
      bank_name,
      branch_name:           branch_name || null,
      is_active:             true,
      opening_balance:       Number(opening_balance) || 0,
      opening_balance_date:  opening_balance_date || null,
    });

    return success(res, data, 'Bank account added', 201);
  } catch (err) { return error(res, err.message); }
};

// GET /api/v1/bank/transactions?from=&to=&company_id= — every movement of every
// active account (in = payment, out = expense), straight from the account ledgers.
const getBankTransactions = async (req, res) => {
  try {
    // Every money movement of every account, taken from the SAME ledgers the
    // account cards and ledger views use — so this list always agrees with them.
    // Salesman field cash is not here: it is in no account until deposited
    // (see Cash Closing / Cash Ledger).
    const companyId = resolveCompanyId(req);
    const { from, to } = req.query;
    const accounts = await pgrestGet('bank_accounts', {
      select: 'id,account_name,bank_name,account_number,opening_balance,opening_balance_date,company_id,created_at',
      is_active: 'eq.true',
      ...(companyId ? { company_id: `eq.${companyId}` } : {}),
    });
    const LABEL = {
      transfer_in: 'Bank transfer in', cheque_in: 'Cheque cleared', direct_in: 'Direct Transfer in',
      direct_out: 'Direct Transfer Out', expense: 'Expense', petty_cash_in: 'Cash Deposit (office)',
      cash_deposit_in: 'Cash Deposit', cash_order_in: 'Cash with order', cash_vt_in: 'Vendor transfer (cash) in',
    };
    const ledgers = await Promise.all((accounts || []).map((a) => buildAccountLedger(a).then((en) => [a, en])));
    const rows = [];
    for (const [a, entries] of ledgers) {
      const acct = { account_name: a.account_name, bank_name: a.bank_name, account_number: a.account_number };
      for (const e of entries) {
        if (e.type === 'opening') continue;
        const day = entryDay(e.date);
        if ((from && day < from) || (to && day > to)) continue;
        const isIn = Number(e.debit || 0) > 0;
        rows.push({
          id: `${a.id}-${e.id}`,
          type: isIn ? 'payment' : 'expense',
          entry_type: e.type,
          amount: isIn ? Number(e.debit) : Number(e.credit || 0),
          created_at: day,
          category: LABEL[e.type] || e.type,
          description: e.description || '',
          customer: { full_name: e.description || LABEL[e.type] || '' },
          bank_accounts: acct,
          account_id: a.id,
        });
      }
    }
    rows.sort((x, y) => (x.created_at < y.created_at ? 1 : x.created_at > y.created_at ? -1 : 0));
    return success(res, rows);
  } catch (err) {
    return error(res, err.message);
  }
};

// PATCH /api/v1/bank/accounts/:id
const updateBankAccount = async (req, res) => {
  try {
    const { account_name, account_number, bank_name, branch_name } = req.body;
    if (!account_name || !account_number || !bank_name)
      return error(res, 'account_name, account_number, bank_name are required', 400);

    const filter = { id: `eq.${req.params.id}` };
    if (req.user.role !== 'super_admin') filter.company_id = `eq.${req.user.company_id}`;

    const rows = await pgrestPatch('bank_accounts', filter, {
      account_name,
      account_number,
      bank_name,
      branch_name: branch_name || null,
    });
    if (!rows?.[0]) return error(res, 'Account not found or access denied', 404);
    return success(res, rows[0], 'Account updated');
  } catch (err) { return error(res, err.message); }
};

// PATCH /api/v1/bank/accounts/:id/opening-balance
const updateOpeningBalance = async (req, res) => {
  try {
    const { opening_balance, opening_balance_date } = req.body;
    if (opening_balance === undefined || isNaN(Number(opening_balance)))
      return error(res, 'opening_balance must be a number', 400);

    const filter = { id: `eq.${req.params.id}` };
    if (req.user.role !== 'super_admin') filter.company_id = `eq.${req.user.company_id}`;

    const patch = { opening_balance: Number(opening_balance) };
    if (opening_balance_date) patch.opening_balance_date = opening_balance_date;

    const rows = await pgrestPatch('bank_accounts', filter, patch);
    if (!rows?.[0]) return error(res, 'Account not found or access denied', 404);
    return success(res, rows[0], 'Opening balance updated');
  } catch (err) { return error(res, err.message); }
};

// GET /api/v1/bank/accounts/:id/ledger
// Full chronological ledger for one bank account.
//
// Cash in Hand account (bank_name='Cash'):
//   DEBIT  (IN) : salesman_cash_closings where deposit_to='petty_cash' — salesman
//                 physically brings cash to office and hands it to the cashier
//   CREDIT (OUT): expenses paid in cash (method=cash, no bank_account_id)
//   NOTE: cash collections/recoveries are NOT included — that cash is still
//   with the salesman and hasn't reached the office yet.
//
// Regular bank accounts:
//   DEBIT  (IN) : bank-transfer recoveries + cleared cheques
//   CREDIT (OUT): expenses paid from that account
const getBankLedger = async (req, res) => {
  try {
    const { id } = req.params;

    const rows = await pgrestGet('bank_accounts', {
      select: 'id,account_name,bank_name,account_number,opening_balance,opening_balance_date,company_id,created_at',
      id: `eq.${id}`,
    });
    const account = rows?.[0];
    if (!account) return error(res, 'Bank account not found', 404);
    if (req.user.role !== 'super_admin' && account.company_id !== req.user.company_id)
      return error(res, 'Access denied', 403);

    const entries = await buildAccountLedger(account);
    return success(res, { account, entries });
  } catch (err) { return error(res, err.message); }
};

// "Cash received with order … (cash order)" lines of a branch — written when a
// cash order is delivered (orders.service), linked to the order (reference_id).
async function cashOrderReceipts(companyId) {
  // Salesman Recovery entries of CASH orders (services/cashOrders.service.js)
  const rows = await require('../services/cashOrders.service').cashOrderReceiptsForCompany(companyId);
  return rows.map((r) => ({
    id: r.id,
    amount: r.amount,
    created_at: r.recovery_date,
    description: `Cash order — ${r.users?.shop_name || r.users?.full_name || 'customer'} · ${(r.notes || '').replace(/ — paid in cash.*/, '')}`,
  }));
}

// One account's full ledger (opening, transfers, cheques, expenses, Direct
// Transfer IN/OUT mirrors, petty cash, cash vendor transfers) with running
// balances — the single source for the Bank page AND the Daily Report.
// A salesman can hand his collected cash straight to a bank ("deposit_to = bank").
// The closing only stores the bank as text ("HBL Bank — 00003", "Meezan", "HBL bank"),
// so find the ONE account of that city it names. No / unclear name -> null (not guessed).
const normBank = (t) => String(t || '').toLowerCase().replace(/\bbank\b/g, '').replace(/[^a-z0-9]/g, '');
function accountForBankDeposit(text, cityAccounts) {
  if (!text) return null;
  const [namePart, numPart] = String(text).split('—').map((x) => x.trim());
  const want = normBank(namePart);
  if (!want) return null;
  const pool = (cityAccounts || []).filter((a) => !(a.bank_name === 'Cash' || /cash in hand/i.test(a.account_name || '')));
  let hits = pool.filter((a) => normBank(a.account_name) === want || normBank(a.bank_name) === want);
  if (!hits.length) hits = pool.filter((a) => normBank(a.account_name).startsWith(want) || normBank(a.bank_name).startsWith(want));
  if (hits.length > 1 && numPart) hits = hits.filter((a) => String(a.account_number || '') === numPart);
  return hits.length === 1 ? hits[0] : null;
}

async function buildAccountLedger(account) {
  {
    const id = account.id;
    const isCashInHand = account.bank_name === 'Cash' || account.account_name?.toLowerCase().includes('cash in hand');
    const cid = account.company_id;

    const [transfers, cheques, expenses] = await Promise.all([
      // Bank-transfer recoveries routed to this account (reference_number = account UUID)
      pgrestGetRaw(
        `salesman_recoveries?select=id,amount,recovery_date,created_at,notes,payment_type,customer:users!customer_id(full_name,shop_name),salesman:salesmen!salesman_id(full_name)&payment_method=eq.bank_transfer&status=eq.approved&reference_number=eq.${id}`
      ).catch(() => []),

      // Cheques cleared into this account
      pgrestGetRaw(
        `salesman_recoveries?select=id,amount,cleared_at,cheque_number,cheque_bank,customer:users!customer_id(full_name,shop_name),salesman:salesmen!salesman_id(full_name)&cleared_bank_account_id=eq.${id}&status=eq.approved`
      ).catch(() => []),

      // Expenses paid from this account
      pgrestGetRaw(
        `expenses?select=id,amount,expense_date,category,description,supplier_id,method,bank_amount&bank_account_id=eq.${id}`
      ).catch(() => []),
    ]);

    // Cash in Hand: petty cash closings (IN) + cash expenses (OUT)
    // Cash recoveries are NOT included — they are still with the salesman.
    let pettyCashClosings = [], cashExpenses = [];
    if (isCashInHand) {
      [pettyCashClosings, cashExpenses] = await Promise.all([
        pgrestGetRaw(
          `salesman_cash_closings?select=id,amount,closing_date,notes,salesmen(full_name)&deposit_to=eq.petty_cash&status=eq.approved&company_id=eq.${cid}&order=closing_date.asc`
        ).catch(() => []),

        pgrestGetRaw(
          `expenses?select=id,amount,expense_date,category,description,supplier_id&method=eq.cash&bank_account_id=is.null&company_id=eq.${cid}&order=expense_date.asc`
        ).catch(() => []),
      ]);
    }
    // Regular bank: cash a salesman deposited straight into THIS account.
    let bankDeposits = [];
    if (!isCashInHand) {
      const [closings, cityAccounts] = await Promise.all([
        pgrestGetRaw(`salesman_cash_closings?select=id,amount,closing_date,bank_account,notes,salesmen(full_name)&deposit_to=eq.bank&status=eq.approved&company_id=eq.${cid}&order=closing_date.asc`).catch(() => []),
        pgrestGetRaw(`bank_accounts?select=id,account_name,bank_name,account_number&company_id=eq.${cid}`).catch(() => []),
      ]);
      bankDeposits = (closings || []).filter((c) => accountForBankDeposit(c.bank_account, cityAccounts)?.id === id);
    }

    // Cash in Hand: money received with CASH orders (chosen at dispatch) comes IN
    // to the office cash on the day the order is delivered.
    const cashOrders = isCashInHand ? await cashOrderReceipts(cid) : [];

    const entries = [];
    for (const c of cashOrders) {
      entries.push({ id: `corder-${c.id}`, date: c.created_at, type: 'cash_order_in', description: c.description, debit: Number(c.amount || 0), credit: 0 });
    }

    // Opening balance (always shown as first entry)
    const openingBal = Number(account.opening_balance || 0);
    entries.push({
      id: 'opening',
      date: account.opening_balance_date || account.created_at,
      type: 'opening',
      description: 'Opening Balance',
      debit: openingBal,
      credit: 0,
    });

    const vtPairs = payerPairs(transfers, await loadVendorTransfers(cid), expenses, cheques);
    const mirrors = isDirectTransferAccount(account)
      ? directTransferMirrors({ transfers, cheques, expenses })
      : NO_MIRRORS;

    for (const r of (transfers || [])) {
      const name = r.customer?.shop_name || r.customer?.full_name || '—';
      const note = r.notes ? r.notes.replace(/Bank:\s*[^·]+·?\s*/i, '').trim() : '';
      const date = r.recovery_date || r.created_at;
      entries.push({
        id: r.id,
        date,
        type: 'transfer_in',
        description: `Bank Transfer — ${name}${note ? ` (${note})` : ''}${r.salesman?.full_name ? ` via ${r.salesman.full_name}` : ''}`,
        debit: Number(r.amount || 0),
        credit: 0,
      });
      if (mirrors.outForTransfer.has(r.id)) {
        entries.push({ id: `dout-${r.id}`, date, type: 'direct_out',
          description: directOutDescription(`bank transfer from ${name}`),
          debit: 0, credit: Number(r.amount || 0) });
      }
    }

    for (const c of (cheques || [])) {
      const name = c.customer?.shop_name || c.customer?.full_name || '—';
      entries.push({
        id: c.id,
        date: c.cleared_at,
        type: 'cheque_in',
        description: `Cheque Cleared — ${name}${c.cheque_number ? ` #${c.cheque_number}` : ''}${c.cheque_bank ? ` (${c.cheque_bank})` : ''}`,
        debit: Number(c.amount || 0),
        credit: 0,
      });
      if (mirrors.outForCheque.has(c.id)) {
        entries.push({ id: `dout-${c.id}`, date: c.cleared_at, type: 'direct_out',
          description: directOutDescription(`cheque${c.cheque_number ? ` #${c.cheque_number}` : ''} from ${name}`),
          debit: 0, credit: Number(c.amount || 0) });
      }
    }

    for (const e of (expenses || [])) {
      const amt = expenseBankAmount(e);
      if (mirrors.inForExpense.has(e.id)) {
        entries.push({
          id: `din-${e.id}`,
          date: e.expense_date,
          type: 'direct_in',
          description: directInDescription(e, vtPairs.get(e.id)),
          debit: amt,
          credit: 0,
        });
      }
      entries.push({
        id: e.id,
        date: e.expense_date,
        type: 'expense',
        description: expenseDescription(e, vtPairs),
        debit: 0,
        credit: amt,
        payerId: vtPairs.get(e.id)?.id || null,
      });
    }

    // Cash in Hand only: petty cash closings (salesman gave cash to office) → DEBIT IN
    for (const c of (pettyCashClosings || [])) {
      entries.push({
        id: c.id,
        date: c.closing_date,
        type: 'petty_cash_in',
        description: `Petty Cash — ${c.salesmen?.full_name || 'Salesman'} deposited to office${c.notes ? ` · ${c.notes}` : ''}`,
        debit: Number(c.amount || 0),
        credit: 0,
      });
    }

    // Salesman's cash deposited straight into this bank → DEBIT IN
    for (const c of bankDeposits) {
      entries.push({
        id: `bdep-${c.id}`,
        date: c.closing_date,
        type: 'cash_deposit_in',
        description: `Cash Deposit — ${c.salesmen?.full_name || 'Salesman'} deposited cash to this bank${c.notes ? ` · ${c.notes}` : ''}`,
        debit: Number(c.amount || 0),
        credit: 0,
      });
    }

    // Cash in Hand only: cash expenses (paid from office cash) → CREDIT OUT.
    // A vendor transfer paid in cash names its customer and salesman.
    const cashPayers = cashExpenses?.length ? payerPairs([], await loadVendorTransfers(cid), cashExpenses) : new Map();
    for (const e of (cashExpenses || [])) {
      const payer = cashPayers.get(e.id);
      if (isCashVendorTransfer(payer)) {
        entries.push({
          id: `cin-${e.id}`,
          date: e.expense_date,
          type: 'cash_vt_in',
          description: cashVendorTransferInText(e, payer),
          debit: Number(e.amount || 0),
          credit: 0,
        });
      }
      entries.push({
        id: `cexp-${e.id}`,
        date: e.expense_date,
        type: 'expense',
        description: expenseDescription(e, cashPayers, { cash: true }),
        debit: 0,
        credit: Number(e.amount || 0),
      });
    }

    attachEntryDetails(entries, { transfers, cheques, expenses, closings: pettyCashClosings, cashExpenses, payers: vtPairs, cashPayers, direct: isDirectTransferAccount(account) });
    keepPairsTogether(entries);
    // Sort ascending by date, opening always first
    entries.sort((a, b) => {
      if (a.type === 'opening') return -1;
      if (b.type === 'opening') return 1;
      return sortKeyOf(a) - sortKeyOf(b);
    });

    // Compute running balance
    let running = 0;
    for (const e of entries) {
      running += e.debit - e.credit;
      e.balance = running;
    }

    return entries;
  }
}

// PKT calendar day of a ledger entry date ('YYYY-MM-DD' or a timestamp).
function entryDay(d) {
  const str = String(d || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  const t = new Date(str);
  if (isNaN(t)) return str.slice(0, 10);
  return new Date(t.getTime() + 5 * 3600 * 1000).toISOString().slice(0, 10);
}

// Per account, from its real ledger: money in / out ON `date` and the balance at
// the end of `date` (opening balance always counts). Same numbers as the Bank page.
async function accountBalancesAsOf(accounts, date) {
  return Promise.all((accounts || []).map(async (account) => {
    const entries = await buildAccountLedger(account);
    let balance = 0, dayIn = 0, dayOut = 0;
    for (const e of entries) {
      const day = e.type === 'opening' ? null : entryDay(e.date);
      if (e.type !== 'opening' && day > date) continue;
      balance += e.debit - e.credit;
      if (day === date) { dayIn += e.debit; dayOut += e.credit; }
    }
    return { account, day_debit: dayIn, day_credit: dayOut, balance };
  }));
}

// GET /api/v1/bank/summary
// Lightweight all-time balance snapshot for the Dashboard widget:
// Cash in Hand = opening_balance of Cash account + petty cash closings (IN) − cash expenses (OUT).
// Cash recoveries are NOT counted — that cash is still with the salesman, not in the office.
// Per-bank balance = opening + bank transfers in + cheques cleared in − bank expenses out.
const getBankSummary = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const cf = companyId ? `&company_id=eq.${companyId}` : '';
    const cfObj = companyId ? { company_id: `eq.${companyId}` } : {};

    const [accounts, pettyCashClose, cashExp, allTransfers, allCheques, allBankExp] = await Promise.all([
      pgrestGet('bank_accounts', {
        select: 'id,account_name,bank_name,account_number,opening_balance,opening_balance_date,company_id,created_at',
        is_active: 'eq.true',
        ...cfObj,
        order: 'account_name.asc',
      }).catch(() => []),

      // Petty cash closings only (salesman delivered cash to office) — Cash in Hand IN
      pgrestGet('salesman_cash_closings', {
        select: 'amount',
        deposit_to: 'eq.petty_cash',
        status: 'eq.approved',
        ...cfObj,
      }).catch(() => []),

      // Cash expenses (paid in cash, not from a bank account) — Cash in Hand OUT
      pgrestGet('expenses', {
        select: 'id,amount,expense_date,category,description,supplier_id',
        method: 'eq.cash',
        bank_account_id: 'is.null',
        ...cfObj,
      }).catch(() => []),

      pgrestGet('salesman_recoveries', {
        select: 'id,amount,reference_number,payment_type,recovery_date,created_at',
        payment_method: 'eq.bank_transfer',
        status: 'eq.approved',
        reference_number: 'not.is.null',
        ...cfObj,
      }).catch(() => []),

      pgrestGetRaw(
        `salesman_recoveries?select=id,amount,cleared_bank_account_id,cheque_number&cleared_bank_account_id=not.is.null&status=eq.approved${cf}`
      ).catch(() => []),

      pgrestGet('expenses', {
        select: 'id,amount,bank_account_id,method,bank_amount,category,description,expense_date',
        bank_account_id: 'not.is.null',
        ...cfObj,
      }).catch(() => []),
    ]);

    const inMap = {};
    (allTransfers || []).forEach(r => {
      const id = r.reference_number;
      if (id) inMap[id] = (inMap[id] || 0) + Number(r.amount || 0);
    });
    (allCheques || []).forEach(r => {
      const id = r.cleared_bank_account_id;
      if (id) inMap[id] = (inMap[id] || 0) + Number(r.amount || 0);
    });
    const outMap = {};
    (allBankExp || []).forEach(e => {
      const id = e.bank_account_id;
      const amt = expenseBankAmount(e);
      if (id) outMap[id] = (outMap[id] || 0) + amt;
    });

    // Direct Transfer accounts: add the missing side of every movement (see top of file)
    for (const acct of (accounts || []).filter(isDirectTransferAccount)) {
      const id = acct.id;
      const transfers = (allTransfers || []).filter(r => r.reference_number === id);
      const cheques = (allCheques || []).filter(c => c.cleared_bank_account_id === id);
      const expenses = (allBankExp || []).filter(e => e.bank_account_id === id);
      const m = directTransferMirrors({ transfers, cheques, expenses });
      expenses.forEach(e => { if (m.inForExpense.has(e.id)) inMap[id] = (inMap[id] || 0) + expenseBankAmount(e); });
      transfers.forEach(r => { if (m.outForTransfer.has(r.id)) outMap[id] = (outMap[id] || 0) + Number(r.amount || 0); });
      cheques.forEach(c => { if (m.outForCheque.has(c.id)) outMap[id] = (outMap[id] || 0) + Number(c.amount || 0); });
    }

    const cashAccount = (accounts || []).find(a => a.bank_name === 'Cash' || a.account_name?.toLowerCase().includes('cash in hand'));
    const cashOpening = Number(cashAccount?.opening_balance || 0);
    // Cash vendor transfers also came IN (customer's cash) — same as the ledger
    let cashVtIn = 0;
    if ((cashExp || []).length) {
      const cashPayers = payerPairs([], await loadVendorTransfers(companyId), cashExp);
      (cashExp || []).forEach(e => { if (isCashVendorTransfer(cashPayers.get(e.id))) cashVtIn += Number(e.amount || 0); });
    }
    const cashIn  = (pettyCashClose || []).reduce((s, c) => s + Number(c.amount || 0), 0) + cashVtIn;
    const cashOut = (cashExp        || []).reduce((s, e) => s + Number(e.amount || 0), 0);
    const cashInHand = cashOpening + cashIn - cashOut
      + (cashAccount ? (inMap[cashAccount.id] || 0) : 0)
      - (cashAccount ? (outMap[cashAccount.id] || 0) : 0);

    const accountsWithBalance = (accounts || []).map(a => ({
      id: a.id,
      company_id: a.company_id, // which city — the dashboard opens that city's ledger
      account_name: a.account_name,
      bank_name: a.bank_name,
      account_number: a.account_number,
      current_balance: (a.bank_name === 'Cash' || a.account_name?.toLowerCase().includes('cash in hand'))
        ? cashInHand
        : Number(a.opening_balance || 0) + (inMap[a.id] || 0) - (outMap[a.id] || 0),
    }));

    // Final word: each account's real ledger (same as the Bank page / Daily Report).
    try {
      const real = await Promise.all((accounts || []).map((a) => buildAccountLedger(a).then((en) => (en.length ? en[en.length - 1].balance : Number(a.opening_balance || 0)))));
      accountsWithBalance.forEach((a, i) => { a.current_balance = real[i]; });
    } catch (_) { /* keep the quick figures */ }
    // every city has its own Cash in Hand account: total them (all-cities view)
    const cashRows = accountsWithBalance.filter((a) => a.bank_name === 'Cash' || a.account_name?.toLowerCase().includes('cash in hand'));
    const cashInHandReal = cashRows.length ? cashRows.reduce((t, a) => t + a.current_balance, 0) : cashInHand;

    const totalBank = accountsWithBalance.reduce((s, a) => s + a.current_balance, 0);

    return success(res, {
      cash_in_hand: cashInHandReal,
      accounts: accountsWithBalance,
      total_bank: totalBank,
      grand_total: totalBank, // already includes each city's Cash in Hand account
    });
  } catch (err) { return error(res, err.message); }
};

const CITY_NAMES = {
  '1e5962c6-33a7-460b-913e-9e08db46973a': 'Karachi',
  '09a1fda3-7ac0-406a-8f42-75d973dc3b7e': 'Hyderabad',
  '00f79d89-0d36-4704-8865-fc7bbd662267': 'Sukkur',
};

// GET /api/v1/bank/merged-ledger?bank_name=Meezan+Bank[&company_id=]
// Merges ledger entries from ALL accounts sharing the same bank_name across
// all cities (or one city when company_id is given). Each entry carries a
// `branch` field so the UI can show which city it came from.
const getMergedBankLedger = async (req, res) => {
  try {
    const { bank_name } = req.query;
    if (!bank_name) return error(res, 'bank_name is required', 400);

    const companyId = resolveCompanyId(req);
    const acctParams = {
      select: 'id,account_name,bank_name,account_number,opening_balance,opening_balance_date,company_id,created_at',
      is_active: 'eq.true',
      bank_name: `ilike.${bank_name}`,
    };
    if (companyId) acctParams.company_id = `eq.${companyId}`;

    const accounts = await pgrestGet('bank_accounts', acctParams);
    if (!accounts?.length) return success(res, { accounts: [], entries: [], total_balance: 0 });

    if (req.user.role !== 'super_admin') {
      const allowed = accounts.filter(a => a.company_id === req.user.company_id);
      if (!allowed.length) return error(res, 'Access denied', 403);
    }

    const allEntries = [];

    // Each account's entries come from buildAccountLedger — the same ledger the
    // single-account view, account cards and Transactions tab use.
    for (const account of accounts) {
      const branch = CITY_NAMES[account.company_id] || 'Unknown';
      for (const e of await buildAccountLedger(account)) {
        const { balance, ...rest } = e; // eslint-disable-line no-unused-vars
        allEntries.push({
          ...rest,
          id: `${account.id}-${e.id}`,
          branch,
          account_name: account.account_name,
          ...(e.type === 'opening' ? { description: `Opening Balance — ${account.account_name}` } : {}),
        });
      }
    }

    keepPairsTogether(allEntries);
    // Sort: opening entries first (by date), then rest by date ascending
    allEntries.sort((a, b) => {
      if (a.type === 'opening' && b.type !== 'opening') return -1;
      if (b.type === 'opening' && a.type !== 'opening') return 1;
      return sortKeyOf(a) - sortKeyOf(b);
    });

    let running = 0;
    for (const e of allEntries) {
      running += e.debit - e.credit;
      e.balance = running;
    }

    return success(res, { accounts, entries: allEntries, total_balance: running });
  } catch (err) { return error(res, err.message); }
};

// DELETE /api/v1/bank/accounts/:id — hard-deletes the account and all linked transactions
const deleteBankAccount = async (req, res) => {
  try {
    const { id } = req.params;
    const filter = { id: `eq.${id}` };
    if (req.user.role !== 'super_admin') filter.company_id = `eq.${req.user.company_id}`;

    const rows = await pgrestGet('bank_accounts', { ...filter, select: 'id,account_name,company_id' });
    if (!rows?.[0]) return error(res, 'Bank account not found or access denied', 404);

    // Delete all linked data before removing the account itself
    // 1. Bank-transfer recoveries pointing to this account (reference_number stores account UUID)
    try { await pgrestDelete('salesman_recoveries', { reference_number: `eq.${id}` }); } catch (_) {}
    // 2. Cheques that were cleared into this account
    try { await pgrestDelete('salesman_recoveries', { cleared_bank_account_id: `eq.${id}` }); } catch (_) {}
    // 3. Expenses paid from this account
    try { await require('../services/deletedRecords.service').deleteExpenses({ bank_account_id: `eq.${id}` }, { userId: req.user.id, reason: `Bank account "${rows[0].account_name}" deleted` }); } catch (_) {}
    // 4. The account itself
    await pgrestDelete('bank_accounts', { id: `eq.${id}` });

    return success(res, { deleted: true }, 'Bank account and all linked transactions deleted');
  } catch (err) { return error(res, err.message); }
};

// THE single source of every Cash / Bank figure shown anywhere (Bank page,
// dashboard card, balances strip): each active account's own ledger, last balance.
// cash = Cash in Hand account(s), bank = every other account, total = both.
async function liveBalances(companyId) {
  const accounts = await pgrestGet('bank_accounts', {
    select: 'id,account_name,bank_name,account_number,opening_balance,opening_balance_date,company_id,created_at',
    is_active: 'eq.true',
    ...(companyId ? { company_id: `eq.${companyId}` } : {}),
  });
  const rows = await Promise.all((accounts || []).map(async (a) => {
    const L = await buildAccountLedger(a);
    return { ...a, current_balance: L.length ? L[L.length - 1].balance : Number(a.opening_balance || 0) };
  }));
  const isCash = (a) => a.bank_name === 'Cash' || /cash in hand/i.test(a.account_name || '');
  const cash = rows.filter(isCash).reduce((s, a) => s + a.current_balance, 0);
  const bank = rows.filter((a) => !isCash(a)).reduce((s, a) => s + a.current_balance, 0);
  return { accounts: rows, cash, bank, total: cash + bank };
}

module.exports = {
  liveBalances,
  accountForBankDeposit, getBankAccounts, createBankAccount, updateBankAccount, deleteBankAccount, getBankTransactions, updateOpeningBalance, getBankLedger, getMergedBankLedger, getBankSummary, buildAccountLedger, accountBalancesAsOf };
