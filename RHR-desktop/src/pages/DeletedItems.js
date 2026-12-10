import React, { useEffect, useState } from 'react';
import { navCityFor } from '../utils/navCity';
import { Trash2, ShoppingCart, Boxes, Wallet, Package, Receipt, Landmark } from 'lucide-react';
import api, { getCurrentUser } from '../services/api';
import PageHeader from '../components/PageHeader';
import EmptyState from '../components/EmptyState';
import { SkeletonTable } from '../components/Skeleton';
import CityFilter from '../components/CityFilter';
import { fetchAllCities } from '../utils/multiCityFetch';
import { cityNameOf } from '../utils/ledgerPdf';

// Same code -> pretty-label mapping as production/RawMaterials.jsx —
// raw_materials.category stores lowercase codes, not the names shown there.
const CATEGORY_LABEL = { binder: 'Cement', filler: 'Sand/Bajri', chemical: 'Chemicals', pigment: 'Pigments', packaging: 'Packaging', other: 'Other' };
const METHOD_LABEL = { cash: 'Cash', cash_order: 'Cash (order)', bank: 'Bank / Online', bank_transfer: 'Bank / Online', cheque: 'Cheque', vendor_transfer: 'Vendor Transfer' };

const TABS = [
  { key: 'orders', label: 'Orders & Invoices', icon: ShoppingCart, endpoint: '/orders/deleted-invoices' },
  { key: 'payments', label: 'Payments', icon: Wallet, endpoint: '/recovery/deleted' },
  { key: 'expenses', label: 'Expenses', icon: Receipt, endpoint: '/recovery/deleted-records', params: { type: 'expense' }, noun: 'expenses' },
  { key: 'deposits', label: 'Deposits', icon: Landmark, endpoint: '/recovery/deleted-records', params: { type: 'cash_closing' }, noun: 'deposits' },
  { key: 'products', label: 'Products', icon: Package, endpoint: '/products/deleted' },
  { key: 'materials', label: 'Raw Materials', icon: Boxes, endpoint: '/production/materials/deleted' },
];

