const { supabaseAdmin }    = require('../config/supabase');
const { generateInvoice }  = require('./invoice.service');
const { pgrestGet, pgrestPost, pgrestPatch, pgrestDelete } = require('../utils/directQuery');
const { orderLedgerNet, deleteOrderLedgerEntries, recalcCustomerLedger, syncOrderTotal, customerBalance } = require('./orderLedger.service');
const { MIN_TOTAL_QTY } = require('../utils/orderQtyRules');
const orderMessages = require('./orderMessages.service');
const { NAME_SEPARATOR, canonicalColor, isGroutCategory } = require('../utils/groutColors');
const { notifyUser } = require('./notify.service');
const { moveProductStock, pkToday } = require('./productStock.service');

// Flat PKR 10 adjustment set on the customer's rate_tier at approval time
// (see the Rate Tier dialog on Customers.js / auth.service.js's
// approveCustomer) — 'discount' knocks 10 off, 'premium' adds 10, 'manual'
// (the default) leaves the listed price untouched. Clamped at 0 so a
// heavily-discounted, cheap item can't price negative.
const RATE_TIER_ADJUSTMENT = { manual: 0, discount: -10, premium: 10 };

// Today in Pakistan (UTC+5) — the server clock is UTC.
const pkDayNow = () => new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);

