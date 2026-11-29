import { PENDING_BADGE } from '../utils/pending';
import { navCityFor } from '../utils/navCity';
import CustomerSelect from '../components/CustomerSelect';
import React, { useEffect, useMemo, useState } from 'react';
import { ShoppingCart, FileDown, Search, Plus, Minus, Trash2, Eye, Truck, Printer, X, Pencil } from 'lucide-react';
import api, { getCurrentUser } from '../services/api';
import StatusBadge from '../components/StatusBadge';
import EmptyState from '../components/EmptyState';
import { SkeletonTable } from '../components/Skeleton';
import { useToast } from '../components/Toast';
import Modal from '../components/Modal';
import ActivityLog from '../components/ActivityLog';
import SearchSelect from '../components/SearchSelect';
import Button from '../components/Button';
import CityFilter from '../components/CityFilter';
import { fetchAllCities } from '../utils/multiCityFetch';
import { buildInvoicePdf } from '../utils/invoicePdf';
import { MIN_TOTAL_QTY, QTY_STEP } from '../utils/orderQtyRules';
import GroutColorPicker from '../components/GroutColorPicker';
import { isGroutProduct, groutHex, splitLineName } from '../utils/groutColors';
import { chargeRows, orderCharges } from '../utils/orderCharges';

// Matches the backend's validStatuses in orders.service.js. 'undelivered'
// is driver-only (set from their own Cancel button on the delivery run,
// via PATCH /:id/driver-status) — it never appears in the admin's own
// Update-status dropdown below, only as a tab/badge to see & filter it.
// 'undelivered' is intentionally not a tab here — it's rare enough
// (driver-cancelled delivery run) that it doesn't need its own filter;
// those orders still show up under All and in an order's own detail view.
const STATUS_OPTIONS = ['pending', 'confirmed', 'preparing', 'dispatched', 'delivered', 'cancelled'];
const TABS = [...STATUS_OPTIONS, 'all'];

// One step at a time, mirrored from orders.service.js's isValidTransition —
// the Update dropdown only offers the very next stage, plus Cancel while
// the order hasn't left for delivery:
//   pending -> confirmed | cancelled        confirmed -> preparing | cancelled
//   preparing -> dispatched | cancelled     dispatched -> delivered
// 'delivered', 'undelivered' and 'cancelled' are terminal — nothing to update.
const NEXT_STATUS = { pending: 'confirmed', confirmed: 'preparing', preparing: 'dispatched', dispatched: 'delivered' };

