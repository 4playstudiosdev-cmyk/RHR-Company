const svc = require('../services/orders.service');
const { success, error } = require('../utils/response');
const { resolveCompanyId } = require('../utils/companyScope');
const { pgrestGet, pgrestPost, pgrestPatch } = require('../utils/directQuery');
const { MIN_TOTAL_QTY } = require('../utils/orderQtyRules');
const { deleteOrderLedgerEntries, recalcCustomerLedger, syncOrderTotal } = require('../services/orderLedger.service');
const { notifyUser } = require('../services/notify.service');

// Order tracker (activity_log): every attempt — placed or refused — with what was
// ordered, the balance and credit limit at that moment, and how the salesman built
// the cart in the app (cart_log). Runs after the answer is decided; never blocks it.
const { logActivity, describeItems } = require('../services/activity.service');
const { customerBalance } = require('../services/orderLedger.service');
const fmtPKR = (n) => `PKR ${Math.round(Number(n) || 0).toLocaleString('en-US')}`;
function cartLogFrom(body) {
  const log = Array.isArray(body?.cart_log) ? body.cart_log.slice(0, 300) : null;
  return log && log.length ? log : null;
}
function logOrderAttempt(req, { customerId, companyId, order, error: err }) {
  (async () => {
    if (!customerId) return;
    const user = req.user;
    const cartLog = cartLogFrom(req.body);
    const [cust, balance, items] = await Promise.all([
      pgrestGet('users', { select: 'credit_limit,company_id,shop_name,full_name', id: `eq.${customerId}` }).then((r) => r?.[0]).catch(() => null),
      err?.details ? Promise.resolve(err.details.current_balance) : customerBalance(customerId).catch(() => null),
      err?.details?.lines ? Promise.resolve(err.details.lines.map((l) => ({ name: l.product_name, quantity: l.quantity, unit_price: l.unit_price, subtotal: l.subtotal })))
        : order?.id ? pgrestGet('order_items', { select: 'product_name,quantity,unit_price,subtotal', order_id: `eq.${order.id}` })
            .then((r) => (r || []).map((l) => ({ name: l.product_name, quantity: Number(l.quantity), unit_price: Number(l.unit_price), subtotal: Number(l.subtotal) })))
            .catch(() => describeItems(req.body?.items))
        : describeItems(req.body?.items),
    ]);
    const total = err?.details?.total ?? order?.total_amount ?? null;
    const limit = err?.details?.credit_limit ?? (cust?.credit_limit != null ? Number(cust.credit_limit) : null);
    const itemText = (items || []).map((i) => `${i.quantity} × ${i.name}`).join(', ');
    const common = { items, total, balance_before: balance, credit_limit: limit, room_left: limit != null && balance != null ? limit - balance : null, source: req.get('user-agent')?.includes('Dart') ? 'app' : 'web' };
    if (err) {
      await logActivity({
        action: 'order_refused', user, companyId: cust?.company_id, customerId,
        summary: `Order refused — ${itemText}${total != null ? ` (${fmtPKR(total)})` : ''}: ${err.message}`,
        details: { ...common, reason: err.message, code: err.code || null },
      });
    } else {
      await logActivity({
        action: 'order_placed', user, companyId: companyId || cust?.company_id, customerId, orderId: order?.id,
        summary: `Order ${order?.order_number || ''} placed — ${itemText} (${fmtPKR(total)})`,
        details: { ...common, order_number: order?.order_number },
      });
    }
    if (cartLog) {
      await logActivity({
        action: 'cart_changes', user, companyId: cust?.company_id, customerId, orderId: order?.id || null,
        summary: `${cartLog.length} quantity change${cartLog.length === 1 ? '' : 's'} while making ${order?.order_number ? `order ${order.order_number}` : 'the refused order'}`,
        details: { changes: cartLog, order_number: order?.order_number || null, result: err ? 'refused' : 'placed' },
      });
    }
  })().catch(() => {});
}