const fmtDateTime = (v) => (v ? new Date(v).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const TH = ({ children, right }) => <th className={`px-5 py-3 font-semibold text-xs uppercase tracking-wide ${right ? 'text-right' : ''}`}>{children}</th>;

// Super-admin audit hub for everything deleted across the app, per city:
// deleted orders/invoices, deleted payments (Salesman Recovery), deleted expenses
// and deposits (archived in deleted_records, phase86), removed
// products and deactivated raw materials — each with who deleted it and why.
export default function DeletedItems() {
  const user = getCurrentUser();
  const defaultCity = navCityFor(user) || (user?.role === 'super_admin' ? '1e5962c6-33a7-460b-913e-9e08db46973a' : user?.companyId); // a clicked notification can open another city
  const [selectedCity, setSelectedCity] = useState(defaultCity);
  const [tab, setTab] = useState('orders');
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const allCities = selectedCity === 'all';

  useEffect(() => {
    loadTabData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, selectedCity]);

  const loadTabData = async () => {
    const t = TABS.find((x) => x.key === tab);
    setLoading(true);
    setError('');
    setRows([]);
    try {
      const data = allCities
        ? await fetchAllCities(t.endpoint, t.params)
        : (await api.get(t.endpoint, { params: { ...t.params, company_id: selectedCity } })).data.data || [];
      setRows(data);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load deleted items.');
    } finally {
      setLoading(false);
    }
  };

  const cityOf = (r) => cityNameOf(r.company_id || r.original_data?.company_id) || '—';
  const total = rows.reduce((s, r) => s + (Number(r.total_amount ?? r.amount) || 0), 0);

  return (
    <div className="p-6">
      <PageHeader
        title="Deleted Items"
        subtitle="Audit record of everything deleted across the app"
        action={<CityFilter selectedCity={selectedCity} onChange={setSelectedCity} />}
      />

      <div className="flex gap-2 mb-6 flex-wrap">
        {TABS.map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
              tab === t.key ? 'bg-navy text-white' : 'bg-white text-gray-600 border border-gray-200 hover:bg-gray-50'
            }`}
          >
            <t.icon size={14} /> {t.label}
          </button>
        ))}
      </div>

      {error && (
        <div className="mb-6 bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm">{error}</div>
      )}

      {!loading && rows.length > 0 && !['products', 'materials'].includes(tab) && (
        <p className="mb-3 text-sm text-gray-600">
          {rows.length} deleted {tab === 'orders' ? 'orders / invoices' : (TABS.find((t) => t.key === tab).noun || 'payments')} · total <span className="font-semibold text-red-600">PKR {total.toLocaleString()}</span>
          <span className="text-gray-400"> — none of these count in sales, recovery, ledgers or bank any more.</span>
        </p>
      )}

      <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden">
        {loading ? (
          <SkeletonTable rows={6} cols={6} />
        ) : rows.length === 0 ? (
          <EmptyState icon={Trash2} title={`No deleted ${TABS.find((t) => t.key === tab).label.toLowerCase()}`} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              {tab === 'orders' && (
                <>
                  <thead><tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                    {allCities && <TH>City</TH>}<TH>Order #</TH><TH>Customer</TH><TH right>Amount</TH><TH>Status when deleted</TH><TH>Deleted At</TH><TH>Deleted By</TH><TH>Reason</TH>
                  </tr></thead>
                  <tbody>
                    {rows.map((inv, i) => (
                      <tr key={inv.id} className={`border-b border-gray-50 last:border-0 ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                        {allCities && <td className="px-5 py-3 text-gray-500">{cityOf(inv)}</td>}
                        <td className="px-5 py-3 font-medium text-navy whitespace-nowrap">{inv.order_number || '—'}</td>
                        <td className="px-5 py-3 text-gray-600">{inv.customer_name || '—'}</td>
                        <td className="px-5 py-3 text-right font-semibold text-red-600 whitespace-nowrap">PKR {Number(inv.total_amount || 0).toLocaleString()}</td>
                        <td className="px-5 py-3 text-gray-500 capitalize">{inv.original_data?.status || '—'}</td>
                        <td className="px-5 py-3 text-gray-500 whitespace-nowrap">{fmtDateTime(inv.deleted_at)}</td>
                        <td className="px-5 py-3 text-gray-600">{inv.deleted_by_user?.full_name || '—'}</td>
                        <td className={`px-5 py-3 text-gray-500 ${!inv.reason ? 'italic' : ''}`}>{inv.reason || 'no reason given'}</td>
                      </tr>
                    ))}
                  </tbody>
                </>
              )}

              {tab === 'payments' && (
                <>
                  <thead><tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                    {allCities && <TH>City</TH>}<TH>Payment Date</TH><TH>Customer</TH><TH>Salesman</TH><TH>Method</TH><TH right>Amount</TH><TH>Deleted At</TH><TH>Deleted By</TH><TH>Reason</TH>
                  </tr></thead>
                  <tbody>
                    {rows.map((r, i) => (
                      <tr key={r.id} className={`border-b border-gray-50 last:border-0 ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                        {allCities && <td className="px-5 py-3 text-gray-500">{cityOf(r)}</td>}
                        <td className="px-5 py-3 text-gray-500 whitespace-nowrap">{r.recovery_date ? new Date(r.recovery_date + 'T00:00:00').toLocaleDateString('en-GB') : '—'}</td>
                        <td className="px-5 py-3 font-medium text-navy">{r.customer}</td>
                        <td className="px-5 py-3 text-gray-600">{r.salesman}</td>
                        <td className="px-5 py-3 text-gray-600 whitespace-nowrap">
                          {METHOD_LABEL[r.method] || r.method}
                          {r.vendor && <span className="block text-[11px] text-gray-400">to {r.vendor}</span>}
                          {r.cheque_number && <span className="block text-[11px] text-gray-400">#{r.cheque_number}</span>}
                        </td>
                        <td className="px-5 py-3 text-right font-semibold text-red-600 whitespace-nowrap">PKR {Number(r.amount).toLocaleString()}</td>
                        <td className="px-5 py-3 text-gray-500 whitespace-nowrap">{fmtDateTime(r.removed_at)}</td>
                        <td className="px-5 py-3 text-gray-600">{r.removed_by || '—'}</td>
                        <td className={`px-5 py-3 text-gray-500 ${!r.reason ? 'italic' : ''}`}>{r.reason || 'no reason given'}</td>
                      </tr>
                    ))}
                  </tbody>
                </>
              )}

              {(tab === 'expenses' || tab === 'deposits') && (
                <>
                  <thead><tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                    {allCities && <TH>City</TH>}<TH>{tab === 'expenses' ? 'Expense Date' : 'Deposit Date'}</TH><TH>{tab === 'expenses' ? 'Details' : 'Salesman / Driver'}</TH><TH>{tab === 'expenses' ? 'Paid From' : 'Deposited To'}</TH>{tab === 'deposits' && <TH>Status when deleted</TH>}<TH right>Amount</TH><TH>Deleted At</TH><TH>Deleted By</TH><TH>Reason</TH>
                  </tr></thead>
                  <tbody>
                    {rows.map((r, i) => (
                      <tr key={r.id} className={`border-b border-gray-50 last:border-0 ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                        {allCities && <td className="px-5 py-3 text-gray-500">{cityOf(r)}</td>}
                        <td className="px-5 py-3 text-gray-500 whitespace-nowrap">{r.record_date ? new Date(r.record_date + 'T00:00:00').toLocaleDateString('en-GB') : '—'}</td>
                        <td className="px-5 py-3 font-medium text-navy">
                          {tab === 'expenses' ? r.description : (r.person || '—')}
                          {tab === 'expenses' && r.person && <span className="block text-[11px] text-gray-400">{r.person}</span>}
                        </td>
                        <td className="px-5 py-3 text-gray-600 whitespace-nowrap capitalize">{r.bank || METHOD_LABEL[r.method] || r.method || '—'}</td>
                        {tab === 'deposits' && <td className="px-5 py-3 text-gray-500 capitalize">{r.status || '—'}</td>}
                        <td className="px-5 py-3 text-right font-semibold text-red-600 whitespace-nowrap">PKR {Number(r.amount).toLocaleString()}</td>
                        <td className="px-5 py-3 text-gray-500 whitespace-nowrap">{fmtDateTime(r.removed_at)}</td>
                        <td className="px-5 py-3 text-gray-600">{r.removed_by || '—'}</td>
                        <td className={`px-5 py-3 text-gray-500 ${!r.reason ? 'italic' : ''}`}>{r.reason || 'no reason given'}</td>
                      </tr>
                    ))}
                  </tbody>
                </>
              )}

              {tab === 'products' && (
                <>
                  <thead><tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                    {allCities && <TH>City</TH>}<TH>Product</TH><TH>Category</TH><TH>Unit</TH><TH right>Price</TH><TH right>Stock at Deletion</TH>
                  </tr></thead>
                  <tbody>
                    {rows.map((p, i) => (
                      <tr key={p.id} className={`border-b border-gray-50 last:border-0 ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                        {allCities && <td className="px-5 py-3 text-gray-500">{cityOf(p)}</td>}
                        <td className="px-5 py-3 font-medium text-navy">{p.name}</td>
                        <td className="px-5 py-3 text-gray-600">{p.categories?.name || '—'}</td>
                        <td className="px-5 py-3 text-gray-600">{p.unit || '—'}</td>
                        <td className="px-5 py-3 text-right text-gray-700">PKR {Number(p.price || 0).toLocaleString()}</td>
                        <td className="px-5 py-3 text-right text-gray-700">{Number(p.stock_quantity || 0).toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </>
              )}

              {tab === 'materials' && (
                <>
                  <thead><tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                    {allCities && <TH>City</TH>}<TH>Material Name</TH><TH>Category</TH><TH>Unit</TH><TH right>Stock at Deletion</TH>
                  </tr></thead>
                  <tbody>
                    {rows.map((m, i) => (
                      <tr key={m.id} className={`border-b border-gray-50 last:border-0 ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                        {allCities && <td className="px-5 py-3 text-gray-500">{cityOf(m)}</td>}
                        <td className="px-5 py-3 font-medium text-navy">{m.name}</td>
                        <td className="px-5 py-3 text-gray-600">{CATEGORY_LABEL[m.category] || m.category}</td>
                        <td className="px-5 py-3 text-gray-600">{m.unit}</td>
                        <td className="px-5 py-3 text-right text-gray-700">{Number(m.stock).toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </>
              )}
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