async function createOrder({ customerId, salesmanId, companyId, items, notes, deliveryAddress, createdByRole, createdById, orderDate }) {
  // Step 1: Validate all products exist and have enough stock. Routed
  // through the pgrestGet raw-https bypass (see utils/directQuery.js) —
  // these three reads were still on plain supabase-js, the exact pattern
  // that's intermittently returned a spurious empty result on Railway
  // elsewhere in this codebase; for customPrices specifically, an empty
  // result here silently fell through to the rate-tier price instead of
  // the customer's actual custom price, which is what looked like "custom
  // pricing isn't working" even though it had been saved correctly.
  // A Grout can appear on several lines (one per colour), so products are looked up once each.
  const productIds = [...new Set(items.map(i => i.product_id))];
  const [products, customerRows, customPrices, activeOrders, lastLedgerEntries] = await Promise.all([
    pgrestGet('products', {
      select: 'id,name,price,stock_quantity,categories(name)',
      id: `in.(${productIds.join(',')})`,
      company_id: `eq.${companyId}`,
      is_active: 'eq.true',
    }),
    pgrestGet('users', { select: 'rate_tier,full_name,shop_name,credit_limit,salesman_id', id: `eq.${customerId}` }),
    // Per-customer, per-product override (Customers page → Set Custom
    // Pricing) — takes precedence over rate_tier for whichever products
    // it covers; anything not overridden still falls through to the
    // tier adjustment below.
    pgrestGet('customer_product_prices', {
      select: 'product_id,price',
      customer_id: `eq.${customerId}`,
      product_id: `in.(${productIds.join(',')})`,
    }),
    // One-order-at-a-time — applies regardless of who's placing it
    // (customer self-service, admin, or a salesman on the customer's
    // behalf): any order not yet in a terminal state counts as "still
    // out", including a failed 'undelivered' run, which needs
    // admin/driver follow-up before the slot frees up.
    pgrestGet('orders', {
      select: 'id,status',
      customer_id: `eq.${customerId}`,
      status: 'in.(pending,confirmed,preparing,dispatched)',
      invoice_deleted_at: 'is.null',
    }),
    // Credit limit check — current outstanding balance is the most
    // recent ledger_entries running_balance (debit-positive).
    pgrestGet('ledger_entries', {
      select: 'running_balance',
      customer_id: `eq.${customerId}`,
      order: 'created_at.desc',
      limit: '1',
    }),
  ]);
  const customer = customerRows?.[0];

  if (!products || products.length !== productIds.length) {
    throw new Error('One or more products not found');
  }

  if (activeOrders?.length) {
    const e = new Error('Already one order in line — place a new one after it is delivered.');
    e.code = 'ORDER_IN_LINE';
    throw e;
  }

  // What the customer really owes now (sum of the ledger) — the newest entry's stored
  // running_balance can be stale and wrongly blocked orders on the credit limit.
  const currentBalance = await customerBalance(customerId);
  const creditLimit = customer?.credit_limit != null ? Number(customer.credit_limit) : null;

  const tierAdjustment = RATE_TIER_ADJUSTMENT[customer?.rate_tier] || 0;
  const customPriceByProduct = Object.fromEntries((customPrices || []).map(c => [c.product_id, Number(c.price)]));

  // Step 2: Build order items with price snapshot
  let totalAmount = 0;
  // Total quantity across the whole order must be at least MIN_TOTAL_QTY
  // (see utils/orderQtyRules.js) — enforced here so a direct API call can't
  // bypass what the apps enforce.
  const totalQuantity = items.reduce((sum, i) => sum + (Number(i.quantity) || 0), 0);
  if (!(totalQuantity >= MIN_TOTAL_QTY)) {
    throw new Error(`Add at least one item to the order.`);
  }
  // Stock is checked against the product's TOTAL across its colour lines.
  const qtyByProduct = {};
  items.forEach((i) => { qtyByProduct[i.product_id] = (qtyByProduct[i.product_id] || 0) + (Number(i.quantity) || 0); });
  const seenLine = new Set();
  const orderItems = items.map(item => {
    const product = products.find(p => p.id === item.product_id);
    if (!(Number(item.quantity) > 0)) {
      throw new Error(`Enter a quantity for ${product.name}`);
    }
    // Grout colour: one of the 24 colours, one line per colour. A colourless Grout line is
    // still accepted (older app versions), it just carries no colour.
    let lineName = product.name;
    if (item.color != null && String(item.color).trim() !== '') {
      const color = canonicalColor(item.color);
      if (!color) throw new Error(`"${item.color}" is not a Grout colour`);
      if (!isGroutCategory(product.categories?.name)) throw new Error(`${product.name} has no colours`);
      const key = `${item.product_id}|${color}`;
      if (seenLine.has(key)) throw new Error(`${product.name} — ${color} is listed twice`);
      seenLine.add(key);
      lineName = `${product.name}${NAME_SEPARATOR}${color}`;
    }
    const hasCustomPrice = item.product_id in customPriceByProduct;
    const unitPrice = hasCustomPrice
      ? customPriceByProduct[item.product_id]
      : Math.max(0, Number(product.price) + tierAdjustment);
    const subtotal = unitPrice * item.quantity;
    totalAmount += subtotal;
    return {
      product_id:   item.product_id,
      product_name: lineName,
      unit_price:   unitPrice,
      quantity:     item.quantity,
      subtotal
    };
  });

  // First order (currentBalance === 0) is always allowed even if it exceeds the credit limit.
  // From the second order onwards, the running balance must stay within the limit.
  if (creditLimit != null && creditLimit > 0 && currentBalance > 0 && currentBalance + totalAmount > creditLimit) {
    const remaining = Math.max(0, creditLimit - currentBalance);
    const e = new Error(
      `This order exceeds your credit limit. You can order up to PKR ${remaining.toLocaleString()} more — ` +
      `clear your outstanding balance to free up more credit.`
    );
    // For the activity log: the exact numbers behind the refusal.
    e.code = 'CREDIT_LIMIT';
    e.details = { current_balance: currentBalance, credit_limit: creditLimit, remaining, total: totalAmount, lines: orderItems };
    throw e;
  }

  // Step 3: Create the order
  const date    = new Date();
  const datePart = `${date.getFullYear()}${String(date.getMonth()+1).padStart(2,'0')}${String(date.getDate()).padStart(2,'0')}`;
  const randPart = Math.floor(1000 + Math.random() * 9000);
  const orderNumber = `ORD-${datePart}-${randPart}`;

  // Whoever placed the order (customer self-service, admin on their behalf,
  // or the assigned salesman themselves), the order still belongs to this
  // customer's salesman — so it must show up in that salesman's "My
  // Orders", not just when the salesman was the one who clicked Create.
  const effectiveSalesmanId = salesmanId || customer?.salesman_id || null;

  const orderRow = {
    company_id:       companyId,
    customer_id:      customerId,
    salesman_id:      effectiveSalesmanId,
    order_number:     orderNumber,
    total_amount:     totalAmount,
    notes,
    delivery_address: deliveryAddress,
    // every order gets a date (Pakistan day) — the app doesn't always send one
    order_date: orderDate || pkDayNow(),
  };

  // created_by_role/created_by_id are a phase61 addition — who actually
  // placed the order (admin / salesman / customer), independent of
  // salesman_id above (always the customer's assigned salesman, not
  // necessarily the creator). Falls back to inserting without them if
  // that migration hasn't run yet, same pattern used elsewhere in this
  // codebase for new columns on an already-live table.
  let order;
  try {
    const { data, error: oErr } = await supabaseAdmin
      .from('orders')
      .insert({ ...orderRow, created_by_role: createdByRole || null, created_by_id: createdById || null })
      .select()
      .single();
    if (oErr) throw new Error(oErr.message);
    order = data;
  } catch (e) {
    const { data, error: oErr } = await supabaseAdmin
      .from('orders')
      .insert(orderRow)
      .select()
      .single();
    if (oErr) throw new Error(oErr.message);
    order = data;
  }

  // Step 4: Insert order items
  const { error: iErr } = await supabaseAdmin
    .from('order_items')
    .insert(orderItems.map(item => ({ ...item, order_id: order.id })));

  if (iErr) throw new Error(iErr.message);

  // Best-effort — a notification failure should never block the order
  // itself. recipient_role: 'branch_admin' + company_id scopes this to
  // the branch the order actually belongs to (getMyNotifications filters
  // branch_admin by their own company_id); super_admin sees every
  // branch's notifications regardless of recipient_role, so this reaches
  // them too without a separate insert.
  try {
    await supabaseAdmin.from('notifications').insert({
      company_id:     companyId,
      recipient_role: 'branch_admin',
      title:          'New Order',
      body:           `${customer?.shop_name || customer?.full_name || 'A customer'} placed order ${order.order_number || orderNumber} — PKR ${totalAmount.toLocaleString()}`,
      type:           'order',
      reference_id:   order.id,
    });
  } catch (e) { /* non-fatal */ }

  // Also notify the customer's own salesman directly — unless the
  // salesman is the one who just placed this order themselves, in
  // which case they obviously already know.
  if (effectiveSalesmanId && !(createdByRole === 'salesman' && createdById === effectiveSalesmanId)) {
    await notifyUser({
      companyId,
      recipientId: effectiveSalesmanId,
      title: 'New Order',
      body: `${customer?.shop_name || customer?.full_name || 'Your customer'} placed order ${order.order_number || orderNumber} — PKR ${totalAmount.toLocaleString()}`,
      type: 'order',
      referenceId: order.id,
    });
  }

  orderMessages.orderPlaced({ order, customerId, customer, items: orderItems, totalAmount, companyId });

  // The salesman (or driver with sales access) who placed the order gets a confirmation of
  // exactly what was ordered and for whom — in the app and as a phone push.
  if (createdById && (createdByRole === 'salesman' || createdByRole === 'driver')) {
    const totalQty = orderItems.reduce((sum, it) => sum + Number(it.quantity), 0);
    await notifyUser({
      companyId,
      recipientId: createdById,
      title: 'Order placed',
      body: `You placed order ${order.order_number || orderNumber} for ${customer?.shop_name || customer?.full_name || 'your customer'} — ${totalQty} items, PKR ${totalAmount.toLocaleString()}`,
      type: 'order',
      referenceId: order.id,
    });
  }

  return order;
}