async function orderSnapshot(orderId) {
  const [o, items] = await Promise.all([
    pgrestGet('orders', { select: 'id,order_number,status,order_date,total_amount,customer_id,company_id', id: `eq.${orderId}` }).then((r) => r?.[0]).catch(() => null),
    pgrestGet('order_items', { select: 'id,product_name,quantity,unit_price', order_id: `eq.${orderId}` }).catch(() => []),
  ]);
  return { order: o, items: items || [] };
}
// "Sunni Star 500 → 200 (−300)", "+ Grout 20", "− Total Tile Bond 50 (removed)"
function itemChanges(before, after) {
  const key = (i) => i.product_name;
  const b = {}; for (const i of before) b[key(i)] = (b[key(i)] || 0) + Number(i.quantity);
  const a = {}; for (const i of after) a[key(i)] = (a[key(i)] || 0) + Number(i.quantity);
  const out = [];
  for (const name of new Set([...Object.keys(b), ...Object.keys(a)])) {
    const from = b[name] || 0, to = a[name] || 0;
    if (from !== to) out.push({ name, from, to, change: to - from });
  }
  return out;
}

const createOrder = async (req, res) => {
  try {
    const { items, notes, delivery_address, customer_id, company_id, order_date } = req.body;
    const user = req.user;

    if (!items || items.length === 0)
      return error(res, 'Order must have at least one item', 400);

    // Customer orders for themselves; salesman orders on behalf of a customer
    const customerId = user.role === 'customer' ? user.id : customer_id;
    if (!customerId) return error(res, 'customer_id is required', 400);

    // A salesman or a driver with sales access orders on a customer's
    // behalf — the customer must be one of their own branch's.
    if (user.role === 'salesman' || user.role === 'driver') {
      const rows = await pgrestGet('users', { select: 'id,company_id', id: `eq.${customerId}`, role: 'eq.customer' });
      if (!rows?.[0] || rows[0].company_id !== user.company_id) return error(res, 'Customer not found', 404);
    }

    // super_admin can create orders for any branch — use the company_id
    // sent by the frontend (CityFilter selection). Falls back to the
    // admin's own branch if not supplied (branch_admin, salesman, etc.)
    const companyId = (user.role === 'super_admin' && company_id) ? company_id : user.company_id;

    const data = await svc.createOrder({
      customerId,
      salesmanId:      user.role === 'salesman' ? user.id : null,
      companyId,
      items,
      notes,
      deliveryAddress: delivery_address,
      createdByRole:   user.role,
      createdById:     user.id,
      orderDate:       order_date || null,
    });
    logOrderAttempt(req, { customerId, companyId, order: data });
    return success(res, data, 'Order placed successfully', 201);
  } catch (err) {
    logOrderAttempt(req, { customerId: req.user.role === 'customer' ? req.user.id : req.body.customer_id, error: err });
    // The apps show a dedicated "already one order in line" popup for this.
    if (err.code === 'ORDER_IN_LINE') {
      return res.status(409).json({ success: false, message: err.message, code: 'ORDER_IN_LINE', errors: null });
    }
    return error(res, err.message, 400);
  }
};

const getOrders = async (req, res) => {
  try {
    const data = await svc.getOrders(req.user, resolveCompanyId(req));
    return success(res, data);
  } catch (err) { return error(res, err.message); }
};

const getOrderById = async (req, res) => {
  try {
    const data = await svc.getOrderById(req.params.id, req.user);
    return success(res, data);
  } catch (err) { return error(res, err.message, 404); }
};