// Customer's balance BEFORE this order, for the invoice's "Previous Balance"
// (used by every invoice path: create, print, preview, edit/return).
//   • order already in the ledger (delivered): the running balance just before
//     its own line — later payments/orders never change an old invoice
//   • not posted yet (invoice made at dispatch): the current balance
// The order's own lines (and older separate "Sales Tax / Conveyance Charge —
// Order #…" lines) are never counted as "previous".
async function previousBalanceFor(detail) {
  try {
    const res = await api.get(`/ledger/${detail.customer_id}`);
    const entries = [...(res.data?.data?.entries || [])].reverse(); // API is newest-first → oldest-first
    const num = detail.order_number || '';
    const isOwn = (e) => (e.reference_type === 'order' && e.reference_id === detail.id)
      || (!!num && /^(Sales Tax \(18%\)|Conveyance Charge) — Order #/.test(e.description || '') && (e.description || '').endsWith(`#${num}`));
    const firstOwn = entries.findIndex(isOwn);
    const before = firstOwn === -1 ? entries : entries.slice(0, firstOwn);
    const balance = before.filter((e) => !isOwn(e))
      .reduce((s, e) => s + (e.entry_type === 'debit' ? 1 : -1) * Number(e.amount || 0), 0);
    return Math.max(0, Math.round(balance * 100) / 100);
  } catch (e) {
    return 0; // ledger unavailable — skip previous balance
  }
}
function availableNextStatuses(currentStatus) {
  const next = NEXT_STATUS[currentStatus];
  if (!next) return [];
  return currentStatus === 'dispatched' ? [next] : [next, 'cancelled'];
}
const PAGE_SIZE = 10;
const TAX_RATE = 0.18; // 18% sales tax
const todayStr = () => new Date().toISOString().split('T')[0];
const EMPTY_ORDER_FORM = { customer_id: '', items: [{ product_id: '', quantity: QTY_STEP }], delivery_address: '', notes: '', order_date: todayStr() };

// created_by_role (phase61) — who actually clicked "create", independent
// of salesman_id (always the customer's assigned salesman, not
// necessarily the creator). Older orders predate the column and read as
// null — shown as "—" rather than guessed at.
const SOURCE_OPTIONS = [
  { value: 'all', label: 'All Sources' },
  { value: 'admin', label: 'Admin' },
  { value: 'salesman', label: 'Salesman' },
  { value: 'customer', label: 'Customer' },
];
const SOURCE_BADGE = {
  super_admin:  { label: 'Admin',    classes: 'bg-navy-chip text-navy' },
  branch_admin: { label: 'Admin',    classes: 'bg-navy-chip text-navy' },
  salesman:     { label: 'Salesman', classes: 'bg-orange/10 text-orange' },
  customer:     { label: 'Customer', classes: 'bg-emerald-50 text-emerald-700' },
};
function SourceBadge({ role }) {
  const badge = SOURCE_BADGE[role];
  if (!badge) return <span className="text-gray-300 text-xs">—</span>;
  return <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${badge.classes}`}>{badge.label}</span>;
}

// Mirrors RATE_TIER_ADJUSTMENT in orders.service.js — used here only to
// preview the price a customer will actually be charged (custom price >
// rate tier > catalog) while building an order, so the dropdown and
// running total don't show the catalog price for a customer who has a
// custom price or a discount/premium tier set.
const RATE_TIER_ADJUSTMENT = { manual: 0, discount: -10, premium: 10 };

export default function Orders({ initialOrderNumber, autoOpenCreate, onGlobalCompanyChange, initialTab, initialTabToken }) {
  const toast = useToast();
  const user = getCurrentUser();
  // Deleting an order/invoice is an admin action — available to both
  // super_admin and branch_admin now (previously super_admin only;
  // branch_admin couldn't see or use it on their own branch's orders).
  const canDeleteInvoices = user?.role === 'super_admin' || user?.role === 'branch_admin';
  const defaultCity = navCityFor(user) || (user?.role === 'super_admin' ? '1e5962c6-33a7-460b-913e-9e08db46973a' : user?.companyId); // a clicked notification can open another city // KHI default
  const [selectedCity, setSelectedCity] = useState(defaultCity);
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [updatingId, setUpdatingId] = useState(null);
  const [pdfLoadingId, setPdfLoadingId] = useState(null);
  const [previewOrder, setPreviewOrder] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [tab, setTab] = useState('pending');
  const [deliveredDateFilter, setDeliveredDateFilter] = useState('all');
  const [deliveredDateFrom, setDeliveredDateFrom] = useState('');
  const [deliveredDateTo, setDeliveredDateTo] = useState('');

  // Opened from a Dashboard card: jump to that tab / period / city
  // (e.g. Today's Sales → Delivered · Today).
  useEffect(() => {
    if (!initialTab || typeof initialTab !== 'object') return;
    if (initialTab.tab) setTab(initialTab.tab);
    if (initialTab.city) setSelectedCity(initialTab.city);
    if (initialTab.date === 'custom' && initialTab.from && initialTab.to) {
      setDeliveredDateFrom(initialTab.from);
      setDeliveredDateTo(initialTab.to);
      setDeliveredDateFilter('custom');
    } else if (initialTab.date) {
      setDeliveredDateFilter(initialTab.date);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialTab, initialTabToken]);
  const [sourceFilter, setSourceFilter] = useState('all');
  const [salesmanFilter, setSalesmanFilter] = useState('');
  const [areaFilter, setAreaFilter] = useState('');
  const [salesmenList, setSalesmenList] = useState([]);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [deletedInvoices, setDeletedInvoices] = useState([]);
  const [loadingDeleted, setLoadingDeleted] = useState(false);

  const [showCreateOrder, setShowCreateOrder] = useState(false);
  const [customers, setCustomers] = useState([]);
  const [products, setProducts] = useState([]);
  const [orderForm, setOrderForm] = useState(EMPTY_ORDER_FORM);
  const [colourRow, setColourRow] = useState(null); // index of the order row whose Grout colours are being picked
  const [creating, setCreating] = useState(false);
  // product_id -> custom price, for whichever customer is selected in the
  // Create Order form — see loadCustomerPricing below.
  const [customerCustomPrices, setCustomerCustomPrices] = useState({});

  const [selectedOrder, setSelectedOrder] = useState(null);

  const [showDispatchModal, setShowDispatchModal] = useState(false);
  const [dispatchingOrder, setDispatchingOrder] = useState(null);
  const [dispatchForm, setDispatchForm] = useState({ driver_id: '', car_number: '', delivery_address: '', priority: 'normal', payment_mode: 'credit', dispatch_notes: '' });
  const [driversList, setDriversList] = useState([]);
  const [dispatching, setDispatching] = useState(false);

  const [invoiceOrder, setInvoiceOrder] = useState(null);
  // 0 = confirm order is right, 'edit' = editing line items, 1 = tax question, 2 = conveyance question
  const [invoiceStep, setInvoiceStep] = useState(0);
  const [taxChoice, setTaxChoice] = useState(null); // 'with' | 'without'
  const [wantsConveyance, setWantsConveyance] = useState(false);
  const [conveyanceAmount, setConveyanceAmount] = useState('');
  const [invoiceDate, setInvoiceDate] = useState('');
  const [withRate, setWithRate] = useState(true);
  const [conveyanceError, setConveyanceError] = useState('');
  const [generatingInvoice, setGeneratingInvoice] = useState(false);

  // Order edit — reached from the "Is this order right?" confirm step
  // when the customer changed their mind on quantity right before
  // delivery/invoicing.
  const [editOrderItems, setEditOrderItems] = useState([]);
  const [savingOrderEdit, setSavingOrderEdit] = useState(false);
  const [addProductId, setAddProductId] = useState('');
  const [addProductQty, setAddProductQty] = useState(1);
  // true when edit order modal was opened directly from confirmed/preparing row (not via invoice flow)
  const [editOrderDirect, setEditOrderDirect] = useState(false);

  // "Edit Invoice" — shown once an order already has an invoice
  // (order.invoice_generated_at set). Lets the admin record bags
  // returned and download an updated invoice reflecting the reduced total.
  const [editInvoiceOrder, setEditInvoiceOrder] = useState(null); // full order detail (order_items etc.)
  const [editInvoiceItemId, setEditInvoiceItemId] = useState(''); // which line item, when an order has more than one
  const [bagsReturned, setBagsReturned] = useState('');
  const [bagsReturnedError, setBagsReturnedError] = useState('');
  const [editInvoiceLoadingId, setEditInvoiceLoadingId] = useState(null);
  const [savingReturn, setSavingReturn] = useState(false);
  const [printRateOrder, setPrintRateOrder] = useState(null); // order waiting for with/without rate choice

  useEffect(() => {
    loadOrders();
    loadSalesmen();
    if (onGlobalCompanyChange && selectedCity && selectedCity !== 'all') {
      onGlobalCompanyChange(selectedCity);
    } else if (onGlobalCompanyChange && selectedCity === 'all') {
      onGlobalCompanyChange('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCity]);

  // Ledger.js's clickable "Order #KHI-2026-00008" links land here —
  // find that order in whatever's loaded and open its detail modal,
  // same as clicking "View" on it directly. Also accepts a raw order id
  // (what Notifications.js has on hand from a notification's
  // reference_id, not the human-readable order_number), so either works.
  useEffect(() => {
    if (!initialOrderNumber || orders.length === 0) return;
    const match = orders.find((o) => o.order_number === initialOrderNumber || o.id === initialOrderNumber);
    if (match) handleViewOrder(match);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialOrderNumber, orders]);

  // Fetched lazily the first time the "Deleted Invoices" tab is opened,
  // instead of a separate sidebar page — this is an audit sub-view of
  // Orders, not its own destination.
  useEffect(() => {
    if (tab === 'deleted-invoices' && canDeleteInvoices) loadDeletedInvoices();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  // Header's "+ Quick Action" → "New Sales Order" — opens this page's
  // own Create Order modal immediately on arrival.
  useEffect(() => {
    if (autoOpenCreate) setShowCreateOrder(true);
  }, [autoOpenCreate]);

  const loadDeletedInvoices = async () => {
    setLoadingDeleted(true);
    try {
      const res = await api.get('/orders/deleted-invoices');
      setDeletedInvoices(res.data.data || []);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to load deleted invoices.');
    } finally {
      setLoadingDeleted(false);
    }
  };

  const openCreateOrder = async () => {
    setShowCreateOrder(true);
    try {
      // Scoped to whichever branch the CityFilter is currently on — not
      // the admin's own home branch, which is what the backend falls
      // back to with no company_id param. Without this, creating an
      // order while viewing Hyderabad/Sukkur showed Karachi's customers
      // and products instead (admin's home branch is Karachi).
      const companyFilter = selectedCity === 'all' ? defaultCity : selectedCity;
      const [customersRes, productsRes] = await Promise.all([
        api.get('/customers', { params: { company_id: companyFilter } }),
        api.get('/products', { params: { company_id: companyFilter, limit: 500 } })
      ]);
      setCustomers(customersRes.data.data || []);
      setProducts(productsRes.data.data?.products || []);
    } catch (err) {
      toast.error('Failed to load customers/products.');
    }
  };

  // Called whenever a customer is picked in the Create Order form — pulls
  // their per-product custom price overrides (Customers page → Set Custom
  // Pricing) so the product dropdown/running total preview what they'll
  // actually be charged, same as GET /customers/:id/pricing already
  // shows on that page. Order creation itself always computes the real
  // price server-side regardless of this preview.
  const loadCustomerPricing = async (customerId) => {
    if (!customerId) { setCustomerCustomPrices({}); return; }
    try {
      const res = await api.get(`/customers/${customerId}/pricing`);
      const map = {};
      (res.data.data || []).forEach((row) => {
        if (row.custom_price != null) map[row.product_id] = Number(row.custom_price);
      });
      setCustomerCustomPrices(map);
    } catch (err) {
      setCustomerCustomPrices({});
    }
  };

  // custom price > rate tier > catalog price — mirrors orders.service.js
  // exactly, for an accurate preview before the order is actually created.
  const getEffectivePrice = (product, customerId = orderForm.customer_id) => {
    if (!product) return 0;
    if (product.id in customerCustomPrices) return customerCustomPrices[product.id];
    const customer = customers.find((c) => c.id === customerId);
    const tierAdjustment = RATE_TIER_ADJUSTMENT[customer?.rate_tier] || 0;
    return Math.max(0, Number(product.price) + tierAdjustment);
  };

  const updateItem = (index, field, value) => {
    setOrderForm((prev) => ({
      ...prev,
      items: prev.items.map((it, i) => {
        if (i !== index) return it;
        // a different product starts fresh (its colours belong to the old one)
        if (field === 'product_id') return { ...it, product_id: value, colors: undefined, quantity: QTY_STEP };
        return { ...it, [field]: value };
      })
    }));
  };

  // Grout: colours picked -> the row's quantity is the sum of its colours.
  const applyColours = (index, colors) => {
    const total = Object.values(colors).reduce((a, b) => a + b, 0);
    setOrderForm((prev) => ({
      ...prev,
      items: prev.items.map((it, i) => (i === index ? { ...it, colors, quantity: total } : it)),
    }));
    setColourRow(null);
  };

  const addItemRow = () => {
    setOrderForm((prev) => ({ ...prev, items: [...prev.items, { product_id: '', quantity: 1 }] }));
  };

  const removeItemRow = (index) => {
    setOrderForm((prev) => ({ ...prev, items: prev.items.filter((_, i) => i !== index) }));
  };

  const orderFormTotalQty = orderForm.items.reduce(
    (sum, it) => sum + (it.product_id ? Number(it.quantity || 0) : 0), 0);

  const stepItemQty = (index, delta) => {
    setOrderForm((prev) => ({
      ...prev,
      items: prev.items.map((it, i) => (
        i === index ? { ...it, quantity: Math.max(1, Number(it.quantity || 0) + delta) } : it
      )),
    }));
  };

  const orderFormTotal = orderForm.items.reduce((sum, it) => {
    const product = products.find((p) => p.id === it.product_id);
    if (!product) return sum;
    return sum + getEffectivePrice(product) * Number(it.quantity || 0);
  }, 0);

  const pickerProduct = colourRow != null ? products.find((pr) => pr.id === orderForm.items[colourRow]?.product_id) : null;

  const handleCreateOrder = async (e) => {
    e.preventDefault();
    if (!orderForm.customer_id) { toast.error('Select a customer.'); return; }
    const groutWithoutColour = orderForm.items.find((it) => {
      const prod = products.find((pr) => pr.id === it.product_id);
      return prod && isGroutProduct(prod) && !(it.colors && Object.keys(it.colors).length);
    });
    if (groutWithoutColour) { toast.error('Grout ke liye rang chunein.'); return; }
    const items = orderForm.items
      .filter((it) => it.product_id && Number(it.quantity) > 0)
      .flatMap((it) => {
        const prod = products.find((pr) => pr.id === it.product_id);
        if (prod && isGroutProduct(prod) && it.colors) {
          return Object.entries(it.colors).map(([color, q]) => ({ product_id: it.product_id, quantity: Number(q), color }));
        }
        return [{ product_id: it.product_id, quantity: Number(it.quantity) }];
      });
    if (items.length === 0) { toast.error('Add at least one product.'); return; }
    const totalQty = items.reduce((sum, it) => sum + it.quantity, 0);
    if (totalQty < MIN_TOTAL_QTY) {
      toast.error(`Add at least one item to the order.`);
      return;
    }

    setCreating(true);
    const orderCompanyId = selectedCity === 'all' ? defaultCity : selectedCity;
    try {
      await api.post('/orders', {
        customer_id: orderForm.customer_id,
        items,
        delivery_address: orderForm.delivery_address,
        notes: orderForm.notes,
        company_id: orderCompanyId,
        order_date: orderForm.order_date || todayStr(),
      });
      toast.success('Order created.');
      setShowCreateOrder(false);
      setOrderForm(EMPTY_ORDER_FORM);
      setCustomerCustomPrices({});
      loadOrders();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to create order.');
    } finally {
      setCreating(false);
    }
  };

  const loadOrders = async () => {
    setLoading(true);
    setError('');
    try {
      const companyFilter = selectedCity === 'all' ? null : selectedCity;
      const data = companyFilter
        ? (await api.get('/orders', { params: { company_id: companyFilter } })).data.data || []
        : await fetchAllCities('/orders');
      setOrders(data);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load orders.');
    } finally {
      setLoading(false);
    }
  };

  const loadSalesmen = async () => {
    try {
      const companyFilter = selectedCity === 'all' ? null : selectedCity;
      const params = companyFilter ? { company_id: companyFilter } : {};
      const res = await api.get('/salesmen', { params });
      setSalesmenList(res.data.data || []);
    } catch (_) {}
  };

  // Super-admin-only — removes the invoice state from an order (order
  // itself is kept) after archiving a full snapshot server-side to
  // deleted_invoices (see DELETE /orders/:id/invoice).
  const handleDeleteInvoice = async (order) => {
    const hasInvoice = !!order.invoice_generated_at;
    const noun = hasInvoice ? 'invoice' : 'order';
    const reason = window.prompt(`Delete this ${noun} — Order #${order.order_number}?\n\nEnter reason (optional):`);
    if (reason === null) return; // cancelled
    const confirmed = window.confirm(
      `Are you sure you want to delete this ${noun} — Order #${order.order_number}?\n` +
      `It will be moved to Deleted Items and removed from this list.`
    );
    if (!confirmed) return;

    try {
      const res = await api.delete(`/orders/${order.id}/invoice`, { data: { reason } });
      toast.success(res.data.message || 'Deleted — moved to Deleted Items.');
      loadOrders();
      if (tab === 'deleted-invoices') loadDeletedInvoices();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to delete.');
    }
  };

  const handleChangeOrderDate = async (order, newDate) => {
    if (!newDate || newDate === (order.order_date || order.created_at?.split('T')[0])) return;
    try {
      await api.patch(`/orders/${order.id}/date`, { order_date: newDate });
      setOrders((prev) => prev.map((o) => (o.id === order.id ? { ...o, order_date: newDate } : o)));
      toast.success(`Order #${order.order_number} date updated.`);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to update order date.');
    }
  };

  const handleStatusChange = async (order, newStatus) => {
    if (newStatus === order.status) return;
    // Dispatching needs a driver assigned first — hand off to the
    // dispatch popup instead of patching immediately.
    if (newStatus === 'dispatched') {
      openDispatchModal(order);
      return;
    }

    let cancellation_reason;
    if (newStatus === 'cancelled') {
      const reason = window.prompt(`Why is order #${order.order_number} being cancelled?`);
      if (!reason || !reason.trim()) {
        if (reason !== null) toast.error('A cancellation reason is required.');
        return;
      }
      cancellation_reason = reason.trim();
    }

    setUpdatingId(order.id);
    try {
      await api.patch(`/orders/${order.id}/status`, { status: newStatus, cancellation_reason });
      setOrders((prev) =>
        prev.map((o) => (o.id === order.id ? { ...o, status: newStatus, cancellation_reason } : o))
      );
      toast.success(`Order ${order.order_number} marked as ${newStatus}.`);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to update order status.');
    } finally {
      setUpdatingId(null);
    }
  };

  const openDispatchModal = async (order) => {
    setDispatchingOrder(order);
    setDispatchForm({ driver_id: '', car_number: '', delivery_address: order.delivery_address || '', priority: 'normal', payment_mode: 'credit', dispatch_notes: '' });
    setShowDispatchModal(true);
    if (driversList.length === 0) {
      try {
        const companyFilter = selectedCity === 'all' ? order.company_id : selectedCity;
        const res = await api.get('/drivers', { params: { company_id: companyFilter } });
        setDriversList(res.data.data || []);
      } catch (err) {
        toast.error('Failed to load drivers list.');
      }
    }
  };

  const handleDriverSelect = (driverId) => {
    const driver = driversList.find((d) => d.id === driverId);
    setDispatchForm((prev) => ({ ...prev, driver_id: driverId, car_number: driver?.car_number || '' }));
  };

  const confirmDispatch = async () => {
    if (!dispatchForm.driver_id) { toast.error('Select a driver.'); return; }
    setDispatching(true);
    try {
      await api.patch(`/orders/${dispatchingOrder.id}/status`, {
        status: 'dispatched',
        driver_id: dispatchForm.driver_id,
        car_number: dispatchForm.car_number,
        delivery_address: dispatchForm.delivery_address,
        priority: dispatchForm.priority,
        payment_mode: dispatchForm.payment_mode,
        dispatch_notes: dispatchForm.dispatch_notes,
      });
      // Show the chosen driver / vehicle on the row right away (was "—" until refresh)
      const chosenDriver = driversList.find((d) => d.id === dispatchForm.driver_id);
      setOrders((prev) =>
        prev.map((o) => (o.id === dispatchingOrder.id ? {
          ...o,
          status: 'dispatched',
          driver_id: dispatchForm.driver_id,
          car_number: dispatchForm.car_number,
          delivery_address: dispatchForm.delivery_address,
          priority: dispatchForm.priority,
          drivers: chosenDriver ? { ...(o.drivers || {}), full_name: chosenDriver.full_name, car_number: dispatchForm.car_number || chosenDriver.car_number } : o.drivers,
        } : o))
      );
      toast.success(`Order ${dispatchingOrder.order_number} dispatched.`);
      setShowDispatchModal(false);

      // After dispatch, immediately open the invoice creation flow so the
      // admin can edit the order, choose tax and add conveyance before the
      // driver leaves — same as clicking "Create Invoice" manually.
      try {
        const detailRes = await api.get(`/orders/${dispatchingOrder.id}`);
        setInvoiceOrder(detailRes.data.data);
        setInvoiceStep(0);
        setTaxChoice(null);
        setWantsConveyance(false);
        setConveyanceAmount('');
        setConveyanceError('');
      } catch (_) {
        // invoice flow is optional — dispatch already succeeded
      }
      setDispatchingOrder(null);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to dispatch order.');
    } finally {
      setDispatching(false);
    }
  };

  const handleViewOrder = async (order) => {
    try {
      const res = await api.get(`/orders/${order.id}`);
      setSelectedOrder(res.data.data);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to load order details.');
    }
  };

  // One "Create Invoice" entry point — first confirms the order is
  // correct (some customers change their mind on quantity right before
  // delivery), then a 2-step modal asks tax, then conveyance.
  const handleInvoice = async (order) => {
    setPdfLoadingId(order.id);
    try {
      const res = await api.get(`/orders/${order.id}`);
      const od = res.data.data;
      setInvoiceOrder(od);
      setInvoiceStep(0);
      setTaxChoice(null);
      setWantsConveyance(false);
      setConveyanceAmount('');
      setConveyanceError('');
      setInvoiceDate(od.order_date || '');
      setWithRate(true);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to load order details.');
    } finally {
      setPdfLoadingId(null);
    }
  };

  const startEditOrder = async () => {
    setEditOrderItems((invoiceOrder.order_items || []).map((it) => ({ ...it })));
    setAddProductId('');
    setAddProductQty(1);
    setInvoiceStep('edit');
    if (products.length === 0) {
      try {
        const res = await api.get('/products', { params: { limit: 500 } });
        setProducts(res.data.data?.products || []);
      } catch (err) { /* add-product picker just stays empty */ }
    }
    // So the "Add Product" picker below previews this customer's custom
    // price instead of the catalog price, same as the Create Order form.
    if (invoiceOrder.customer_id) loadCustomerPricing(invoiceOrder.customer_id);
  };

  const handleEditOrderDirect = async (order) => {
    setPdfLoadingId(order.id);
    try {
      const res = await api.get(`/orders/${order.id}`);
      const od = res.data.data;
      setInvoiceOrder(od);
      setEditOrderItems((od.order_items || []).map((it) => ({ ...it })));
      setAddProductId('');
      setAddProductQty(1);
      setEditOrderDirect(true);
      setInvoiceStep('edit');
      if (products.length === 0) {
        try {
          const r2 = await api.get('/products', { params: { limit: 500 } });
          setProducts(r2.data.data?.products || []);
        } catch (_) {}
      }
      if (od.customer_id) loadCustomerPricing(od.customer_id);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to load order details.');
    } finally {
      setPdfLoadingId(null);
    }
  };

  const updateEditItemQty = (itemId, qty) => {
    setEditOrderItems((prev) => prev.map((it) => (it.id === itemId ? { ...it, quantity: qty } : it)));
  };

  const removeEditItem = (itemId) => {
    setEditOrderItems((prev) => prev.filter((it) => it.id !== itemId));
  };

  const addEditItem = () => {
    if (!addProductId || !addProductQty || Number(addProductQty) <= 0) {
      toast.error('Select a product and a valid quantity.');
      return;
    }
    const product = products.find((p) => p.id === addProductId);
    if (!product) return;
    if (editOrderItems.some((it) => it.product_id === addProductId)) {
      toast.error('That product is already on this order — edit its quantity instead.');
      return;
    }
    setEditOrderItems((prev) => [...prev, {
      id: `new-${addProductId}`,
      isNew: true,
      product_id: addProductId,
      product_name: product.name,
      unit_price: getEffectivePrice(product, invoiceOrder.customer_id),
      quantity: Number(addProductQty),
      products: { unit: product.unit },
    }]);
    setAddProductId('');
    setAddProductQty(1);
  };

  const editOrderTotal = editOrderItems.reduce((sum, it) => sum + Number(it.unit_price) * (Number(it.quantity) || 0), 0);

  const saveOrderEdit = async () => {
    if (editOrderItems.length === 0) {
      toast.error('An order needs at least one item.');
      return;
    }
    if (editOrderItems.some((it) => !it.quantity || Number(it.quantity) <= 0)) {
      toast.error('Every item needs a quantity greater than 0.');
      return;
    }
    const originalIds = (invoiceOrder.order_items || []).map((it) => it.id);
    const keptIds = editOrderItems.filter((it) => !it.isNew).map((it) => it.id);
    const removedIds = originalIds.filter((id) => !keptIds.includes(id));

    setSavingOrderEdit(true);
    try {
      await api.patch(`/orders/${invoiceOrder.id}/items`, {
        items: editOrderItems.filter((it) => !it.isNew).map((it) => ({ item_id: it.id, quantity: Number(it.quantity) })),
        removed_ids: removedIds,
        added_items: editOrderItems.filter((it) => it.isNew).map((it) => ({ product_id: it.product_id, quantity: Number(it.quantity) })),
      });
      const res = await api.get(`/orders/${invoiceOrder.id}`);
      setOrders((prev) => prev.map((o) => (o.id === invoiceOrder.id ? { ...o, total_amount: res.data.data.total_amount } : o)));
      toast.success('Order updated.');
      if (editOrderDirect) {
        setInvoiceOrder(null);
        setEditOrderDirect(false);
      } else {
        setInvoiceOrder(res.data.data);
        setInvoiceStep(0);
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to update order.');
    } finally {
      setSavingOrderEdit(false);
    }
  };

  // Order detail preview popup — shows all items in-page without generating PDF
  const handlePreviewOrder = async (order) => {
    if (previewOrder?.id === order.id) { setPreviewOrder(null); return; }
    setPreviewLoading(true);
    setPreviewOrder({ id: order.id, order_number: order.order_number, loading: true });
    try {
      const res = await api.get(`/orders/${order.id}`);
      setPreviewOrder(res.data.data);
    } catch (err) {
      toast.error('Failed to load order details.');
      setPreviewOrder(null);
    } finally {
      setPreviewLoading(false);
    }
  };

  // View — opens a read-only preview of the invoice in a new tab, for an
  // order that hasn't had its invoice generated yet. No tax/conveyance
  // charge posted, no invoice_generated_at set — just a look at what the
  // invoice would be, same underlying PDF builder as the real thing.
  const handleViewInvoice = async (order, withRate = true) => {
    setPdfLoadingId(order.id);
    try {
      const res = await api.get(`/orders/${order.id}`);
      const detail = res.data.data;
      const previousBalance = await previousBalanceFor(detail);
      await buildInvoicePdf(detail, { preview: true, previousBalance, withRate });
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to load invoice preview.');
    } finally {
      setPdfLoadingId(null);
    }
  };

  // Print — reprints the invoice as it stands right now, with no
  // tax/conveyance prompts. Those were already decided (and posted to
  // the ledger) the first time the invoice was created — reapplied here
  // from what was saved then, rather than asking again or dropping them.
  // Any returns recorded since already shrank the order/item quantity
  // and total directly (see confirmGenerateUpdatedInvoice), so this just
  // needs the current order data — no separate return line to re-subtract.
  const handlePrintInvoice = async (order, withRate = true) => {
    setPdfLoadingId(order.id);
    try {
      const res = await api.get(`/orders/${order.id}`);
      const detail = res.data.data;
      const printConveyance = Number(detail.invoice_conveyance) || 0;
      const previousBalance = await previousBalanceFor(detail);
      await buildInvoicePdf(detail, { withTax: !!detail.invoice_with_tax, conveyance: printConveyance, previousBalance, withRate });
      toast.success(`Invoice for ${order.order_number} downloaded.`);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to download invoice.');
    } finally {
      setPdfLoadingId(null);
    }
  };

  const chooseTax = (choice) => {
    setTaxChoice(choice);
    setInvoiceStep(2);
  };

  const confirmGenerateInvoice = async () => {
    const order = invoiceOrder;
    const withTax = taxChoice === 'with';

    let conveyance = 0;
    if (wantsConveyance) {
      conveyance = Number(conveyanceAmount);
      if (!conveyanceAmount || isNaN(conveyance) || conveyance <= 0) {
        setConveyanceError('Enter a valid conveyance amount before generating the invoice.');
        return;
      }
    }

    setGeneratingInvoice(true);
    setPdfLoadingId(order.id);
    try {
      const res = await api.get(`/orders/${order.id}`);
      const detail = res.data.data;
      const taxAmount = withTax ? Number(detail.total_amount) * TAX_RATE : 0;

      const previousBalance = await previousBalanceFor(detail);

      await buildInvoicePdf(detail, { withTax, conveyance, previousBalance, invoiceDate: invoiceDate || null, withRate });

      // Saving the tax / conveyance choice makes the backend fold both into the
      // order total and its ONE ledger line ("Order … delivered") — no separate
      // "Sales Tax" ledger line any more, so the tax can't be lost or doubled.
      // It also flips the button to "Edit Invoice" and lets reprints reapply it.
      const extraCharges = [taxAmount > 0 && 'Sales Tax', conveyance > 0 && 'Conveyance'].filter(Boolean);
      try {
        const r = await api.patch(`/orders/${order.id}/mark-invoiced`, { with_tax: withTax, conveyance });
        const saved = r.data.data;
        if (saved) {
          setOrders((prev) => prev.map((o) => (o.id === order.id ? {
            ...o,
            invoice_generated_at: saved.invoice_generated_at || o.invoice_generated_at,
            invoice_with_tax: withTax,
            invoice_conveyance: conveyance,
            total_amount: saved.total_amount ?? o.total_amount,
          } : o)));
        }
        toast.success(extraCharges.length
          ? `Invoice downloaded — ${extraCharges.join(' + ')} added to order ${order.order_number} and ${detail.users?.full_name || 'the customer'}'s ledger.`
          : `Invoice for ${order.order_number} downloaded.`);
      } catch (e) {
        toast.error('Invoice downloaded, but saving tax / conveyance to the order failed: ' + (e.response?.data?.message || e.message));
      }

      setInvoiceOrder(null);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to generate invoice.');
    } finally {
      setGeneratingInvoice(false);
      setPdfLoadingId(null);
    }
  };

  const openEditInvoice = async (order) => {
    setEditInvoiceLoadingId(order.id);
    try {
      const res = await api.get(`/orders/${order.id}`);
      const detail = res.data.data;
      setEditInvoiceOrder(detail);
      setEditInvoiceItemId(detail.order_items?.[0]?.id || '');
      setBagsReturned('');
      setBagsReturnedError('');
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to load order details.');
    } finally {
      setEditInvoiceLoadingId(null);
    }
  };

  const editInvoiceItem = editInvoiceOrder?.order_items?.find((it) => it.id === editInvoiceItemId) || editInvoiceOrder?.order_items?.[0];
  const bagsReturnedNum = Number(bagsReturned) || 0;
  const returnAmountPreview = editInvoiceItem ? bagsReturnedNum * Number(editInvoiceItem.unit_price) : 0;
  // New total after the return, by the same rule as the invoice (the 18% tax on
  // the returned bags comes off too, not just their price)
  const updatedTotalPreview = editInvoiceOrder
    ? orderCharges({
        ...editInvoiceOrder,
        order_items: (editInvoiceOrder.order_items || []).map((it) => (it.id === editInvoiceItem?.id
          ? { ...it, subtotal: Math.max(0, Number(it.quantity) - bagsReturnedNum) * Number(it.unit_price) }
          : it)),
      }).total
    : 0;

  const confirmGenerateUpdatedInvoice = async () => {
    const order = editInvoiceOrder;
    const item = editInvoiceItem;
    if (!item) { toast.error('This order has no items to return.'); return; }

    const qty = Number(bagsReturned);
    if (!bagsReturned || isNaN(qty) || qty <= 0) {
      setBagsReturnedError('Enter a valid quantity returned.');
      return;
    }
    if (qty > Number(item.quantity)) {
      setBagsReturnedError(`Cannot return more than the ${item.quantity} ${item.products?.unit || ''} sold.`);
      return;
    }

    const returnAmount = qty * Number(item.unit_price);
    setSavingReturn(true);
    try {
      // Same order-return endpoint the Returns page uses — credits the
      // customer's ledger and records the return. Passing the item and
      // quantity along with it shrinks the actual order_item/order total
      // in the database, so the order (and any future reprint) just
      // reflects what's left — not the original amount minus a separate
      // "Returned" line.
      await api.post('/returns/orders', {
        order_id: order.id,
        amount_returned: returnAmount,
        order_item_id: item.id,
        quantity_returned: qty,
        notes: `${qty} ${item.products?.unit || 'unit'}(s) of "${item.product_name}" returned`
      });

      // Re-fetch — the order/item now reflect the reduced quantity and
      // total, so the PDF is built from the current, already-updated data.
      // Tax/conveyance are reapplied from what was chosen on the original
      // invoice, same as Print — editing a return shouldn't silently drop them.
      const res = await api.get(`/orders/${order.id}`);
      const updated = res.data.data;
      const previousBalance = await previousBalanceFor(updated);
      await buildInvoicePdf(updated, { withTax: !!updated.invoice_with_tax, conveyance: Number(updated.invoice_conveyance) || 0, previousBalance });
      setOrders((prev) => prev.map((o) => (o.id === order.id ? { ...o, total_amount: updated.total_amount } : o)));

      const reduction = Number(order.total_amount) - Number(updated.total_amount);
      toast.success(`Updated invoice downloaded — order total now PKR ${Number(updated.total_amount).toLocaleString()} (reduced by PKR ${reduction.toLocaleString()} incl. tax) and ${order.users?.full_name || 'the customer'}'s ledger updated.`);
      setEditInvoiceOrder(null);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to record the return.');
    } finally {
      setSavingReturn(false);
    }
  };

  // An order whose invoice was deleted (see the "Deleted Invoices" tab)
  // drops out of every normal status tab/count entirely — it only shows
  // up there, not mixed in with All/Pending/.../Cancelled.
  const visibleOrders = useMemo(() => orders.filter((o) => !o.invoice_deleted_at), [orders]);

  // Unique areas from orders' customer data for the area filter dropdown.
  const areaOptions = useMemo(() => {
    const seen = new Set();
    visibleOrders.forEach((o) => { if (o.users?.area) seen.add(o.users.area); });
    return Array.from(seen).sort();
  }, [visibleOrders]);

  // Pre-filtered list: source + salesman + area + search applied, but NOT tab.
  // Tab counts are derived from this so they reflect the active filters.
  const preFiltered = useMemo(() => {
    let list = visibleOrders;
    if (sourceFilter !== 'all') {
      list = list.filter((o) =>
        sourceFilter === 'admin'
          ? o.created_by_role === 'super_admin' || o.created_by_role === 'branch_admin'
          : o.created_by_role === sourceFilter
      );
    }
    if (sourceFilter === 'salesman' && salesmanFilter) {
      list = list.filter((o) => o.salesman_id === salesmanFilter);
    }
    if (areaFilter) {
      list = list.filter((o) => o.users?.area === areaFilter);
    }
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      list = list.filter(
        (o) => o.order_number?.toLowerCase().includes(q) || o.users?.full_name?.toLowerCase().includes(q) || o.users?.shop_name?.toLowerCase().includes(q)
      );
    }
    return list;
  }, [visibleOrders, sourceFilter, salesmanFilter, areaFilter, search]);

  const counts = useMemo(() => {
    const c = { all: preFiltered.length };
    STATUS_OPTIONS.forEach((s) => { c[s] = preFiltered.filter((o) => o.status === s).length; });
    return c;
  }, [preFiltered]);

  const filtered = useMemo(() => {
    let list = tab === 'all' ? preFiltered : preFiltered.filter((o) => o.status === tab);
    if (deliveredDateFilter !== 'all') {
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
      const weekAgo = new Date(today); weekAgo.setDate(today.getDate() - 6);
      list = list.filter((o) => {
        const dateStr = o.order_date || (o.created_at || '').split('T')[0];
        const d = new Date(dateStr + 'T00:00:00');
        if (deliveredDateFilter === 'today')     return d >= today;
        if (deliveredDateFilter === 'yesterday') return d >= yesterday && d < today;
        if (deliveredDateFilter === 'week')      return d >= weekAgo;
        if (deliveredDateFilter === 'custom' && deliveredDateFrom && deliveredDateTo) {
          const from = new Date(deliveredDateFrom); from.setHours(0, 0, 0, 0);
          const to   = new Date(deliveredDateTo);   to.setHours(23, 59, 59, 999);
          return d >= from && d <= to;
        }
        return true;
      });
    }
    return list;
  }, [preFiltered, tab, deliveredDateFilter, deliveredDateFrom, deliveredDateTo]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const pageOrders = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  return (
    <div className="p-6">
      <div className="flex justify-between items-center flex-wrap gap-3 mb-6">
        <h1 className="text-2xl font-bold text-navy">Orders</h1>
        <div className="flex items-center gap-3 flex-wrap">
          <CityFilter selectedCity={selectedCity} onChange={setSelectedCity} />
          <select
            value={sourceFilter}
            onChange={(e) => { setSourceFilter(e.target.value); setSalesmanFilter(''); setPage(1); }}
            className="bg-white border border-gray-200 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy-chip focus:border-navy transition-all shadow-sm"
          >
            {SOURCE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
          {sourceFilter === 'salesman' && salesmenList.length > 0 && (
            <select
              value={salesmanFilter}
              onChange={(e) => { setSalesmanFilter(e.target.value); setPage(1); }}
              className="bg-white border border-gray-200 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy-chip focus:border-navy transition-all shadow-sm"
            >
              <option value="">All Salesmen</option>
              {salesmenList.map((s) => (
                <option key={s.id} value={s.id}>{s.full_name}</option>
              ))}
            </select>
          )}
          {areaOptions.length > 0 && (
            <select
              value={areaFilter}
              onChange={(e) => { setAreaFilter(e.target.value); setPage(1); }}
              className="bg-white border border-gray-200 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy-chip focus:border-navy transition-all shadow-sm"
            >
              <option value="">All Areas</option>
              {areaOptions.map((a) => (
                <option key={a} value={a}>{a}</option>
              ))}
            </select>
          )}
          <div className="relative w-full sm:w-72">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => { setSearch(e.target.value); setPage(1); }}
              placeholder="Search order # or customer..."
              className="w-full bg-white border border-gray-200 rounded-lg pl-9 pr-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy-chip focus:border-navy transition-all shadow-sm"
            />
          </div>
          <Button variant="accent" onClick={openCreateOrder} className="flex items-center gap-2">
            <Plus size={16} /> Create Order
          </Button>
        </div>
      </div>

      {error && (
        <div className="mb-6 bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-xl text-sm">
          {error}
        </div>
      )}

      <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden">
        {/* Status tabs */}
        <div className="flex items-center gap-5 px-6 border-b border-gray-100 overflow-x-auto pt-1">
          {TABS.map((t) => (
            <button
              key={t}
              onClick={() => { setTab(t); setPage(1); setDeliveredDateFilter('all'); }}
              className={`pb-3 pt-2 text-sm font-semibold whitespace-nowrap border-b-2 transition-colors flex items-center gap-1.5 ${
                tab === t
                  ? 'text-navy border-navy'
                  : (t === 'pending' && (counts[t] ?? 0) > 0 ? 'text-orange border-orange/50 hover:text-orange' : 'text-gray-400 border-transparent hover:text-navy')
              }`}
            >
              <span className="capitalize">{t}</span>
              <span className={`text-[11px] px-1.5 py-0.5 rounded-full font-medium ${
                tab === t ? 'bg-navy-chip text-navy'
                  : (t === 'pending' && (counts[t] ?? 0) > 0 ? PENDING_BADGE : 'bg-gray-100 text-gray-500')
              }`}>
                {counts[t] ?? 0}
              </span>
            </button>
          ))}
          {canDeleteInvoices && (
            <button
              onClick={() => { setTab('deleted-invoices'); setPage(1); }}
              className={`pb-3 pt-2 text-sm font-semibold whitespace-nowrap border-b-2 transition-colors flex items-center gap-1.5 ${
                tab === 'deleted-invoices' ? 'text-red-600 border-red-600' : 'text-gray-400 border-transparent hover:text-red-600'
              }`}
            >
              <Trash2 size={13} />
              <span>Deleted Invoices</span>
              <span className={`text-[11px] px-1.5 py-0.5 rounded-full font-medium ${
                tab === 'deleted-invoices' ? 'bg-red-100 text-red-700' : 'bg-gray-100 text-gray-500'
              }`}>
                {deletedInvoices.length}
              </span>
            </button>
          )}
        </div>

        {/* Date filter — visible on all tabs */}
        <div className="px-6 py-3 border-b border-gray-100 flex flex-wrap items-center gap-2">
          {[
            { value: 'all',       label: 'All' },
            { value: 'today',     label: 'Today' },
            { value: 'yesterday', label: 'Yesterday' },
            { value: 'week',      label: 'Last 7 Days' },
            { value: 'custom',    label: 'Custom Range' },
          ].map(({ value, label }) => (
            <button
              key={value}
              onClick={() => { setDeliveredDateFilter(value); setPage(1); }}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors border ${
                deliveredDateFilter === value
                  ? 'bg-navy text-white border-navy'
                  : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
              }`}
            >
              {label}
            </button>
          ))}
          {deliveredDateFilter === 'custom' && (
            <div className="flex items-center gap-2 ml-2">
              <input
                type="date"
                value={deliveredDateFrom}
                onChange={(e) => { setDeliveredDateFrom(e.target.value); setPage(1); }}
                className="border border-gray-200 rounded-lg px-3 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-navy"
              />
              <span className="text-gray-400 text-xs">to</span>
              <input
                type="date"
                value={deliveredDateTo}
                onChange={(e) => { setDeliveredDateTo(e.target.value); setPage(1); }}
                className="border border-gray-200 rounded-lg px-3 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-navy"
              />
            </div>
          )}
        </div>

        {tab === 'deleted-invoices' ? (
          loadingDeleted ? (
            <SkeletonTable rows={6} cols={5} />
          ) : deletedInvoices.length === 0 ? (
            <EmptyState icon={Trash2} title="No deleted invoices" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Order #</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Customer</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Amount</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Deleted At</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Deleted By</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {deletedInvoices.map((inv, i) => (
                    <tr key={inv.id} className={`border-b border-gray-50 last:border-0 ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                      <td className="px-6 py-3.5 font-medium text-navy">{inv.order_number || '—'}</td>
                      <td className="px-6 py-3.5 text-gray-600">{inv.customer_name || '—'}</td>
                      <td className="px-6 py-3.5 text-right font-semibold text-red-600">
                        PKR {Number(inv.total_amount || 0).toLocaleString()}
                      </td>
                      <td className="px-6 py-3.5 text-gray-500 whitespace-nowrap">{new Date(inv.deleted_at).toLocaleString()}</td>
                      <td className="px-6 py-3.5 text-gray-600">{inv.deleted_by_user?.full_name || '—'}</td>
                      <td className={`px-6 py-3.5 text-gray-500 ${!inv.reason ? 'italic' : ''}`}>{inv.reason || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : loading ? (
          <SkeletonTable rows={6} cols={8} />
        ) : filtered.length === 0 ? (
          <EmptyState icon={ShoppingCart} title="No orders here" subtitle={search ? 'Try a different search' : 'Orders placed by customers will appear here'} />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                    <th className="pl-6 pr-2 py-3 font-semibold text-xs uppercase tracking-wide w-10">#</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Order #</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Customer</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Total</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Date</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Status</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Source</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Driver / Vehicle</th>
                    {tab !== 'delivered' && <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Update</th>}
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Invoice</th>
                  </tr>
                </thead>
                <tbody>
                  {pageOrders.map((order, i) => (
                    <tr
                      key={order.id}
                      className={`border-b last:border-0 transition-colors ${
                        order.priority === 'urgent'
                          ? 'bg-red-50 border-red-100 hover:bg-red-100/70'
                          : `border-gray-50 hover:bg-gray-50/80 ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`
                      }`}
                    >
                      <td className="pl-6 pr-2 py-3.5 text-xs font-semibold text-gray-400">{(page - 1) * PAGE_SIZE + i + 1}</td>
                      <td className="px-6 py-3.5 font-medium text-navy">
                        <div className="flex items-center gap-1.5">
                          {order.priority === 'urgent' && (
                            <span title="Urgent" className="text-red-600">🔥</span>
                          )}
                          <button
                            onClick={() => handlePreviewOrder(order)}
                            className="font-medium text-navy hover:text-orange hover:underline transition-colors whitespace-nowrap"
                            title="Click to preview order items"
                          >
                            {order.order_number}
                          </button>
                        </div>
                      </td>
                      <td className="px-6 py-3.5 text-[15px]">
                        <div className="text-gray-700 font-medium">{order.users?.shop_name || order.users?.full_name || '—'}</div>
                        {order.users?.shop_name && order.users?.full_name && (
                          <div className="text-xs text-gray-400">{order.users.full_name}</div>
                        )}
                      </td>
                      <td className="px-6 py-3.5 text-gray-600 font-medium">
                        PKR {Number(order.total_amount).toLocaleString()}
                      </td>
                      <td className="px-6 py-3.5 whitespace-nowrap">
                        <input
                          type="date"
                          defaultValue={order.order_date || order.created_at?.split('T')[0]}
                          onBlur={(e) => handleChangeOrderDate(order, e.target.value)}
                          title="Click to change order date"
                          className="border border-gray-200 rounded-md px-2 py-1 text-xs text-gray-600 focus:outline-none focus:ring-1 focus:ring-navy focus:border-navy bg-transparent hover:border-navy/40 cursor-pointer"
                        />
                      </td>
                      <td className="px-6 py-3.5">
                        <StatusBadge status={order.status} />
                      </td>
                      <td className="px-6 py-3.5">
                        <SourceBadge role={order.created_by_role} />
                        {order.salesmen?.full_name && (
                          <div className="text-xs text-gray-400 mt-0.5">{order.salesmen.full_name}</div>
                        )}
                      </td>
                      <td className="px-6 py-3.5 text-gray-600 text-xs">
                        {order.drivers?.full_name ? (
                          <div>
                            <p className="font-medium text-navy text-[13px]">{order.drivers.full_name}</p>
                            <p className="text-gray-400">{order.car_number || order.drivers.car_number || '—'}</p>
                          </div>
                        ) : (
                          <span className="text-gray-300">—</span>
                        )}
                      </td>
                      {tab !== 'delivered' && <td className="px-6 py-3.5">
                        {(() => {
                          const nextOptions = availableNextStatuses(order.status);
                          return nextOptions.length === 0 ? (
                            <span className="text-xs text-gray-400 italic">No further changes</span>
                          ) : (
                            <select
                              value={order.status}
                              disabled={updatingId === order.id}
                              onChange={(e) => handleStatusChange(order, e.target.value)}
                              className="border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy-chip focus:border-navy transition-shadow"
                            >
                              <option value={order.status}>{order.status}</option>
                              {nextOptions.map((status) => (
                                <option key={status} value={status}>{status}</option>
                              ))}
                            </select>
                          );
                        })()}
                      </td>}
                      <td className="px-6 py-3.5">
                        {order.invoice_deleted_at ? (
                          <span
                            title={`Deleted ${new Date(order.invoice_deleted_at).toLocaleString()}`}
                            className="inline-block px-3 py-1 rounded-full text-xs font-semibold capitalize bg-red-100 text-red-800"
                          >
                            Deleted
                          </span>
                        ) : order.invoice_generated_at ? (
                          <div className="flex items-center gap-1.5">
                            <button
                              onClick={() => setPrintRateOrder(order)}
                              disabled={pdfLoadingId === order.id}
                              title="Print / re-generate this invoice"
                              className="flex items-center gap-1.5 bg-navy hover:bg-navy/90 disabled:opacity-60 text-white text-xs font-medium px-3 py-2 rounded-lg transition-colors"
                            >
                              <Printer size={14} />
                              {pdfLoadingId === order.id ? 'Generating...' : 'Print'}
                            </button>
                            {order.status === 'delivered' && (
                              <button
                                onClick={() => openEditInvoice(order)}
                                disabled={editInvoiceLoadingId === order.id}
                                title="Record a return and download an updated invoice"
                                className="flex items-center gap-1.5 bg-orange hover:bg-orange/90 disabled:opacity-60 text-white text-xs font-medium px-3 py-2 rounded-lg transition-colors"
                              >
                                <FileDown size={14} />
                                {editInvoiceLoadingId === order.id ? 'Loading...' : 'Edit Invoice'}
                              </button>
                            )}
                            {canDeleteInvoices && (
                              <button
                                onClick={() => handleDeleteInvoice(order)}
                                title="Delete this invoice (super admin only)"
                                className="flex items-center gap-1.5 bg-red-50 hover:bg-red-100 text-red-600 text-xs font-medium px-2.5 py-2 rounded-lg transition-colors"
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5">
                            {/* Dispatched: one Print button, same as an invoiced order. If the
                                invoice wasn't made at dispatch, it runs the same check-order /
                                tax / conveyance steps first, then downloads it. */}
                            {order.status === 'dispatched' && (
                              <button
                                onClick={() => handleInvoice(order)}
                                disabled={pdfLoadingId === order.id}
                                title="Print invoice"
                                className="flex items-center gap-1.5 bg-navy hover:bg-navy/90 disabled:opacity-60 text-white text-xs font-medium px-3 py-2 rounded-lg transition-colors"
                              >
                                <Printer size={14} />
                                {pdfLoadingId === order.id ? 'Generating...' : 'Print'}
                              </button>
                            )}
                            {order.status === 'delivered' && (
                              <button
                                onClick={() => setPrintRateOrder(order)}
                                disabled={pdfLoadingId === order.id}
                                title="Preview invoice PDF"
                                className="flex items-center gap-1.5 bg-gray-100 hover:bg-gray-200 disabled:opacity-60 text-gray-700 text-xs font-medium px-3 py-2 rounded-lg transition-colors"
                              >
                                <Eye size={14} />
                                {pdfLoadingId === order.id ? '...' : 'Print'}
                              </button>
                            )}
                            {order.status === 'delivered' && (
                              <button
                                onClick={() => openEditInvoice(order)}
                                disabled={editInvoiceLoadingId === order.id}
                                title="Record a return and download an updated invoice"
                                className="flex items-center gap-1.5 bg-orange hover:bg-orange/90 disabled:opacity-60 text-white text-xs font-medium px-3 py-2 rounded-lg transition-colors"
                              >
                                <FileDown size={14} />
                                {editInvoiceLoadingId === order.id ? 'Loading...' : 'Edit Invoice'}
                              </button>
                            )}
                            {(order.status === 'confirmed' || order.status === 'preparing') && (
                              <button
                                onClick={() => handleEditOrderDirect(order)}
                                disabled={pdfLoadingId === order.id}
                                title="Edit order items"
                                className="flex items-center gap-1.5 bg-indigo-50 hover:bg-indigo-100 disabled:opacity-60 text-indigo-700 text-xs font-medium px-3 py-2 rounded-lg transition-colors"
                              >
                                <Pencil size={14} />
                                {pdfLoadingId === order.id ? 'Loading...' : 'Edit Order'}
                              </button>
                            )}
                            {canDeleteInvoices && (
                              <button
                                onClick={() => handleDeleteInvoice(order)}
                                title="Delete this order (super admin only)"
                                className="flex items-center gap-1.5 bg-red-50 hover:bg-red-100 text-red-600 text-xs font-medium px-2.5 py-2 rounded-lg transition-colors"
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="px-6 py-4 border-t border-gray-100 flex justify-between items-center flex-wrap gap-3">
              <span className="text-xs text-gray-400">
                Showing {(page - 1) * PAGE_SIZE + 1} to {Math.min(page * PAGE_SIZE, filtered.length)} of {filtered.length} entries
              </span>
              <div className="flex gap-1.5">
                <button
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={page === 1}
                  className="px-3 py-1.5 border border-gray-200 rounded-md text-gray-500 text-sm hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Prev
                </button>
                {Array.from({ length: totalPages }).map((_, i) => (
                  <button
                    key={i}
                    onClick={() => setPage(i + 1)}
                    className={`px-3 py-1.5 rounded-md text-sm border ${
                      page === i + 1 ? 'bg-navy text-white border-navy' : 'border-gray-200 text-gray-500 hover:bg-gray-50'
                    }`}
                  >
                    {i + 1}
                  </button>
                ))}
                <button
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  disabled={page === totalPages}
                  className="px-3 py-1.5 border border-gray-200 rounded-md text-gray-500 text-sm hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Next
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {showCreateOrder && (
        <Modal title="Create Order" onClose={() => { setShowCreateOrder(false); setCustomerCustomPrices({}); }}>
          <form onSubmit={handleCreateOrder} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Customer *</label>
              <CustomerSelect
                value={orderForm.customer_id}
                customers={customers}
                placeholder="Search or select customer..."
                onChange={(e) => {
                  const selected = customers.find((c) => c.id === e.target.value);
                  setOrderForm({
                    ...orderForm,
                    customer_id: e.target.value,
                    // Pre-fills from the customer's saved shop address (set
                    // via the mobile app's shop-location picker) so admin
                    // doesn't have to retype it for every order — still
                    // freely editable below if this particular delivery
                    // needs to go somewhere else.
                    delivery_address: selected?.shop_address || '',
                  });
                  loadCustomerPricing(e.target.value);
                }}
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Products *</label>
              <div className="space-y-2">
                {orderForm.items.map((item, i) => (
                  <div key={i} className="flex gap-2">
                    <SearchSelect
                      className="flex-1 min-w-0"
                      value={item.product_id}
                      onChange={(e) => updateItem(i, 'product_id', e.target.value)}
                      placeholder="Search product…"
                      noun="products"
                      options={products.map((p) => ({
                        value: p.id,
                        label: `${p.name} — PKR ${getEffectivePrice(p).toLocaleString()}${p.id in customerCustomPrices ? ' (custom price)' : ''}`,
                        sub: `Stock: ${p.stock_quantity} ${p.unit || ''}`,
                      }))}
                    />
                    {(() => {
                      const prod = products.find((pr) => pr.id === item.product_id);
                      if (!(prod && isGroutProduct(prod))) return null;
                      const n = Object.keys(item.colors || {}).length;
                      return (
                        <button
                          type="button"
                          onClick={() => setColourRow(i)}
                          className="flex-shrink-0 px-3 h-9 rounded-lg border border-teal-500 text-teal-700 text-sm font-semibold hover:bg-teal-50 flex items-center gap-2"
                        >
                          <span className="flex -space-x-1">
                            {Object.keys(item.colors || {}).slice(0, 4).map((c) => (
                              <span key={c} className="w-3.5 h-3.5 rounded-full border border-white ring-1 ring-gray-300" style={{ backgroundColor: groutHex(c) }} />
                            ))}
                          </span>
                          {n === 0 ? 'Choose colours' : `${item.quantity} pkt · ${n} colour${n > 1 ? 's' : ''}`}
                        </button>
                      );
                    })()}
                    {!(products.find((pr) => pr.id === item.product_id) && isGroutProduct(products.find((pr) => pr.id === item.product_id))) && (<>
                    <button
                      type="button"
                      onClick={() => stepItemQty(i, -QTY_STEP)}
                      className="flex-shrink-0 w-8 h-9 rounded-lg border border-gray-300 text-gray-600 hover:bg-gray-50 flex items-center justify-center"
                      aria-label={`Minus ${QTY_STEP}`}
                    >
                      <Minus size={14} />
                    </button>
                    <input
                      type="number"
                      min={1}
                      value={item.quantity}
                      onChange={(e) => updateItem(i, 'quantity', e.target.value)}
                      className="w-20 flex-shrink-0 border border-gray-300 rounded-lg px-3 py-2 text-sm text-center focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy"
                    />
                    <button
                      type="button"
                      onClick={() => stepItemQty(i, QTY_STEP)}
                      className="flex-shrink-0 w-8 h-9 rounded-lg border border-gray-300 text-gray-600 hover:bg-gray-50 flex items-center justify-center"
                      aria-label={`Plus ${QTY_STEP}`}
                    >
                      <Plus size={14} />
                    </button>
                    </>)}
                    <button
                      type="button"
                      onClick={() => removeItemRow(i)}
                      disabled={orderForm.items.length === 1}
                      className="flex-shrink-0 text-gray-400 hover:text-red-600 disabled:opacity-30 disabled:cursor-not-allowed px-2"
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                ))}
              </div>
              <button
                type="button"
                onClick={addItemRow}
                className="mt-2 text-sm text-navy font-medium hover:underline flex items-center gap-1"
              >
                <Plus size={14} /> Add another product
              </button>
              {orderFormTotalQty > 0 && (
                <p className={`mt-2 text-xs font-medium ${orderFormTotalQty < MIN_TOTAL_QTY ? 'text-red-600' : 'text-gray-500'}`}>
                  Total quantity: {orderFormTotalQty}
                  {orderFormTotalQty < MIN_TOTAL_QTY && ``}
                </p>
              )}
              {orderFormTotal > 0 && (
                <div className="mt-3 bg-navy-chip/40 border border-navy-chip rounded-lg px-3.5 py-2.5 flex items-center justify-between">
                  <span className="text-sm font-semibold text-navy">Order Total</span>
                  <span className="text-base font-bold text-navy">PKR {orderFormTotal.toLocaleString()}</span>
                </div>
              )}
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Order Date</label>
              <input
                type="date"
                value={orderForm.order_date}
                max={todayStr()}
                onChange={(e) => setOrderForm({ ...orderForm, order_date: e.target.value })}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Delivery Address</label>
              <textarea
                rows={2}
                value={orderForm.delivery_address}
                onChange={(e) => setOrderForm({ ...orderForm, delivery_address: e.target.value })}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Notes</label>
              <textarea
                rows={2}
                value={orderForm.notes}
                onChange={(e) => setOrderForm({ ...orderForm, notes: e.target.value })}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
            </div>

            <div className="flex justify-end gap-3 pt-2">
              <Button type="button" variant="secondary" onClick={() => { setShowCreateOrder(false); setCustomerCustomPrices({}); }}>Cancel</Button>
              <Button type="submit" variant="accent" disabled={creating}>{creating ? 'Creating...' : 'Create Order'}</Button>
            </div>
          </form>
        </Modal>
      )}

      {showCreateOrder && colourRow != null && pickerProduct && (
        <GroutColorPicker
          productName={pickerProduct.name}
          price={getEffectivePrice(pickerProduct)}
          initial={orderForm.items[colourRow]?.colors || {}}
          onConfirm={(colors) => applyColours(colourRow, colors)}
          onClose={() => setColourRow(null)}
        />
      )}

      {selectedOrder && (
        <Modal title={`Order #${selectedOrder.order_number}`} onClose={() => setSelectedOrder(null)}>
          <div className="flex items-center justify-between mb-4">
            <p className="text-xs text-gray-400">{new Date(selectedOrder.created_at).toLocaleDateString('en-GB')}</p>
            <div className="flex items-center gap-2">
              {selectedOrder.priority === 'urgent' && (
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-red-600 text-white">
                  ⚡ URGENT
                </span>
              )}
              <StatusBadge status={selectedOrder.status} />
            </div>
          </div>

          <div className="bg-gray-50 border border-gray-100 rounded-xl px-4 py-3 mb-5 space-y-1">
            <p className="text-sm font-semibold text-navy">{selectedOrder.users?.shop_name || selectedOrder.users?.full_name || '—'}</p>
            {selectedOrder.users?.shop_name && selectedOrder.users?.full_name && (
              <p className="text-xs text-gray-500">{selectedOrder.users.full_name}</p>
            )}
            <p className="text-xs text-gray-500">Phone: {selectedOrder.users?.phone || '—'}</p>
            <p className="text-xs text-gray-500">Address: {selectedOrder.delivery_address || selectedOrder.users?.shop_address || '—'}</p>
          </div>

          {selectedOrder.status === 'cancelled' && selectedOrder.cancellation_reason && (
            <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 mb-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-red-400 mb-1">Cancellation Reason</p>
              <p className="text-sm text-red-700">{selectedOrder.cancellation_reason}</p>
            </div>
          )}

          {(selectedOrder.delivered_bags != null || selectedOrder.returned_bags != null) && (
            <div className={`border rounded-xl px-4 py-3 mb-4 ${
              selectedOrder.status === 'undelivered' ? 'bg-amber-50 border-amber-200' : 'bg-green-50 border-green-200'
            }`}>
              <p className="text-xs font-semibold uppercase tracking-wide text-gray-400 mb-1.5">
                Driver's Delivery Report
              </p>
              <div className="flex gap-4 text-sm flex-wrap">
                <span className="text-green-700 font-semibold">Delivered: {selectedOrder.delivered_bags ?? 0}</span>
                <span className="text-amber-700 font-semibold">Returned/Damaged: {selectedOrder.returned_bags ?? 0}</span>
                {Number(selectedOrder.amount_collected) > 0 && (
                  <span className="text-navy font-semibold">
                    💰 Collected: PKR {Number(selectedOrder.amount_collected).toLocaleString()}
                  </span>
                )}
              </div>
              {selectedOrder.delivery_notes && (
                <p className="text-xs text-gray-600 mt-1.5">📝 {selectedOrder.delivery_notes}</p>
              )}
            </div>
          )}

          <h4 className="text-sm font-semibold text-navy mb-2">Order Items</h4>
          <div className="overflow-x-auto mb-4 border border-gray-100 rounded-xl">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                  <th className="px-4 py-2.5 font-semibold text-xs uppercase tracking-wide">Product</th>
                  <th className="px-4 py-2.5 font-semibold text-xs uppercase tracking-wide">Qty</th>
                  <th className="px-4 py-2.5 font-semibold text-xs uppercase tracking-wide">Unit Price</th>
                  <th className="px-4 py-2.5 font-semibold text-xs uppercase tracking-wide">Total</th>
                </tr>
              </thead>
              <tbody>
                {(selectedOrder.order_items || []).map((item, i) => (
                  <tr key={item.id} className={`border-b border-gray-50 last:border-0 ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                    <td className="px-4 py-2.5 font-medium text-navy">
                      {(() => {
                        const { base, color } = splitLineName(item.product_name);
                        return color ? (
                          <span className="flex items-center gap-2">
                            <span className="w-4 h-4 rounded-full border border-gray-300 flex-shrink-0" style={{ backgroundColor: groutHex(color) }} />
                            <span>{base} <span className="text-gray-500 font-normal">— {color}</span></span>
                          </span>
                        ) : item.product_name;
                      })()}
                    </td>
                    <td className="px-4 py-2.5 text-gray-600">{item.quantity} {item.products?.unit || ''}</td>
                    <td className="px-4 py-2.5 text-gray-600">PKR {Number(item.unit_price).toLocaleString()}</td>
                    <td className="px-4 py-2.5 font-semibold text-navy">PKR {Number(item.subtotal).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                {(() => {
                  const { rows, total } = chargeRows(selectedOrder);
                  return (
                    <>
                      {rows.map(([label, amount], i) => (
                        <tr key={label} className={i === 0 ? 'border-t border-gray-200' : ''}>
                          <td colSpan={3} className="px-4 py-2 text-gray-600 text-sm font-medium">{label}</td>
                          <td className="px-4 py-2 text-gray-700 text-sm font-semibold">PKR {Number(amount).toLocaleString()}</td>
                        </tr>
                      ))}
                      <tr className="bg-navy">
                        <td colSpan={3} className="px-4 py-3 text-white font-semibold text-sm">TOTAL</td>
                        <td className="px-4 py-3 text-orange font-bold text-sm">PKR {Number(total).toLocaleString()}</td>
                      </tr>
                    </>
                  );
                })()}
              </tfoot>
            </table>
          </div>

          {selectedOrder.notes && (
            <div className="bg-orange-50 border border-orange/20 rounded-xl px-4 py-3 mb-4">
              <p className="text-xs text-amber-800">📝 Notes: {selectedOrder.notes}</p>
            </div>
          )}

          <ActivityLog orderId={selectedOrder.id} title="Order activity" />

          <div className="flex justify-end pt-2">
            <Button type="button" variant="secondary" onClick={() => setSelectedOrder(null)}>Close</Button>
          </div>
        </Modal>
      )}

      {showDispatchModal && dispatchingOrder && (
        <Modal title={`Dispatch Order #${dispatchingOrder.order_number}`} onClose={() => setShowDispatchModal(false)}>
          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Select Driver *</label>
              <SearchSelect
                value={dispatchForm.driver_id}
                onChange={(e) => handleDriverSelect(e.target.value)}
                options={driversList.map((d) => ({ value: d.id, label: `${d.full_name}${d.car_number ? ` — ${d.car_number}` : ''}`, sub: d.phone || null }))}
                placeholder="Search driver name or car number…"
                noun="drivers"
              />
              {driversList.length === 0 && (
                <p className="text-xs text-gray-400 mt-1">No drivers in this branch — add one under Drivers first.</p>
              )}
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Car Number</label>
              <input
                type="text"
                value={dispatchForm.car_number}
                onChange={(e) => setDispatchForm({ ...dispatchForm, car_number: e.target.value })}
                placeholder="e.g. KHI-1234"
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Delivery Address</label>
              <input
                type="text"
                value={dispatchForm.delivery_address}
                onChange={(e) => setDispatchForm({ ...dispatchForm, delivery_address: e.target.value })}
                placeholder="Enter delivery address"
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Priority</label>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setDispatchForm({ ...dispatchForm, priority: 'normal' })}
                  className={`flex-1 px-3 py-2.5 rounded-lg text-sm font-semibold border transition-colors ${
                    dispatchForm.priority === 'normal' ? 'bg-navy text-white border-navy' : 'bg-white text-gray-600 border-gray-300'
                  }`}
                >
                  Normal
                </button>
                <button
                  type="button"
                  onClick={() => setDispatchForm({ ...dispatchForm, priority: 'urgent' })}
                  className={`flex-1 px-3 py-2.5 rounded-lg text-sm font-semibold border transition-colors ${
                    dispatchForm.priority === 'urgent' ? 'bg-red-600 text-white border-red-600' : 'bg-white text-gray-600 border-gray-300'
                  }`}
                >
                  Urgent
                </button>
              </div>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Payment</label>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setDispatchForm({ ...dispatchForm, payment_mode: 'cash' })}
                  className={`flex-1 px-3 py-2.5 rounded-lg text-sm font-semibold border transition-colors ${
                    dispatchForm.payment_mode === 'cash' ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white text-gray-600 border-gray-300'
                  }`}
                >
                  Cash
                </button>
                <button
                  type="button"
                  onClick={() => setDispatchForm({ ...dispatchForm, payment_mode: 'credit' })}
                  className={`flex-1 px-3 py-2.5 rounded-lg text-sm font-semibold border transition-colors ${
                    dispatchForm.payment_mode === 'credit' ? 'bg-navy text-white border-navy' : 'bg-white text-gray-600 border-gray-300'
                  }`}
                >
                  Credit
                </button>
              </div>
              <p className="text-xs text-gray-500 mt-1.5">
                {dispatchForm.payment_mode === 'cash'
                  ? 'Cash: customer has paid — when delivered, the ledger shows the order billed and the same amount received.'
                  : 'Credit: when delivered, the order is billed to the customer; the salesman recovers it later.'}
              </p>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Notes</label>
              <textarea
                rows={2}
                value={dispatchForm.dispatch_notes}
                onChange={(e) => setDispatchForm({ ...dispatchForm, dispatch_notes: e.target.value })}
                placeholder="e.g. Paid cash to driver / deliver after 5 pm…"
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
              <p className="text-xs text-gray-400 mt-1">Shown with the order in the customer ledger and, for a cash order, in Salesman Recovery.</p>
            </div>

            <div className="flex justify-end gap-3 pt-2">
              <Button type="button" variant="secondary" onClick={() => setShowDispatchModal(false)}>Cancel</Button>
              <Button type="button" variant="accent" onClick={confirmDispatch} disabled={dispatching} className="flex items-center gap-2">
                <Truck size={15} /> {dispatching ? 'Dispatching...' : 'Confirm Dispatch'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {invoiceOrder && invoiceStep === 0 && (
        <Modal title={`Confirm Order — ${invoiceOrder.order_number}`} onClose={() => setInvoiceOrder(null)}>
          <div className="space-y-4">
            <p className="text-sm text-gray-600">Is this order correct before generating the invoice?</p>

            <div className="bg-gray-50 border border-gray-100 rounded-xl px-4 py-3 space-y-1 text-sm">
              <p className="text-gray-600">Customer: <span className="font-semibold text-navy">{invoiceOrder.users?.shop_name || invoiceOrder.users?.full_name || '—'}</span></p>
              <p className="text-gray-600">Total: <span className="font-semibold text-navy">PKR {Number(invoiceOrder.total_amount).toLocaleString()}</span></p>
            </div>

            <div className="overflow-x-auto border border-gray-100 rounded-xl">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                    <th className="px-4 py-2 font-semibold text-xs uppercase tracking-wide">Product</th>
                    <th className="px-4 py-2 font-semibold text-xs uppercase tracking-wide">Qty</th>
                    <th className="px-4 py-2 font-semibold text-xs uppercase tracking-wide">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {(invoiceOrder.order_items || []).map((item, i) => (
                    <tr key={item.id} className={`border-b border-gray-50 last:border-0 ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                      <td className="px-4 py-2 text-navy font-medium">{item.product_name}</td>
                      <td className="px-4 py-2 text-gray-600">{item.quantity} {item.products?.unit || ''}</td>
                      <td className="px-4 py-2 text-gray-600">PKR {Number(item.subtotal).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex justify-end gap-3 pt-2">
              <Button type="button" variant="secondary" onClick={startEditOrder}>Edit Order</Button>
              <Button type="button" variant="accent" onClick={() => setInvoiceStep(1)}>Yes, It's Right</Button>
            </div>
          </div>
        </Modal>
      )}

      {invoiceOrder && invoiceStep === 'edit' && (
        <Modal title={`Edit Order — ${invoiceOrder.order_number}`} onClose={() => { if (editOrderDirect) { setInvoiceOrder(null); setEditOrderDirect(false); } else { setInvoiceStep(0); } }}>
          <div className="space-y-4">
            <p className="text-sm text-gray-500">Adjust quantities or remove items the customer changed at the last minute.</p>

            <div className="space-y-2">
              {editOrderItems.map((item) => (
                <div key={item.id} className="flex items-center gap-2 border border-gray-200 rounded-lg px-3 py-2.5">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-navy truncate">{item.product_name}</p>
                    <p className="text-xs text-gray-400">PKR {Number(item.unit_price).toLocaleString()} / {item.products?.unit || 'unit'}</p>
                  </div>
                  <input
                    type="number"
                    min="1"
                    value={item.quantity}
                    onChange={(e) => updateEditItemQty(item.id, e.target.value)}
                    className="w-20 flex-shrink-0 border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy"
                  />
                  <span className="text-sm font-semibold text-navy w-24 text-right flex-shrink-0">
                    PKR {(Number(item.unit_price) * (Number(item.quantity) || 0)).toLocaleString()}
                  </span>
                  <button
                    type="button"
                    onClick={() => removeEditItem(item.id)}
                    disabled={editOrderItems.length === 1}
                    className="flex-shrink-0 text-gray-400 hover:text-red-600 disabled:opacity-30 disabled:cursor-not-allowed px-1"
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              ))}
              {editOrderItems.length === 0 && (
                <p className="text-sm text-gray-400 text-center py-4">No items left — an order needs at least one.</p>
              )}
            </div>

            <div className="flex gap-2 items-end border-t border-gray-100 pt-3">
              <div className="flex-1 min-w-0">
                <label className="block text-xs font-medium text-gray-700 mb-1">Add Product</label>
                <SearchSelect
                  value={addProductId}
                  onChange={(e) => setAddProductId(e.target.value)}
                  placeholder="Search product…"
                  noun="products"
                  options={products.map((p) => ({
                    value: p.id,
                    label: `${p.name} — PKR ${getEffectivePrice(p, invoiceOrder?.customer_id).toLocaleString()}${p.id in customerCustomPrices ? ' (custom price)' : ''}`,
                    sub: `Stock: ${p.stock_quantity} ${p.unit || ''}`,
                  }))}
                />
              </div>
              <input
                type="number"
                min="1"
                value={addProductQty}
                onChange={(e) => setAddProductQty(e.target.value)}
                className="w-20 flex-shrink-0 border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy"
              />
              <Button type="button" variant="secondary" onClick={addEditItem} className="flex-shrink-0 flex items-center gap-1.5">
                <Plus size={14} /> Add
              </Button>
            </div>

            <div className="bg-navy-chip/40 border border-navy-chip rounded-lg px-3.5 py-2.5 flex items-center justify-between">
              <span className="text-sm font-semibold text-navy">New Order Total</span>
              <span className="text-base font-bold text-navy">PKR {editOrderTotal.toLocaleString()}</span>
            </div>

            <div className="flex justify-end gap-3 pt-2">
              <Button type="button" variant="secondary" onClick={() => { if (editOrderDirect) { setInvoiceOrder(null); setEditOrderDirect(false); } else { setInvoiceStep(0); } }}>Cancel</Button>
              <Button type="button" variant="accent" onClick={saveOrderEdit} disabled={savingOrderEdit}>
                {savingOrderEdit ? 'Saving...' : 'Save Changes'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {invoiceOrder && invoiceStep === 1 && (
        <Modal title={`Create Invoice — ${invoiceOrder.order_number}`} onClose={() => setInvoiceOrder(null)}>
          <div className="space-y-5">
            {/* ── Invoice Date ── */}
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Invoice Date</label>
              <input
                type="date"
                value={invoiceDate}
                onChange={(e) => setInvoiceDate(e.target.value)}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
              <p className="text-xs text-gray-400 mt-1">Leave blank to use today's date.</p>
            </div>

            {/* ── With / Without Rate ── */}
            <div>
              <p className="text-sm font-medium text-gray-700 mb-2">Show product rates on invoice?</p>
              <div className="flex rounded-lg overflow-hidden border border-gray-300">
                <button
                  type="button"
                  onClick={() => setWithRate(true)}
                  className={`flex-1 py-2.5 text-sm font-semibold transition-colors ${withRate ? 'bg-navy text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                >
                  With Rate
                </button>
                <button
                  type="button"
                  onClick={() => setWithRate(false)}
                  className={`flex-1 py-2.5 text-sm font-semibold transition-colors border-l border-gray-300 ${!withRate ? 'bg-navy text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                >
                  Without Rate
                </button>
              </div>
              <p className="text-xs text-gray-400 mt-1">{withRate ? 'Rate (PKR) and Amount columns will appear.' : 'No pricing shown — delivery challan style.'}</p>
            </div>

            {/* ── Tax choice ── */}
            <div>
              <p className="text-sm font-medium text-gray-700 mb-2">Include 18% sales tax?</p>
              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => chooseTax('with')}
                  className="border-2 border-navy/20 hover:border-navy hover:bg-navy-chip/30 rounded-xl px-4 py-4 text-center transition-colors"
                >
                  <p className="font-semibold text-navy text-sm">With Tax</p>
                  <p className="text-xs text-gray-400 mt-1">Adds 18% sales tax</p>
                </button>
                <button
                  type="button"
                  onClick={() => chooseTax('without')}
                  className="border-2 border-navy/20 hover:border-navy hover:bg-navy-chip/30 rounded-xl px-4 py-4 text-center transition-colors"
                >
                  <p className="font-semibold text-navy text-sm">Without Tax</p>
                  <p className="text-xs text-gray-400 mt-1">Order total only</p>
                </button>
              </div>
            </div>

            <div className="flex justify-end pt-1">
              <Button type="button" variant="secondary" onClick={() => setInvoiceOrder(null)}>Cancel</Button>
            </div>
          </div>
        </Modal>
      )}

      {invoiceOrder && invoiceStep === 2 && (
        <Modal title={`Create Invoice${taxChoice === 'with' ? ' (with Tax)' : ''} — ${invoiceOrder.order_number}`} onClose={() => setInvoiceOrder(null)}>
          <div className="space-y-4">
            <label className="flex items-center gap-2.5 border border-gray-200 rounded-lg px-3.5 py-3 cursor-pointer hover:bg-gray-50">
              <input
                type="checkbox"
                checked={wantsConveyance}
                onChange={(e) => {
                  setWantsConveyance(e.target.checked);
                  setConveyanceError('');
                  if (!e.target.checked) setConveyanceAmount('');
                }}
              />
              <span className="text-sm text-gray-700">Add a conveyance (delivery) charge to this invoice</span>
            </label>

            {wantsConveyance && (
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1.5">Conveyance Amount (PKR) *</label>
                <input
                  type="number"
                  min="1"
                  step="0.01"
                  autoFocus
                  value={conveyanceAmount}
                  onChange={(e) => { setConveyanceAmount(e.target.value); setConveyanceError(''); }}
                  placeholder="e.g. 500"
                  className={`w-full border rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 transition-shadow ${
                    conveyanceError ? 'border-red-400 focus:ring-red-200 focus:border-red-500' : 'border-gray-300 focus:ring-navy focus:border-navy'
                  }`}
                />
                {conveyanceError && <p className="text-xs text-red-600 mt-1.5">{conveyanceError}</p>}
                <p className="text-xs text-gray-400 mt-1.5">Added as its own line on the invoice, on top of the order total{taxChoice === 'with' ? ' and tax' : ''}.</p>
              </div>
            )}

            <div className="flex justify-end gap-3 pt-2">
              <Button type="button" variant="secondary" onClick={() => setInvoiceStep(1)}>Back</Button>
              <Button type="button" variant="accent" onClick={confirmGenerateInvoice} disabled={generatingInvoice} className="flex items-center gap-2">
                <FileDown size={15} /> {generatingInvoice ? 'Generating...' : 'Generate Invoice'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {printRateOrder && (
        <Modal title={`Print Invoice — ${printRateOrder.order_number}`} onClose={() => setPrintRateOrder(null)}>
          <div className="space-y-4">
            <p className="text-sm text-gray-500">Choose how to print this invoice:</p>
            <div className="grid grid-cols-2 gap-3">
              <button
                onClick={() => { const o = printRateOrder; setPrintRateOrder(null); o.invoice_generated_at ? handlePrintInvoice(o, false) : handleViewInvoice(o, false); }}
                className="flex flex-col items-center gap-1 py-4 rounded-xl border-2 border-gray-200 hover:border-navy hover:bg-navy/5 transition-colors text-sm font-semibold text-gray-700"
              >
                <span>Without Rate</span>
                <span className="text-xs font-normal text-gray-400">Delivery challan style</span>
              </button>
              <button
                onClick={() => { const o = printRateOrder; setPrintRateOrder(null); o.invoice_generated_at ? handlePrintInvoice(o, true) : handleViewInvoice(o, true); }}
                className="flex flex-col items-center gap-1 py-4 rounded-xl border-2 border-navy bg-navy text-white hover:bg-navy/90 transition-colors text-sm font-semibold"
              >
                <span>With Rate</span>
                <span className="text-xs font-normal text-white/70">Shows pricing details</span>
              </button>
            </div>
          </div>
        </Modal>
      )}

      {editInvoiceOrder && (
        <Modal title={`Edit Invoice — ${editInvoiceOrder.order_number}`} onClose={() => setEditInvoiceOrder(null)}>
          <div className="space-y-4">
            <div className="bg-gray-50 border border-gray-100 rounded-xl px-4 py-3 space-y-1 text-sm">
              <p className="text-gray-600">Customer: <span className="font-semibold text-navy">{editInvoiceOrder.users?.shop_name || editInvoiceOrder.users?.full_name || '—'}</span></p>
              {editInvoiceOrder.order_items?.length > 1 ? (
                <div className="flex items-center gap-2">
                  <span className="text-gray-600">Item:</span>
                  <select
                    value={editInvoiceItemId}
                    onChange={(e) => { setEditInvoiceItemId(e.target.value); setBagsReturned(''); setBagsReturnedError(''); }}
                    className="border border-gray-300 rounded-md px-2 py-1 text-xs bg-white focus:outline-none focus:ring-1 focus:ring-navy"
                  >
                    {editInvoiceOrder.order_items.map((it) => (
                      <option key={it.id} value={it.id}>{it.product_name} — {it.quantity} {it.products?.unit || ''}</option>
                    ))}
                  </select>
                </div>
              ) : (
                <p className="text-gray-600">
                  Sold: <span className="font-semibold text-navy">{editInvoiceItem?.quantity} {editInvoiceItem?.products?.unit || ''} — {editInvoiceItem?.product_name}</span>
                </p>
              )}
              <p className="text-gray-600">Total: <span className="font-semibold text-navy">PKR {Number(editInvoiceOrder.total_amount).toLocaleString()}</span></p>
              <p className="text-gray-600">Date: <span className="font-semibold text-navy">{new Date(editInvoiceOrder.created_at).toLocaleDateString('en-GB')}</span></p>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">
                {editInvoiceItem?.products?.unit ? `${editInvoiceItem.products.unit.replace(/^\w/, (c) => c.toUpperCase())}s` : 'Units'} Returned *
              </label>
              <input
                type="number"
                min="1"
                step="1"
                max={editInvoiceItem?.quantity}
                autoFocus
                value={bagsReturned}
                onChange={(e) => { setBagsReturned(e.target.value); setBagsReturnedError(''); }}
                placeholder={`Max ${editInvoiceItem?.quantity || 0}`}
                className={`w-full border rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 transition-shadow ${
                  bagsReturnedError ? 'border-red-400 focus:ring-red-200 focus:border-red-500' : 'border-gray-300 focus:ring-navy focus:border-navy'
                }`}
              />
              {bagsReturnedError && <p className="text-xs text-red-600 mt-1.5">{bagsReturnedError}</p>}
            </div>

            <div className="bg-navy-chip/30 border border-navy-chip rounded-xl px-4 py-3">
              <p className="text-xs text-gray-500">Updated Total (after return)</p>
              <p className="text-lg font-bold text-navy">PKR {updatedTotalPreview.toLocaleString()}</p>
              {bagsReturnedNum > 0 && (
                <p className="text-xs text-gray-400 mt-0.5">
                  PKR {Number(editInvoiceOrder.total_amount).toLocaleString()} − ({bagsReturnedNum} × PKR {Number(editInvoiceItem?.unit_price || 0).toLocaleString()}) = PKR {updatedTotalPreview.toLocaleString()}
                </p>
              )}
            </div>

            <div className="flex justify-end gap-3 pt-2">
              <Button type="button" variant="secondary" onClick={() => setEditInvoiceOrder(null)}>Cancel</Button>
              <Button type="button" variant="accent" onClick={confirmGenerateUpdatedInvoice} disabled={savingReturn} className="flex items-center gap-2">
                <FileDown size={15} /> {savingReturn ? 'Saving...' : 'Generate Updated Invoice'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* ── Order Preview Popup ── */}
      {previewOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" onClick={() => setPreviewOrder(null)}>
          <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" />
          <div
            className="relative bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-6 py-4 bg-navy text-white flex-shrink-0">
              <div>
                <p className="text-xs text-white/60 uppercase tracking-wide font-semibold">Order Preview</p>
                <p className="text-lg font-bold">{previewOrder.order_number}</p>
              </div>
              <button onClick={() => setPreviewOrder(null)} className="p-1.5 hover:bg-white/10 rounded-lg transition-colors">
                <X size={18} />
              </button>
            </div>

            {previewOrder.loading ? (
              <div className="flex items-center justify-center py-12 text-gray-400 text-sm">Loading…</div>
            ) : (
              <>
                <div className="px-6 py-3 bg-gray-50 border-b border-gray-100 flex flex-wrap gap-5 flex-shrink-0">
                  <div>
                    <p className="text-[10px] text-gray-400 uppercase tracking-wide">Customer</p>
                    <p className="text-sm font-semibold text-navy">{previewOrder.users?.shop_name || previewOrder.users?.full_name || '—'}</p>
                    {previewOrder.users?.shop_name && previewOrder.users?.full_name && (
                      <p className="text-xs text-gray-400">{previewOrder.users.full_name}</p>
                    )}
                  </div>
                  <div>
                    <p className="text-[10px] text-gray-400 uppercase tracking-wide">Date</p>
                    <p className="text-sm font-semibold text-navy">{previewOrder.order_date || (previewOrder.created_at || '').split('T')[0]}</p>
                  </div>
                  <div>
                    <p className="text-[10px] text-gray-400 uppercase tracking-wide">Status</p>
                    <p className="text-sm font-semibold text-navy capitalize">{previewOrder.status}</p>
                  </div>
                  <div>
                    <p className="text-[10px] text-gray-400 uppercase tracking-wide">Total</p>
                    <p className="text-sm font-bold text-green-700">PKR {Number(previewOrder.order_items ? chargeRows(previewOrder).total : (previewOrder.total_amount || 0)).toLocaleString()}</p>
                  </div>
                  {previewOrder.delivery_address && (
                    <div>
                      <p className="text-[10px] text-gray-400 uppercase tracking-wide">Delivery Address</p>
                      <p className="text-sm text-navy">{previewOrder.delivery_address}</p>
                    </div>
                  )}
                </div>

                <div className="overflow-y-auto flex-1">
                  {(previewOrder.order_items || []).length > 0 ? (
                    <table className="w-full text-sm">
                      <thead className="sticky top-0 bg-gray-50 border-b border-gray-100">
                        <tr className="text-xs text-gray-500 font-semibold uppercase tracking-wide">
                          <th className="px-5 py-3 text-left">#</th>
                          <th className="px-5 py-3 text-left">Product</th>
                          <th className="px-5 py-3 text-left">Unit</th>
                          <th className="px-5 py-3 text-right">Qty</th>
                          <th className="px-5 py-3 text-right">Rate</th>
                          <th className="px-5 py-3 text-right">Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(previewOrder.order_items || []).map((it, i) => (
                          <tr key={it.id || i} className={`border-b border-gray-50 ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                            <td className="px-5 py-3 text-gray-400">{i + 1}</td>
                            <td className="px-5 py-3 font-medium text-navy">{it.product_name}</td>
                            <td className="px-5 py-3 text-gray-500">{it.products?.unit || '—'}</td>
                            <td className="px-5 py-3 text-right font-semibold">{Number(it.quantity).toLocaleString()}</td>
                            <td className="px-5 py-3 text-right text-gray-600">PKR {Number(it.unit_price).toLocaleString()}</td>
                            <td className="px-5 py-3 text-right font-bold text-green-700">PKR {Number(it.subtotal).toLocaleString()}</td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        {chargeRows(previewOrder).rows.map(([label, amount]) => (
                          <tr key={label} className="border-t border-gray-100">
                            <td colSpan={5} className="px-5 py-2 text-gray-600 text-xs font-medium">{label}</td>
                            <td className="px-5 py-2 text-right text-gray-700 text-sm font-semibold">PKR {Number(amount).toLocaleString()}</td>
                          </tr>
                        ))}
                        <tr className="bg-navy">
                          <td colSpan={5} className="px-5 py-3 text-white font-bold text-xs">TOTAL</td>
                          <td className="px-5 py-3 text-right text-white font-bold">PKR {Number(chargeRows(previewOrder).total).toLocaleString()}</td>
                        </tr>
                      </tfoot>
                    </table>
                  ) : (
                    <p className="text-sm text-gray-400 text-center py-8">No item details available.</p>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