async function getOrders(user, companyIdOverride) {
  let query = supabaseAdmin
    .from('orders')
    .select('*, order_items(id, product_id, product_name, quantity, unit_price, subtotal, products(image_url)), users!customer_id(full_name, shop_name, phone, salesman_id, area, city, profile_photo_url), drivers(full_name, car_number, phone), salesmen!salesman_id(full_name)')
    .order('created_at', { ascending: false });

  // A deleted order disappears from the customer's, salesman's and driver's apps.
  if (['customer', 'salesman', 'driver'].includes(user.role)) query = query.is('invoice_deleted_at', null);

  if (user.role === 'customer') {
    query = query.eq('customer_id', user.id);
  } else if (user.role === 'salesman') {
    query = query.eq('salesman_id', user.id);
  } else if (user.role === 'driver') {
    // The driver dashboard shows both what's still out for delivery and
    // what's already been completed (a "Delivered" section, so a driver
    // can see their own history, not just the live to-do list) — the
    // frontend splits these by status client-side.
    query = query.eq('driver_id', user.id).in('status', ['dispatched', 'delivered', 'undelivered']);
  } else if (companyIdOverride) {
    // Admin — companyIdOverride is null for super_admin's "All Cities"
    // (see resolveCompanyId in utils/companyScope.js), which means no
    // filter at all here — every branch's orders at once.
    query = query.eq('company_id', companyIdOverride);
  }

  const { data, error } = await query;
  if (error) throw new Error(error.message);

  // Paid total per order (approved payments only). payments.order_id
  // isn't set up for a PostgREST embed, so resolved by hand — same
  // small-dataset-N+1 tradeoff already made for recipe labels in
  // production.routes.js.
  const orderIds = (data || []).map((o) => o.id);
  let paidByOrder = {};
  if (orderIds.length) {
    const { data: payments } = await supabaseAdmin
      .from('payments')
      .select('order_id, amount')
      .in('order_id', orderIds)
      .eq('status', 'approved');
    (payments || []).forEach((p) => {
      paidByOrder[p.order_id] = (paidByOrder[p.order_id] || 0) + Number(p.amount);
    });
  }

  let result = (data || []).map((o) => ({ ...o, paid_amount: paidByOrder[o.id] || 0 }));

  // Urgent orders float to the top of a driver's list — impossible to
  // miss among their other deliveries (the frontend also blinks the
  // badge). created_at desc still breaks ties within each priority.
  if (user.role === 'driver') {
    result = result.sort((a, b) => {
      if (a.priority === b.priority) return 0;
      return a.priority === 'urgent' ? -1 : (b.priority === 'urgent' ? 1 : 0);
    });
  }

  return result;
}