const updateOrderStatus = async (req, res) => {
  console.log('=== UPDATE ORDER STATUS DEBUG ===');
  console.log('Order ID from URL:', req.params.id);
  console.log('Status from body:', req.body.status);
  console.log('User company_id:', req.user.company_id);
  console.log('User role:', req.user.role);
  console.log('User id:', req.user.id);
  console.log('================================');

  try {
    const { status, driver_id, car_number, delivery_address, delivered_bags, returned_bags, delivery_notes, priority, cancellation_reason, payment_mode, dispatch_notes } = req.body;
    if (!status) return error(res, 'status is required', 400);
    if (status === 'cancelled' && !cancellation_reason)
      return error(res, 'A cancellation reason is required', 400);
    const before = await orderSnapshot(req.params.id);
    const data = await svc.updateOrderStatus(req.params.id, req.user.company_id, status, {
      driverId: driver_id,
      carNumber: car_number,
      deliveryAddress: delivery_address,
      deliveredBags: delivered_bags,
      returnedBags: returned_bags,
      deliveryNotes: delivery_notes,
      priority,
      cancellationReason: cancellation_reason,
      paymentMode: payment_mode, // cash / credit chosen at dispatch
      dispatchNotes: dispatch_notes,
    });
    if (before.order && before.order.status !== status) {
      logActivity({
        action: 'order_status', user: req.user, companyId: before.order.company_id, customerId: before.order.customer_id, orderId: req.params.id,
        summary: `Order ${before.order.order_number}: ${before.order.status} → ${status}`,
        details: { order_number: before.order.order_number, from: before.order.status, to: status, cancellation_reason: cancellation_reason || null },
      });
    }
    return success(res, data, `Order status updated to ${status}`);
  } catch (err) {
    console.log('ERROR:', err.message);
    return error(res, err.message, 400);
  }
};

// PATCH /api/v1/orders/:id/driver-status — driver's own "Mark as
// Delivered" / "Cancel" buttons on the order-detail screen. Separate
// from the admin-only updateOrderStatus above (not just a relaxed role
// check on it) so a driver is hard-restricted to their own assigned
// order and to exactly the two terminal statuses they're allowed to set
// — everything else about an order (dispatching it, editing items,
// invoicing) stays admin-only.
const driverUpdateOrderStatus = async (req, res) => {
  try {
    const { status, delivered_bags, returned_bags, delivery_notes, amount_collected } = req.body;
    if (!['delivered', 'undelivered'].includes(status))
      return error(res, 'status must be "delivered" or "undelivered"', 400);

    const orders = await pgrestGet('orders', { select: 'id,driver_id,company_id', id: `eq.${req.params.id}` });
    const order = orders?.[0];
    if (!order) return error(res, 'Order not found', 404);
    if (order.driver_id !== req.user.id)
      return error(res, 'Access denied — this order is not assigned to you', 403);

    const beforeDrv = await orderSnapshot(req.params.id);
    const data = await svc.updateOrderStatus(req.params.id, order.company_id, status, {
      deliveredBags: delivered_bags,
      returnedBags: returned_bags,
      deliveryNotes: delivery_notes,
      amountCollected: amount_collected,
      collectingDriverId: req.user.id,
    });
    logActivity({
      action: 'order_status', user: req.user, companyId: order.company_id, customerId: beforeDrv.order?.customer_id, orderId: req.params.id,
      summary: `Order ${beforeDrv.order?.order_number || ''}: ${beforeDrv.order?.status || '?'} → ${status} (by driver)`,
      details: { order_number: beforeDrv.order?.order_number, from: beforeDrv.order?.status, to: status, amount_collected: amount_collected ?? null, delivered_bags: delivered_bags ?? null, returned_bags: returned_bags ?? null },
    });

    // Best-effort — admin previously had no way to find out a delivery
    // finished (or failed) except by refreshing the Orders page and
    // noticing a status change themselves. 'undelivered' especially
    // needs their attention since it means a customer didn't get their
    // order and someone has to follow up.
    try {
      await pgrestPost('notifications', {
        company_id:     order.company_id,
        recipient_role: 'branch_admin',
        title:          status === 'delivered' ? 'Order Delivered' : 'Order NOT Delivered',
        body:           status === 'delivered'
          ? `${req.user.full_name} delivered order ${data.order_number} — ${delivered_bags ?? 0} bags, ${returned_bags ?? 0} returned.${Number(amount_collected) > 0 ? ` Collected PKR ${Number(amount_collected).toLocaleString()} from customer.` : ''}`
          : `${req.user.full_name} could not deliver order ${data.order_number}.${delivery_notes ? ` Note: ${delivery_notes}` : ''}`,
        type: 'order',
        reference_id: data.id,
      });
    } catch (e) { /* non-fatal */ }

    return success(res, data, `Order marked ${status}`);
  } catch (err) { return error(res, err.message, 400); }
};

