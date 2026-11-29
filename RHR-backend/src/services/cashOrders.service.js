// CASH orders (Cash chosen at dispatch). When delivered, the money received is:
//   • a Salesman Recovery entry (payment_type cash, payment_method 'cash_order',
//     reference_number = the order id) — so it shows in Salesman Recovery, the
//     Daily Report recovery and recovery totals;
//   • ONE customer-ledger credit linked to that recovery ("Cash received with
//     order … (cash order)") — order billed + this received = net 0;
//   • IN to the branch's office Cash in Hand (bank.controller reads these).
// It is NOT the salesman's cash in hand — the money went straight to the office,
// so salesman cash totals skip payment_method 'cash_order'.
const { pgrestGet, pgrestPost, pgrestPatch, pgrestDelete } = require('../utils/directQuery');

const METHOD = 'cash_order';
// "… Dispatch note: deliver after 5 pm [Payment: CASH]" → "deliver after 5 pm"
const dispatchNoteOf = (notes) => (String(notes || '').match(/Dispatch note: ([^[]+)/) || [])[1]?.trim() || '';
const pktToday = () => new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);
const recalc = (customerId) => require('./orderLedger.service').recalcCustomerLedger(customerId).catch(() => {});

async function findCashOrderRecovery(orderId) {
  const rows = await pgrestGet('salesman_recoveries', {
    select: 'id,customer_id,amount,recovery_date,status', payment_method: `eq.${METHOD}`, reference_number: `eq.${orderId}`, status: 'neq.deleted',
  }).catch(() => []);
  return rows?.[0] || null;
}

/** On delivery of a cash order: recovery + one ledger credit. Idempotent. */
async function recordCashOrderReceipt(order, { date } = {}) {
  if (!order?.id || !(Number(order.total_amount) > 0)) return null;
  if (await findCashOrderRecovery(order.id)) return null;
  const day = date || order.order_date || pktToday();
  // The receipt always comes right AFTER the order's own ledger line (billed,
  // then received) — never before it.
  const orderLine = (await pgrestGet('ledger_entries', { select: 'created_at', reference_type: 'eq.order', reference_id: `eq.${order.id}`, order: 'created_at.desc', limit: '1' }).catch(() => []))?.[0];
  const receiptAt = orderLine ? new Date(new Date(orderLine.created_at).getTime() + 1000).toISOString() : new Date().toISOString();
  const [rec] = await pgrestPost('salesman_recoveries', {
    company_id: order.company_id,
    salesman_id: order.salesman_id || null,
    customer_id: order.customer_id,
    amount: Number(order.total_amount),
    payment_type: 'cash',
    payment_method: METHOD,
    reference_number: order.id,
    status: 'approved',
    approved_at: new Date().toISOString(),
    recovery_date: day,
    notes: `Cash order ${order.order_number} — paid in cash with the order (office cash)${dispatchNoteOf(order.notes) ? ` · Note: ${dispatchNoteOf(order.notes)}` : ''}`,
  });
  await pgrestPost('ledger_entries', {
    company_id: order.company_id,
    customer_id: order.customer_id,
    entry_type: 'credit',
    amount: Number(order.total_amount),
    running_balance: 0, // set by the recalc
    description: `Cash received with order ${order.order_number} (cash order)`,
    reference_type: 'recovery',
    reference_id: rec.id,
    created_by: null,
    created_at: receiptAt,
  });
  await recalc(order.customer_id);
  return rec;
}

/** Order deleted: its cash receipt goes too (recovery kept as 'deleted'). */
async function removeCashOrderReceipt(orderId, reason = 'Order deleted') {
  const rec = await findCashOrderRecovery(orderId);
  if (!rec) return false;
  await pgrestDelete('ledger_entries', { reference_id: `eq.${rec.id}` });
  await pgrestPatch('salesman_recoveries', { id: `eq.${rec.id}` }, { status: 'deleted', removed_reason: reason, removed_at: new Date().toISOString() })
    .catch(() => pgrestPatch('salesman_recoveries', { id: `eq.${rec.id}` }, { status: 'deleted' }));
  await recalc(rec.customer_id);
  return true;
}

/** Order date changed: the cash receipt moves with it (one entry = one date). */
async function moveCashOrderDate(orderId, newDate) {
  const rec = await findCashOrderRecovery(orderId);
  if (!rec) return false;
  await pgrestPatch('salesman_recoveries', { id: `eq.${rec.id}` }, { recovery_date: newDate });
  // order line moves to 00:00:00 — the receipt stays just after it
  await pgrestPatch('ledger_entries', { reference_id: `eq.${rec.id}` }, { created_at: `${newDate}T00:00:01.000Z` });
  await recalc(rec.customer_id);
  return true;
}

/** Office Cash in Hand IN entries of a branch. */
async function cashOrderReceiptsForCompany(companyId) {
  if (!companyId) return [];
  const rows = await pgrestGet('salesman_recoveries', {
    select: 'id,amount,recovery_date,notes,reference_number,users!customer_id(full_name,shop_name)',
    payment_method: `eq.${METHOD}`, status: 'eq.approved', company_id: `eq.${companyId}`, order: 'recovery_date.asc',
  }).catch(() => []);
  return rows || [];
}

// PostgREST filter that keeps every recovery EXCEPT cash orders (NULL-safe).
const NOT_CASH_ORDER = '(payment_method.is.null,payment_method.neq.cash_order)';

module.exports = { METHOD, NOT_CASH_ORDER, recordCashOrderReceipt, removeCashOrderReceipt, moveCashOrderDate, cashOrderReceiptsForCompany, findCashOrderRecovery };