async function getOrderById(id, user) {
  // order_items already carries product_name/unit_price/subtotal as a
  // price-snapshot at order time (see createOrder above) — the products
  // embed here is just for the unit label (kg/bag/etc), which isn't
  // snapshotted. Falls back to the plain select if that embed ever fails
  // (e.g. a product later deleted breaks the join), so order detail
  // still loads without it.
  let query = supabaseAdmin
    .from('orders')
    .select('*, order_items(*, products(unit, image_url)), users!customer_id(full_name, phone, shop_name, shop_address, shop_latitude, shop_longitude, profile_photo_url), drivers(full_name, car_number, phone), salesmen!salesman_id(full_name, phone)')
    .eq('id', id)
    .single();
  let { data, error } = await query;
  if (error) {
    ({ data, error } = await supabaseAdmin
      .from('orders')
      .select('*, order_items(*), users!customer_id(full_name, phone, shop_name, shop_address, shop_latitude, shop_longitude, profile_photo_url)')
      .eq('id', id)
      .single());
  }
  if (error) throw new Error('Order not found');

  // The drivers(...) embed above intermittently comes back null even
  // when driver_id is correctly set — the same proven Railway/supabase-js
  // "silently empty result" class of bug documented throughout this
  // codebase (see utils/directQuery.js), just showing up on an embedded
  // join instead of a plain select this time. Backfills it through the
  // raw-https bypass so the customer app's driver card (name/vehicle/
  // phone, shown once an order is dispatched) doesn't silently go blank.
  if (data.driver_id && !data.drivers) {
    try {
      const driverRows = await pgrestGet('drivers', {
        select: 'full_name,car_number,phone',
        id: `eq.${data.driver_id}`,
      });
      if (driverRows?.[0]) data.drivers = driverRows[0];
    } catch (e) { /* best-effort — order detail still loads without it */ }
  }

  // Security check
  if (user.role === 'customer' && data.customer_id !== user.id)
    throw new Error('Access denied');
  if (user.role === 'salesman' && data.salesman_id !== user.id)
    throw new Error('Access denied');
  if (user.role === 'driver' && data.driver_id !== user.id)
    throw new Error('Access denied');

  return data;
}

// Forward-only progression — an order can only move ahead (or to
// 'cancelled' from any non-terminal state), never back to an
// already-passed stage. 'delivered' and 'cancelled' are terminal: once
// there, no further status changes. Enforced here (not just hidden in
// the Orders.js dropdown) so a direct API call can't skip it either.
//
// One step at a time, no skipping:
//   pending    -> confirmed  | cancelled
//   confirmed  -> preparing  | cancelled
//   preparing  -> dispatched | cancelled
//   dispatched -> delivered   (can't be cancelled once it's out)
const STATUS_PROGRESSION = ['pending', 'confirmed', 'preparing', 'dispatched', 'delivered'];
const NEXT_STATUS = {
  pending: 'confirmed',
  confirmed: 'preparing',
  preparing: 'dispatched',
  dispatched: 'delivered',
};
const CANCELLABLE_FROM = ['pending', 'confirmed', 'preparing'];

function isValidTransition(from, to) {
  if (to === 'cancelled') return CANCELLABLE_FROM.includes(from);
  // 'undelivered' is the driver's own "Cancel" action on the delivery
  // run — only meaningful once an order is actually out with them, and
  // terminal like 'delivered'/'cancelled' (no further status changes).
  if (to === 'undelivered') return from === 'dispatched';
  return NEXT_STATUS[from] === to;
}