function logItemEdit(req, before) {
  (async () => {
    const after = await orderSnapshot(req.params.id);
    const changes = itemChanges(before.items, after.items);
    if (!changes.length && Number(before.order?.total_amount) === Number(after.order?.total_amount)) return;
    const text = changes.map((c) => c.from === 0 ? `+ ${c.name} ${c.to}` : c.to === 0 ? `− ${c.name} ${c.from} (removed)` : `${c.name} ${c.from} → ${c.to} (${c.change > 0 ? '+' : ''}${c.change})`).join(', ');
    await logActivity({
      action: 'order_items', user: req.user, companyId: after.order?.company_id, customerId: after.order?.customer_id, orderId: req.params.id,
      summary: `Order ${after.order?.order_number || ''} edited: ${text || 'prices'} — total ${fmtPKR(before.order?.total_amount)} → ${fmtPKR(after.order?.total_amount)}`,
      details: { order_number: after.order?.order_number, changes, total_from: before.order?.total_amount, total_to: after.order?.total_amount },
    });
  })().catch(() => {});
}

const updateOrderItems = async (req, res) => {
  try {
    const { items, removed_ids, added_items } = req.body;
    const before = await orderSnapshot(req.params.id);
    const data = await svc.updateOrderItems(
      req.params.id,
      req.user.role === 'super_admin' ? null : req.user.company_id,
      { items: items || [], removedIds: removed_ids || [], addedItems: added_items || [] }
    );
    logItemEdit(req, before);
    return success(res, data, 'Order updated');
  } catch (err) { return error(res, err.message, 400); }
};

// PATCH /api/v1/orders/:id/customer-items — customer edits their own
// order's items, but only while it's still 'pending' (not yet confirmed
// by admin) — matches the "edit until confirmed" window shown as an
// Edit button on My Orders / order detail. No ledger adjustment needed
// here since a pending order was never debited in the first place (see
// orders.service.js's updateOrderStatus — the debit only happens at the
// 'confirmed' transition).
const customerUpdateOrderItems = async (req, res) => {
  try {
    const { items, removed_ids, added_items } = req.body;
    const orders = await pgrestGet('orders', { select: 'id,status,customer_id,company_id', id: `eq.${req.params.id}` });
    const order = orders?.[0];
    if (!order) return error(res, 'Order not found', 404);
    if (order.customer_id !== req.user.id) return error(res, 'Access denied', 403);
    if (order.status !== 'pending') return error(res, 'This order can no longer be edited', 400);

    // The whole order must still add up to the minimum total quantity after
    // this edit (see utils/orderQtyRules.js).
    const current = await pgrestGet('order_items', { select: 'id,quantity', order_id: `eq.${req.params.id}` });
    const qty = Object.fromEntries((current || []).map((it) => [it.id, Number(it.quantity)]));
    for (const id of removed_ids || []) delete qty[id];
    for (const it of items || []) if (it.item_id in qty && it.quantity != null) qty[it.item_id] = Number(it.quantity);
    const total = Object.values(qty).reduce((a, b) => a + b, 0)
      + (added_items || []).reduce((a, it) => a + (Number(it.quantity) || 0), 0);
    if (total < MIN_TOTAL_QTY) return error(res, `An order must keep at least one item.`, 400);

    const beforeCust = await orderSnapshot(req.params.id);
    const data = await svc.updateOrderItems(
      req.params.id,
      order.company_id,
      { items: items || [], removedIds: removed_ids || [], addedItems: added_items || [] }
    );
    logItemEdit(req, beforeCust);
    return success(res, data, 'Order updated');
  } catch (err) { return error(res, err.message, 400); }
};

const markInvoiceGenerated = async (req, res) => {
  try {
    const { with_tax, conveyance } = req.body;
    const data = await svc.markInvoiceGenerated(
      req.params.id,
      req.user.role === 'super_admin' ? null : req.user.company_id,
      { withTax: with_tax, conveyance }
    );
    return success(res, data);
  } catch (err) { return error(res, err.message); }
};

// DELETE /api/v1/orders/:id/invoice — any admin (super_admin or
// branch_admin, the latter restricted to their own branch's orders).
// Doubles as both "delete this order's invoice" (order kept visible,
// just loses its invoice) and "delete this order outright" (no invoice
// existed yet) — either way the order gets invoice_deleted_at set, which
// is what hides it from every normal Orders tab and surfaces it only
// under Deleted Invoices / the Deleted Items page. invoice_url/the
// Storage-backed generateInvoice flow in invoice.service.js is a
// separate, unused-by-the-desktop-UI mechanism, but is cleared too here
// for consistency since the schema carries both. A full snapshot is
// archived to deleted_invoices (sql/phase40) before any of this happens.
const deleteInvoice = async (req, res) => {
  try {
    const orders = await pgrestGet('orders', {
      select: '*,users:customer_id(full_name,shop_name)',
      id: `eq.${req.params.id}`,
    });
    const order = orders?.[0];
    if (!order) return error(res, 'Order not found', 404);

    if (req.user.role === 'branch_admin' && order.company_id !== req.user.company_id) {
      return error(res, 'Access denied — this order belongs to a different branch', 403);
    }
    // a double click must not archive (and reverse) the same invoice twice
    if (order.invoice_deleted_at) return error(res, `Order ${order.order_number} is already deleted.`, 400);

    // deleted_invoices first (fails immediately if phase40 hasn't run) —
    // so a request that errors out never silently wipes the invoice with
    // no record of it. company_id (phase42) is what lets branch_admin's
    // view of this list be scoped to their own branch — fall back to the
    // plain row if that migration hasn't run yet.
    const deletedInvoiceRow = {
      original_order_id: order.id,
      order_number: order.order_number,
      customer_name: order.users?.shop_name || order.users?.full_name || 'Unknown',
      total_amount: order.total_amount,
      invoice_url: order.invoice_url || null,
      deleted_by: req.user.id,
      reason: req.body?.reason || null,
      original_data: order,
    };
    try {
      await pgrestPost('deleted_invoices', { ...deletedInvoiceRow, company_id: order.company_id });
    } catch (e) {
      await pgrestPost('deleted_invoices', deletedInvoiceRow);
    }

    // invoice_deleted_at (phase41) is what the frontend actually keys off
    // to show a locked "Deleted" status instead of letting "Create
    // Invoice" reappear right after deletion — invoice_with_tax/
    // invoice_conveyance are an older, phase28 addition. Both fall back
    // progressively if their migration hasn't run yet on this environment.
    const deletedAt = new Date().toISOString();
    try {
      await pgrestPatch('orders', { id: `eq.${order.id}` }, {
        invoice_url: null,
        invoice_generated_at: null,
        invoice_with_tax: false,
        invoice_conveyance: 0,
        invoice_deleted_at: deletedAt,
      });
    } catch (e) {
      try {
        await pgrestPatch('orders', { id: `eq.${order.id}` }, {
          invoice_url: null,
          invoice_generated_at: null,
          invoice_deleted_at: deletedAt,
        });
      } catch (e2) {
        await pgrestPatch('orders', { id: `eq.${order.id}` }, {
          invoice_url: null,
          invoice_generated_at: null,
        });
      }
    }

    // A delivered order's goods were taken out of stock — the sale no longer exists, so
    // they go back (recorded in the stock history as 'invoice deleted').
    if (order.status === 'delivered') {
      try {
        const { moveProductStock } = require('../services/productStock.service');
        const items = await pgrestGet('order_items', { select: 'product_id,quantity', order_id: `eq.${order.id}` });
        for (const it of items || []) {
          if (it.product_id) await moveProductStock({ productId: it.product_id, delta: Number(it.quantity), type: 'invoice_deleted', refType: 'order', refId: order.id, note: `Invoice of order ${order.order_number} deleted — stock returned`, userId: req.user.id });
        }
      } catch (e) { console.error('Stock return on invoice delete failed:', e.message); }
    }

    // A deleted order is no longer owed: hard-delete its ledger entries and recalculate
    // the customer's running balances so no trace of the order remains in the ledger.
    // Skipped automatically when the order was never debited (still pending).
    try {
      const reason = String(req.body?.reason || '').trim().slice(0, 200);
      const reversed = await deleteOrderLedgerEntries(order);
      if (reversed > 0 && order.salesman_id) {
        const who = order.users?.shop_name || order.users?.full_name || 'your customer';
        notifyUser({
          companyId: order.company_id,
          recipientId: order.salesman_id,
          title: 'Order deleted',
          body: `Order ${order.order_number} for ${who} (PKR ${reversed.toLocaleString('en-US')}) was deleted by the office${reason ? `. Reason: ${reason}` : ''}. It no longer counts in the balance or your sales.`,
          type: 'order',
        });
      }
    } catch (e) {
      console.error(`Ledger reversal for deleted order ${order.id} failed:`, e.message);
    }

    const hadInvoice = !!(order.invoice_generated_at || order.invoice_url);
    return success(res, { deleted: true }, hadInvoice
      ? 'Invoice deleted and moved to Deleted Items'
      : 'Order deleted and moved to Deleted Items');
  } catch (err) { return error(res, err.message); }
};