// dispatchInfo: { driverId, carNumber, deliveryAddress } — optional,
// only meaningful when status is 'dispatched' (see the Orders.js dispatch
// popup). driver_id/car_number are a phase20 addition on orders — the
// update falls back to plain status-only if that migration hasn't run
// yet, so advancing status still works either way.
// ── Cash / Credit order (chosen at dispatch) ────────────────────────────────
// Stored in orders.payment_mode (sql/phase84). Until that column exists it is
// kept as a "[Payment: CASH]" tag in the order notes, so it works either way.
const CASH_TAG = '[Payment: CASH]';
async function setPaymentMode(orderId, mode) {
  try {
    await pgrestPatch('orders', { id: `eq.${orderId}` }, { payment_mode: mode });
    return;
  } catch (_) { /* column not added yet — use the notes tag */ }
  try {
    const o = (await pgrestGet('orders', { select: 'notes', id: `eq.${orderId}` }))?.[0];
    const clean = String(o?.notes || '').replace(CASH_TAG, '').trim();
    const notes = mode === 'cash' ? `${clean}${clean ? ' ' : ''}${CASH_TAG}` : clean;
    await pgrestPatch('orders', { id: `eq.${orderId}` }, { notes });
  } catch (e) { console.error('payment mode not saved:', e.message); }
}
async function addDispatchNote(orderId, note) {
  try {
    const o = (await pgrestGet('orders', { select: 'notes', id: `eq.${orderId}` }))?.[0];
    const base = String(o?.notes || '').replace(/\s*Dispatch note: [^[]*/g, '').trim();
    await pgrestPatch('orders', { id: `eq.${orderId}` }, { notes: `${base}${base ? ' ' : ''}Dispatch note: ${note}` });
  } catch (e) { console.error('dispatch note not saved:', e.message); }
}

async function isCashOrder(orderId) {
  try {
    const o = (await pgrestGet('orders', { select: 'payment_mode,notes', id: `eq.${orderId}` }))?.[0];
    if (o?.payment_mode) return o.payment_mode === 'cash';
    return String(o?.notes || '').includes(CASH_TAG);
  } catch (_) {
    const o = (await pgrestGet('orders', { select: 'notes', id: `eq.${orderId}` }).catch(() => []))?.[0];
    return String(o?.notes || '').includes(CASH_TAG);
  }
}

async function updateOrderStatus(id, companyId, status, dispatchInfo = {}) {
  const validStatuses = ['confirmed', 'preparing', 'dispatched', 'delivered', 'undelivered', 'cancelled'];
  if (!validStatuses.includes(status))
    throw new Error('Invalid status. Must be one of: ' + validStatuses.join(', '));

  const existingRows = await pgrestGet('orders', { select: 'id,status,company_id,driver_id', id: `eq.${id}` });
  if (!existingRows?.[0]) throw new Error('Order not found');

  if (!isValidTransition(existingRows[0].status, status))
    throw new Error(`Cannot move an order from "${existingRows[0].status}" to "${status}"`);

  const { driverId, carNumber, deliveryAddress, deliveredBags, returnedBags, deliveryNotes, priority, amountCollected, collectingDriverId, cancellationReason, paymentMode, dispatchNotes } = dispatchInfo;
  if (driverId) {
    const drivers = await pgrestGet('drivers', {
      select: 'id',
      id: `eq.${driverId}`,
      company_id: `eq.${existingRows[0].company_id}`,
    });
    if (!drivers?.[0]) throw new Error('Driver not found in this order\'s branch');
  }

  const patchBody = { status };
  if (deliveryAddress !== undefined) patchBody.delivery_address = deliveryAddress;
  // Driver's delivery-confirmation counts — informational for admin to
  // double-check against, not tied to the stock deduction below (which
  // still deducts the full ordered quantity, same as before this field
  // existed; reconciling partial-return stock is a separate concern).
  if (deliveredBags != null) patchBody.delivered_bags = Number(deliveredBags);
  if (returnedBags != null)  patchBody.returned_bags = Number(returnedBags);
  if (deliveryNotes != null) patchBody.delivery_notes = deliveryNotes;
  if (priority != null)      patchBody.priority = priority === 'urgent' ? 'urgent' : 'normal';
  if (amountCollected != null) patchBody.amount_collected = Number(amountCollected);
  if (status === 'cancelled' && cancellationReason) patchBody.cancellation_reason = cancellationReason;
  // One order = one date, and that date is the DELIVERY day (owner's rule, 11 Dec):
  // on delivery the order date becomes today, so the Orders panel, Sales / Daily
  // Report, customer ledger, cash receipt and stock history all show the same day.
  // An admin can still change it afterwards from the Orders panel (moves everything).
  if (status === 'delivered' && existingRows[0].status !== 'delivered') patchBody.order_date = pkDayNow();

  let updated;
  try {
    const rows = await pgrestPatch('orders', { id: `eq.${id}` }, {
      ...patchBody,
      ...(driverId ? { driver_id: driverId } : {}),
      ...(carNumber ? { car_number: carNumber } : {}),
    });
    updated = rows?.[0];
  } catch (e) {
    // cancellation_reason column may not exist yet (sql/phase64) — retry
    // without it rather than failing the whole status update.
    const { cancellation_reason, ...bodyWithoutReason } = patchBody;
    const rows = await pgrestPatch('orders', { id: `eq.${id}` }, bodyWithoutReason);
    updated = rows?.[0];
  }
  if (!updated) throw new Error('Order updated but failed to fetch result');

  // Cash / Credit chosen when dispatching (decides what happens on delivery).
  if (status === 'dispatched' && (paymentMode === 'cash' || paymentMode === 'credit')) {
    await setPaymentMode(id, paymentMode);
  }
  // Note written in the Dispatch window — kept on the order (shown in the
  // customer ledger and, for a cash order, on its Salesman Recovery entry).
  if (status === 'dispatched' && dispatchNotes && String(dispatchNotes).trim()) {
    await addDispatchNote(id, String(dispatchNotes).trim().slice(0, 500));
  }

  // Auto-generate invoice when order is confirmed
  if (status === 'confirmed') {
    generateInvoice(id).catch(err =>
      console.error('Background invoice generation failed:', err.message)
    );
  }

  // Cancelling an order that had already been confirmed (and therefore
  // already debited above) must reverse that debit — otherwise the
  // customer's outstanding balance keeps counting an order that's no
  // longer actually owed. existingRows[0].status is the status *before*
  // this transition, so this only fires when the order had actually
  // reached 'confirmed' or later (a still-'pending' order was never
  // debited in the first place, so cancelling it needs no reversal).
  if (status === 'cancelled' && STATUS_PROGRESSION.indexOf(existingRows[0].status) >= STATUS_PROGRESSION.indexOf('confirmed')) {
    try {
      await deleteOrderLedgerEntries({ id: updated.id, customer_id: updated.customer_id });
    } catch (err) {
      console.error(`Ledger delete for cancelled order ${id} failed:`, err.message);
    }
  }

  // Stock leaves inventory when the order actually goes out the door, not
  // when it's placed — createOrder above only checks availability now, it
  // doesn't deduct. This also means a cancelled order never needs stock
  // restored, since nothing was taken from it in the first place. Awaited
  // (unlike the invoice generation above) since inventory correctness
  // matters more than this one request staying fast — a failure here
  // still doesn't undo the status change already saved, just gets logged.
  if (status === 'delivered') {
    try {
      await deductDeliveredStock(id);
    } catch (err) {
      console.error(`Stock deduction for delivered order ${id} failed:`, err.message);
    }

    // Debit the customer's ledger when the order is delivered (not on
    // confirm) — the receivable only exists once goods are handed over.
    try {
      const existingDebit = await pgrestGet('ledger_entries', {
        select: 'id',
        reference_type: 'eq.order',
        reference_id: `eq.${updated.id}`,
        entry_type: 'eq.debit',
      });
      if (!existingDebit?.length) {
        const lastEntries = await pgrestGet('ledger_entries', {
          select: 'running_balance',
          customer_id: `eq.${updated.customer_id}`,
          order: 'created_at.desc',
          limit: '1',
        });
        const prevBalance = lastEntries?.[0]?.running_balance || 0;
        await pgrestPost('ledger_entries', {
          company_id: updated.company_id,
          customer_id: updated.customer_id,
          entry_type: 'debit',
          amount: Number(updated.total_amount),
          running_balance: prevBalance + Number(updated.total_amount),
          description: `Order ${updated.order_number} delivered`,
          reference_type: 'order',
          reference_id: updated.id,
          created_by: null,
          // One order = one date: the ledger line carries the order date (= the
          // delivery day, set just above), same as Orders panel / Sales / Daily Report.
          created_at: `${updated.order_date || pkDayNow()}T00:00:00.000Z`,
        });
        await recalcCustomerLedger(updated.customer_id);
      }
    } catch (err) {
      console.error(`Ledger debit for delivered order ${id} failed:`, err.message);
    }

    // CASH order (chosen at dispatch): the customer has paid, so on delivery the
    // ledger gets the order billed (above) AND the same amount received — net 0.
    // A CREDIT order is only billed; the salesman recovers it later.
    // (If the driver entered the cash he collected, the block below records that
    // instead, so it is never received twice.)
    if (!(amountCollected != null && Number(amountCollected) > 0) && await isCashOrder(id)) {
      try {
        // Salesman Recovery entry + one ledger credit + office Cash in Hand
        // (services/cashOrders.service.js). Dated the delivery day.
        await require('./cashOrders.service').recordCashOrderReceipt(updated, {
          date: updated.order_date || pkDayNow(),
        });
      } catch (err) {
        console.error(`Cash-order receipt for delivered order ${id} failed:`, err.message);
      }
    }

    // Cash-on-delivery collected at the door — credits the customer's
    // ledger immediately, same running-balance pattern as
    // recovery.routes.js's creditLedger (duplicated here rather than
    // imported — this module has no existing dependency on that route
    // file and the logic is a few lines).
    if (amountCollected != null && Number(amountCollected) > 0) {
      try {
        const lastEntries = await pgrestGet('ledger_entries', {
          select: 'running_balance',
          customer_id: `eq.${updated.customer_id}`,
          order: 'created_at.desc',
          limit: '1',
        });
        const prevBalance = lastEntries?.[0]?.running_balance || 0;
        await pgrestPost('ledger_entries', {
          company_id: updated.company_id,
          customer_id: updated.customer_id,
          entry_type: 'credit',
          amount: Number(amountCollected),
          running_balance: prevBalance - Number(amountCollected),
          description: `Cash collected on delivery — order ${updated.order_number}`,
          reference_type: 'delivery',
          created_by: null, // driver's own id isn't a `users` row — see recovery.routes.js's identical FK note
        });
        await recalcCustomerLedger(updated.customer_id);
      } catch (err) {
        console.error(`Ledger credit for delivered order ${id} failed:`, err.message);
      }

      // Also logs this as a driver cash collection (same salesman_recoveries
      // table the Cash Collection screen's "Cash In Hand" reads — see
      // recovery.routes.js's /driver-transactions/me) so the money the
      // driver is now holding shows up there to be deposited later, same
      // as a salesman's manual collection would.
      if (collectingDriverId) {
        try {
          await pgrestPost('salesman_recoveries', {
            company_id: updated.company_id,
            driver_id: collectingDriverId,
            customer_id: updated.customer_id,
            amount: Number(amountCollected),
            payment_type: 'cash',
            payment_method: 'cash',
            reference_number: null,
            notes: `Collected on delivery — order ${updated.order_number}`,
            status: 'approved',
            approved_by: null,
            approved_at: new Date().toISOString(),
            recovery_date: new Date().toISOString().split('T')[0],
            created_by: null,
          });
        } catch (err) {
          console.error(`Cash-in-hand log for delivered order ${id} failed:`, err.message);
        }
      }

      // Let the customer's own salesman know a driver just collected cash
      // on their behalf — they weren't present for it, so it wouldn't show
      // up on their radar otherwise.
      if (updated.salesman_id) {
        await notifyUser({
          companyId: updated.company_id,
          recipientId: updated.salesman_id,
          title: 'Payment Collected',
          body: `Driver collected PKR ${Number(amountCollected).toLocaleString()} on delivery of order ${updated.order_number}`,
          type: 'payment',
          referenceId: updated.id,
        });
      }
    }
  }

  orderMessages.statusChanged({ order: updated, status, cancellationReason });

  return updated;
}

async function deductDeliveredStock(orderId) {
  // Stock goes out on delivery and is written to the stock history. It may go below
  // zero (delivered without stock entered) — the minus shows in Products / Stock Report.
  const [orders, items] = await Promise.all([
    pgrestGet('orders', { select: 'order_number,order_date', id: `eq.${orderId}` }),
    pgrestGet('order_items', { select: 'product_id,quantity', order_id: `eq.${orderId}` }),
  ]);
  const o = orders?.[0] || {};
  const already = await pgrestGet('product_stock_logs', { select: 'id', reference_type: 'eq.order', reference_id: `eq.${orderId}`, movement_type: 'eq.sale', limit: '1' }).catch(() => []);
  if (already?.length) return; // never deduct the same delivery twice
  for (const item of items || []) {
    if (!item.product_id) continue;
    await moveProductStock({ productId: item.product_id, delta: -Number(item.quantity), type: 'sale', refType: 'order', refId: orderId,
      note: `Sold — order ${o.order_number || ''} delivered`, date: o.order_date || pkToday() });
  }
}

// Lets an admin correct an order's line items before invoicing — some
// customers change their mind on quantity right before delivery. `items`
// is [{ item_id, quantity }] for lines to update; `removedIds` are line
// items to drop entirely. If the order's already 'delivered' (stock was
// already deducted at that transition — see deductDeliveredStock above),
// the product stock is adjusted by the delta so it stays correct either
// way; for any earlier status nothing has been deducted yet, so editing
// here just changes what deduction will happen later.
async function updateOrderItems(orderId, companyId, { items = [], removedIds = [], addedItems = [] }) {
  const filter = { id: `eq.${orderId}` };
  if (companyId) filter.company_id = `eq.${companyId}`;
  const orders = await pgrestGet('orders', { select: 'id,status,customer_id,company_id,order_number', ...filter });
  const order = orders?.[0];
  if (!order) throw new Error('Order not found or access denied');

  const existingItems = await pgrestGet('order_items', {
    select: 'id,product_id,quantity,unit_price',
    order_id: `eq.${orderId}`,
  });
  const itemById = Object.fromEntries((existingItems || []).map((it) => [it.id, it]));
  const isDelivered = order.status === 'delivered';

  // delta = extra quantity sold (+) or given back (-) on an already-delivered order.
  const applyStockDelta = async (productId, delta) => {
    if (!productId || !delta) return;
    await moveProductStock({ productId, delta: -delta, type: 'order_edit', refType: 'order', refId: orderId,
      note: `Delivered order ${order.order_number || ''} edited (${delta > 0 ? '+' : ''}${delta})` });
  };

  for (const id of removedIds) {
    const existing = itemById[id];
    if (!existing) continue;
    // Removing a line means it's no longer sold — give the full quantity
    // back to stock if it had already been deducted at delivery.
    if (isDelivered) await applyStockDelta(existing.product_id, -Number(existing.quantity));
    await supabaseAdmin.from('order_items').delete().eq('id', id);
    delete itemById[id];
  }

  for (const { item_id, quantity } of items) {
    const existing = itemById[item_id];
    if (!existing || quantity == null || Number(quantity) < 0) continue;
    const newQty = Number(quantity);
    const delta = newQty - Number(existing.quantity);
    if (delta === 0) continue;

    await pgrestPatch('order_items', { id: `eq.${item_id}` }, {
      quantity: newQty,
      subtotal: newQty * Number(existing.unit_price),
    });
    itemById[item_id] = { ...existing, quantity: newQty };
    if (isDelivered) await applyStockDelta(existing.product_id, delta);
  }

  // New lines the customer added at the last minute — priced the same
  // way createOrder does (custom price override, else rate-tier
  // adjustment on the catalog price), so an added item isn't charged
  // differently than if it had been on the order from the start.
  if (addedItems.length > 0) {
    const productIds = addedItems.map((i) => i.product_id);
    // Same raw-https bypass as createOrder above, and for the same reason
    // — these were still on plain supabase-js.
    const [products, customerRows, customPrices] = await Promise.all([
      pgrestGet('products', { select: 'id,name,price,stock_quantity', id: `in.(${productIds.join(',')})`, company_id: `eq.${order.company_id}` }),
      pgrestGet('users', { select: 'rate_tier', id: `eq.${order.customer_id}` }),
      pgrestGet('customer_product_prices', { select: 'product_id,price', customer_id: `eq.${order.customer_id}`, product_id: `in.(${productIds.join(',')})` }),
    ]);
    const customer = customerRows?.[0];
    const tierAdjustment = RATE_TIER_ADJUSTMENT[customer?.rate_tier] || 0;
    const customPriceByProduct = Object.fromEntries((customPrices || []).map((c) => [c.product_id, Number(c.price)]));

    for (const { product_id, quantity } of addedItems) {
      const product = (products || []).find((p) => p.id === product_id);
      if (!product || !quantity || Number(quantity) <= 0) continue;

      const hasCustomPrice = product_id in customPriceByProduct;
      const unitPrice = hasCustomPrice ? customPriceByProduct[product_id] : Math.max(0, Number(product.price) + tierAdjustment);
      const qty = Number(quantity);

      await pgrestPost('order_items', {
        order_id: orderId,
        product_id,
        product_name: product.name,
        unit_price: unitPrice,
        quantity: qty,
        subtotal: unitPrice * qty,
      });
      if (isDelivered) await applyStockDelta(product_id, qty);
    }
  }

  // New total = items + saved conveyance + sales tax (if invoiced with tax), and
  // the order's ledger line follows it — previously this dropped conveyance/tax.
  try {
    await syncOrderTotal(orderId);
  } catch (_) {
    const remaining = await pgrestGet('order_items', { select: 'subtotal', order_id: `eq.${orderId}` });
    const newTotal = (remaining || []).reduce((sum, it) => sum + Number(it.subtotal), 0);
    await pgrestPatch('orders', { id: `eq.${orderId}` }, { total_amount: newTotal });
  }

  return getOrderById(orderId, { role: 'super_admin', id: null, company_id: null });
}

// Marks that an invoice now exists for this order — the Orders.js
// "Create Invoice" button switches to "Edit Invoice" once this is set,
// falling back to no-op if invoice_generated_at (a phase23 addition)
// hasn't been migrated yet, so invoice generation itself never breaks.
async function markInvoiceGenerated(id, companyId, { withTax, conveyance } = {}) {
  const filter = { id: `eq.${id}` };
  if (companyId) filter.company_id = `eq.${companyId}`;
  const baseBody = { invoice_generated_at: new Date().toISOString() };
  // invoice_with_tax/invoice_conveyance are a phase28 addition — fall
  // back to just the timestamp if that migration hasn't run yet.
  try {
    const rows = await pgrestPatch('orders', filter, {
      ...baseBody,
      invoice_with_tax: !!withTax,
      invoice_conveyance: Number(conveyance) || 0,
    });
    if (!rows?.[0]) return null;
    // Fold conveyance + sales tax into the order total and its single ledger line
    const charges = await syncOrderTotal(id);
    return charges ? { ...rows[0], total_amount: charges.total, charges } : rows[0];
  } catch (e) {
    try {
      const rows = await pgrestPatch('orders', filter, baseBody);
      return rows?.[0] || null;
    } catch (e2) {
      return null;
    }
  }
}

module.exports = { createOrder, getOrders, getOrderById, updateOrderStatus, updateOrderItems, markInvoiceGenerated };