// GET /api/v1/orders/deleted-invoices — any admin. branch_admin only
// ever sees their own branch's deleted orders/invoices; super_admin sees
// every branch (or one, via ?company_id=, same convention as every other
// list endpoint — see utils/companyScope.js).
const getDeletedInvoices = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    // No FK embed here: the migrated project has no deleted_invoices →
    // users foreign key, so `users!deleted_by(...)` fails with PGRST200.
    // Names are looked up separately below.
    const params = {
      select: '*',
      order: 'deleted_at.desc',
    };
    // rows archived before company_id existed carry the city inside original_data
    if (companyId) params.or = `(company_id.eq.${companyId},and(company_id.is.null,original_data->>company_id.eq.${companyId}))`;
    // company_id is a phase42 addition — fall back to the unscoped list
    // if it hasn't run yet (branch_admin would briefly see every branch's
    // rows until the migration runs, same graceful-degrade pattern used
    // everywhere else for a not-yet-migrated column).
    let data;
    try {
      data = await pgrestGet('deleted_invoices', params);
    } catch (e) {
      const { or, ...fallbackParams } = params;
      data = await pgrestGet('deleted_invoices', fallbackParams);
    }
    data = data || [];
    const userIds = [...new Set(data.map((r) => r.deleted_by).filter(Boolean))];
    if (userIds.length) {
      try {
        const users = await pgrestGet('users', { select: 'id,full_name', id: `in.(${userIds.join(',')})` });
        const nameById = new Map((users || []).map((u) => [u.id, u.full_name]));
        data = data.map((r) => ({
          ...r,
          deleted_by_user: r.deleted_by && nameById.has(r.deleted_by) ? { full_name: nameById.get(r.deleted_by) } : null,
        }));
      } catch (_) { /* names are optional — list still shows */ }
    }
    return success(res, data);
  } catch (err) { return error(res, err.message); }
};

// PATCH /api/v1/orders/:id/priority — a salesman flags their own
// customer's order as needing urgent delivery (admin/branch_admin can
// too). Separate from updateOrderStatus (admin-only, full status
// transitions) since this is a narrower, salesman-reachable action that
// only ever touches the priority flag — never status, stock, or ledger.
const setOrderPriority = async (req, res) => {
  try {
    const { priority } = req.body;
    if (!['urgent', 'normal'].includes(priority))
      return error(res, "priority must be 'urgent' or 'normal'", 400);

    const existingRows = await pgrestGet('orders', {
      select: 'id,order_number,company_id,salesman_id,customer_id,status,priority,users!customer_id(full_name,shop_name)',
      id: `eq.${req.params.id}`,
    });
    const order = existingRows?.[0];
    if (!order) return error(res, 'Order not found', 404);

    if (req.user.role === 'salesman' && order.salesman_id !== req.user.id)
      return error(res, 'Access denied', 403);

    // Only meaningful once the order is actually confirmed and moving
    // through fulfillment — a still-'pending' order hasn't been accepted
    // yet, and a delivered/cancelled/undelivered one is already done.
    if (!['confirmed', 'preparing', 'dispatched'].includes(order.status))
      return error(res, `Cannot change priority on a ${order.status} order`, 400);

    const updated = await pgrestPatch('orders', { id: `eq.${req.params.id}` }, { priority });
    if (!updated?.[0]) return error(res, 'Failed to update priority', 400);

    if (priority === 'urgent' && order.priority !== 'urgent') {
      try {
        await pgrestPost('notifications', {
          company_id:     order.company_id,
          recipient_role: 'branch_admin',
          title:          'Urgent Order',
          body:           `Order ${order.order_number} for ${order.users?.shop_name || order.users?.full_name || 'a customer'} was flagged urgent — needs delivery ASAP.`,
          type:           'order_urgent',
          reference_id:   order.id,
        });
      } catch (e) { /* non-fatal */ }
    }

    return success(res, updated[0], 'Priority updated');
  } catch (err) { return error(res, err.message); }
};

// PATCH /api/v1/orders/:id/date — allows back-dating an order
const updateOrderDate = async (req, res) => {
  try {
    const { order_date } = req.body;
    if (!order_date || !/^\d{4}-\d{2}-\d{2}$/.test(order_date))
      return error(res, 'order_date must be YYYY-MM-DD', 400);

    const filter = { id: `eq.${req.params.id}` };
    if (req.user.role !== 'super_admin') filter.company_id = `eq.${req.user.company_id}`;

    const prev = await pgrestGet('orders', { select: 'order_date,order_number,customer_id,company_id', ...filter }).then((r) => r?.[0]).catch(() => null);
    if (!prev) return error(res, 'Order not found or access denied', 404);
    // One entry = one date everywhere: order date (Daily Report sales) + the
    // order's customer ledger line(s).
    const { moveOrderDate } = require('../services/entryDates.service');
    await moveOrderDate(req.params.id, order_date, req.user.role !== 'super_admin' ? { company_id: `eq.${req.user.company_id}` } : {});
    const rows = await pgrestGet('orders', { select: '*', id: `eq.${req.params.id}` });
    if (!rows?.[0]) return error(res, 'Order not found or access denied', 404);
    if (prev && prev.order_date !== order_date) {
      logActivity({
        action: 'order_date', user: req.user, companyId: prev.company_id, customerId: prev.customer_id, orderId: req.params.id,
        summary: `Order ${prev.order_number} date changed: ${prev.order_date || '—'} → ${order_date}`,
        details: { order_number: prev.order_number, from: prev.order_date, to: order_date },
      });
    }
    return success(res, rows[0], 'Order date updated');
  } catch (err) { return error(res, err.message); }
};

// PATCH /api/v1/orders/:id/add-conveyance
// Adds a conveyance charge to an order: updates orders.total_amount and
// merges the amount into the existing order ledger entry instead of creating
// a separate "Conveyance Charge" adjustment entry.
const addConveyance = async (req, res) => {
  try {
    const { conveyance } = req.body;
    const amount = Number(conveyance);
    if (!amount || amount <= 0) return error(res, 'A positive conveyance amount is required', 400);

    const orderId = req.params.id;
    const companyFilter = req.user.role === 'super_admin' ? {} : { company_id: `eq.${req.user.company_id}` };

    const orders = await pgrestGet('orders', { select: 'id,total_amount,customer_id,invoice_conveyance', id: `eq.${orderId}`, ...companyFilter });
    if (!orders?.length) return error(res, 'Order not found', 404);
    const order = orders[0];

    // Conveyance is kept on the order and the total (items + conveyance + tax) is
    // recomputed, so the order's single ledger line can never end up on the tax line.
    await pgrestPatch('orders', { id: `eq.${orderId}` }, { invoice_conveyance: (Number(order.invoice_conveyance) || 0) + amount });
    const charges = await syncOrderTotal(orderId);

    return success(res, { total_amount: charges?.total, charges }, 'Conveyance added to order');
  } catch (err) { return error(res, err.message); }
};

module.exports = {
  createOrder, getOrders, getOrderById, updateOrderStatus, driverUpdateOrderStatus, updateOrderItems, customerUpdateOrderItems, markInvoiceGenerated,
  deleteInvoice, getDeletedInvoices, setOrderPriority, updateOrderDate, addConveyance,
};
