import React, { useEffect, useState } from 'react';
import { navCityFor } from '../utils/navCity';
import { Tag, Boxes, Download, PackageSearch } from 'lucide-react';
import api, { getCurrentUser } from '../services/api';
import PageHeader from '../components/PageHeader';
import EmptyState from '../components/EmptyState';
import { SkeletonTable } from '../components/Skeleton';
import { useToast } from '../components/Toast';
import CityFilter from '../components/CityFilter';
import DateRangeFilter from '../components/DateRangeFilter';
import { CITY_IDS, groupByName } from '../utils/multiCityFetch';
import { exportTableToExcel } from './production/exportUtils';

const TABS = [
  { key: 'products', label: 'Finished Products', icon: Tag },
  { key: 'materials', label: 'Raw Materials', icon: Boxes }
];

// Same code->label mapping as production/RawMaterials.jsx — raw_materials.category
// stores lowercase codes ('binder', 'filler', ...), not the pretty names shown
// in the UI there, so this needs to match or a material would show a
// different category name here than on the Raw Materials page itself.
const CATEGORY_LABEL = { binder: 'Cement', filler: 'Sand/Bajri', chemical: 'Chemicals', pigment: 'Pigments', other: 'Other' };

// Finished products come from the stock history (product_stock_logs):
// Opening + In (added / production / transfer) − Out (delivered sales / transfer) = Closing.
// Closing can be minus when goods were delivered without stock entered.
export default function StockReports() {
  const toast = useToast();
  const user = getCurrentUser();
  const defaultCity = navCityFor(user) || (user?.role === 'super_admin' ? '1e5962c6-33a7-460b-913e-9e08db46973a' : user?.companyId); // a clicked notification can open another city // KHI default
  const [selectedCity, setSelectedCity] = useState(defaultCity);
  const [activeTab, setActiveTab] = useState('products');
  // "This Month" by default, matching the Quick Filter's default pill
  // (was all-time/blank — every other report page already defaults to
  // a bounded range, so this brings Stock Reports in line with them).
  const [dateFrom, setDateFrom] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1).toISOString().split('T')[0];
  });
  const [dateTo, setDateTo] = useState(() => new Date().toISOString().split('T')[0]);
  const [products, setProducts] = useState([]);
  const [materials, setMaterials] = useState([]);
  const [conversions, setConversions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [historyOf, setHistoryOf] = useState(null);

  useEffect(() => {
    loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCity, activeTab, dateFrom, dateTo]);

  // Per-material purchase/consumption unit rule (see
  // production/RawMaterials.jsx's Unit Conversion modal) — lets the
  // Raw Materials tab show stock in both units, same as that page does.
  useEffect(() => {
    if (activeTab !== 'materials' || selectedCity === 'all') { setConversions([]); return; }
    api.get('/production/unit-conversions', { params: { company_id: selectedCity } })
      .then((r) => setConversions(r.data.data || []))
      .catch(() => setConversions([]));
  }, [activeTab, selectedCity]);

  const conversionByMaterial = Object.fromEntries(conversions.map((c) => [c.raw_material_id, c]));

  const loadData = async () => {
    setLoading(true);
    setError('');
    try {
      const dateParams = { ...(dateFrom ? { from: dateFrom } : {}), ...(dateTo ? { to: dateTo } : {}) };
      const endpoint = activeTab === 'products' ? '/products/reports/stock' : '/production/materials/stock-report';
      const sumFields = ['opening', 'stockIn', 'stockOut', 'closingBalance', 'minLevel', 'in_production', 'in_manual', 'in_transfer', 'in_returned', 'out_sales', 'out_transfer', 'out_other', 'in_purchase', 'in_added', 'out_production'];

      let data;
      if (selectedCity === 'all') {
        const results = await Promise.all(
          CITY_IDS.map((id) => api.get(endpoint, { params: { ...dateParams, company_id: id } }))
        );
        data = groupByName(results.flatMap((r) => r.data.data || []), sumFields);
      } else {
        const res = await api.get(endpoint, { params: { ...dateParams, company_id: selectedCity } });
        data = res.data.data || [];
      }

      if (activeTab === 'products') setProducts(data);
      else setMaterials(data);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load stock report.');
    } finally {
      setLoading(false);
    }
  };

  const handleExport = () => {
    const rangeLabel = dateFrom || dateTo ? `${dateFrom || 'start'}_to_${dateTo || 'now'}` : 'all-time';
    if (activeTab === 'products') {
      if (products.length === 0) { toast.error('Nothing to export.'); return; }
      exportTableToExcel({
        sheetName: 'Finished Products Stock',
        head: ['Product Name', 'Category', 'Unit', 'Opening', 'Produced', 'Added', 'Transfer In', 'Returned', 'Total In', 'Sold', 'Transfer Out', 'Removed', 'Total Out', 'Closing Balance', 'Status'],
        rows: products.map((p) => [
          p.name, p.category || '—', p.unit, p.opening, p.in_production, p.in_manual, p.in_transfer, p.in_returned, p.stockIn,
          p.out_sales, p.out_transfer, p.out_other, p.stockOut, p.closingBalance, productStatus(p).label
        ]),
        filename: `stock-report-products-${rangeLabel}`
      });
    } else {
      if (materials.length === 0) { toast.error('Nothing to export.'); return; }
      exportTableToExcel({
        sheetName: 'Raw Materials Stock',
        head: ['Material Name', 'Category', 'Unit', 'Opening', 'Bought', 'Added', 'Returned', 'Total In', 'Used in Production', 'Removed', 'Total Out', 'Closing Balance', 'Min Level', 'Status'],
        rows: materials.map((m) => [
          m.name, CATEGORY_LABEL[m.category] || m.category || '—', m.unit, m.opening, m.in_purchase, m.in_added, m.in_returned, m.stockIn, m.out_production, m.out_other, m.stockOut, m.closingBalance, m.minLevel,
          materialStatus(m).label
        ]),
        filename: `stock-report-materials-${rangeLabel}`
      });
    }
  };

  return (
    <div className="p-6">
      <PageHeader
        title="Stock Reports"
        subtitle="Finished products and raw materials — stock in/out history with closing balance"
        action={
          <div className="flex items-center gap-3">
            <CityFilter selectedCity={selectedCity} onChange={setSelectedCity} />
            <button
              onClick={handleExport}
              className="flex items-center gap-1.5 bg-navy hover:bg-navy/90 text-white text-sm font-medium px-4 py-2.5 rounded-lg transition-colors"
            >
              <Download size={15} /> Export Excel
            </button>
          </div>
        }
      />

      <div className="flex gap-2 mb-4">
        {TABS.map((t) => {
          const Icon = t.icon;
          return (
            <button
              key={t.key}
              onClick={() => setActiveTab(t.key)}
              className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                activeTab === t.key ? 'bg-navy text-white' : 'bg-white text-gray-600 border border-gray-200 hover:bg-gray-50'
              }`}
            >
              <Icon size={15} /> {t.label}
            </button>
          );
        })}
      </div>

      <DateRangeFilter from={dateFrom} to={dateTo} onApply={(from, to) => { setDateFrom(from); setDateTo(to); }} />

      {error && (
        <div className="mb-6 bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-xl text-sm">{error}</div>
      )}

      {loading ? (
        <SkeletonTable rows={6} cols={7} />
      ) : activeTab === 'products' ? (
        <ProductsStockTable products={products} onOpen={selectedCity === 'all' ? null : setHistoryOf} />
      ) : (
        <MaterialsStockTable materials={materials} conversionByMaterial={conversionByMaterial} onOpen={selectedCity === 'all' ? null : (m) => setHistoryOf({ ...m, kind: 'materials' })} />
      )}

      {historyOf && <StockHistoryModal product={historyOf} kind={historyOf.kind || 'products'} from={dateFrom} to={dateTo} onClose={() => setHistoryOf(null)} />}
    </div>
  );
}

function materialStatus(m) {
  if (Number(m.closingBalance) <= 0) return { label: 'Out of Stock', classes: 'bg-red-50 text-red-600' };
  if (m.minLevel > 0 && Number(m.closingBalance) <= Number(m.minLevel)) return { label: 'Low Stock', classes: 'bg-orange/10 text-orange' };
  return { label: 'Good', classes: 'bg-emerald-50 text-emerald-700' };
}

const fmtQ = (n) => Number(n || 0).toLocaleString();
const subParts = (parts) => parts.filter(([, v]) => Number(v)).map(([l, v]) => `${l} ${fmtQ(v)}`).join(' · ');
const productStatus = (p) => (p.closingBalance > 0 ? { label: 'In Stock', classes: 'bg-emerald-50 text-emerald-700' }
  : p.closingBalance < 0 ? { label: 'Short', classes: 'bg-red-100 text-red-700' } : { label: 'Out of Stock', classes: 'bg-red-50 text-red-600' });
const MOVE_LABEL = { opening: 'Opening stock', manual: 'Stock added', adjustment: 'Adjustment', production: 'Production', production_edit: 'Production corrected',
  production_revert: 'Production reverted', sale: 'Sale (delivered)', order_edit: 'Delivered order edited', invoice_deleted: 'Invoice deleted — returned',
  transfer_out: 'Transfer sent', transfer_in: 'Transfer received', earlier: 'Stock entered earlier',
  in_purchase: 'Purchase', in_added: 'Stock added', in_returned: 'Returned', out_production: 'Used in production', out_other: 'Removed' };

// Opening + In − Out = Closing (from the stock history). Click a product to see every movement.
function ProductsStockTable({ products, onOpen }) {
  if (products.length === 0) {
    return (
      <div className="bg-white rounded-2xl shadow-card border border-gray-100">
        <EmptyState icon={PackageSearch} title="No products found" />
      </div>
    );
  }

  const inStock = products.filter((p) => p.closingBalance > 0).length;
  const short = products.filter((p) => p.closingBalance < 0).length;
  // bags and kg can't be added together — one total line per unit
  const byUnit = {};
  products.forEach((p) => {
    const u = String(p.unit || '—').toLowerCase();
    const t = (byUnit[u] = byUnit[u] || { opening: 0, stockIn: 0, stockOut: 0, closing: 0, n: 0 });
    t.opening += Number(p.opening) || 0; t.stockIn += Number(p.stockIn) || 0; t.stockOut += Number(p.stockOut) || 0; t.closing += Number(p.closingBalance) || 0; t.n += 1;
  });
  const unitRows = Object.entries(byUnit).sort((a, b) => b[1].n - a[1].n);

  return (
    <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
              <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide">Product Name</th>
              <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide">Unit</th>
              <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide text-right">Opening</th>
              <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide text-right">Stock In</th>
              <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide text-right">Stock Out</th>
              <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide text-right">Closing Balance</th>
              <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide">Status</th>
            </tr>
          </thead>
          <tbody>
            {products.map((p, i) => {
              const st = productStatus(p);
              return (
                <tr key={p.id} onClick={() => onOpen && onOpen(p)} title={onOpen ? 'Click to see every stock movement' : ''}
                  className={`border-b border-gray-50 last:border-0 hover:bg-gray-50/80 transition-colors ${onOpen ? 'cursor-pointer' : ''} ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                  <td className="px-5 py-3 font-medium text-navy">{p.name}<span className="block text-[11px] font-normal text-gray-400">{p.category || ''}</span></td>
                  <td className="px-5 py-3 text-gray-600">{p.unit}</td>
                  <td className={`px-5 py-3 text-right ${p.opening < 0 ? 'text-red-600' : 'text-gray-600'}`}>{fmtQ(p.opening)}</td>
                  <td className="px-5 py-3 text-right text-emerald-700 font-medium">
                    +{fmtQ(p.stockIn)}
                    <span className="block text-[11px] font-normal text-gray-400">{subParts([['Prod', p.in_production], ['Added', p.in_manual], ['Transfer', p.in_transfer], ['Returned', p.in_returned]])}</span>
                  </td>
                  <td className="px-5 py-3 text-right text-red-600 font-medium">
                    −{fmtQ(p.stockOut)}
                    <span className="block text-[11px] font-normal text-gray-400">{subParts([['Sold', p.out_sales], ['Transfer', p.out_transfer], ['Removed', p.out_other]])}</span>
                  </td>
                  <td className={`px-5 py-3 text-right font-bold ${p.closingBalance < 0 ? 'text-red-600' : 'text-navy'}`}>{fmtQ(p.closingBalance)} {p.unit}</td>
                  <td className="px-5 py-3">
                    <span className={`inline-block px-2.5 py-1 rounded-full text-[11px] font-semibold ${st.classes}`}>{st.label}</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            {unitRows.map(([u, t]) => (
              <tr key={u} className="bg-gray-50 border-t border-gray-200 font-semibold">
                <td className="px-5 py-2.5 text-navy">Total in {u} <span className="text-xs font-normal text-gray-400">({t.n} products)</span></td>
                <td className="px-5 py-2.5 text-gray-600">{u}</td>
                <td className="px-5 py-2.5 text-right text-gray-600">{fmtQ(t.opening)}</td>
                <td className="px-5 py-2.5 text-right text-emerald-700">+{fmtQ(t.stockIn)}</td>
                <td className="px-5 py-2.5 text-right text-red-600">−{fmtQ(t.stockOut)}</td>
                <td className={`px-5 py-2.5 text-right ${t.closing < 0 ? 'text-red-600' : 'text-navy'}`}>{fmtQ(t.closing)} {u}</td>
                <td />
              </tr>
            ))}
            <tr className="bg-navy">
              <td colSpan={3} className="px-5 py-3 text-white font-semibold text-sm">Total Products: {products.length}</td>
              <td colSpan={2} className="px-5 py-3 text-orange font-semibold text-sm">{inStock} In Stock</td>
              <td colSpan={2} className="px-5 py-3 text-red-300 font-semibold text-sm">{products.length - inStock - short} Out of Stock · {short} Short</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}

function StockHistoryModal({ product, from, to, onClose, kind = 'products' }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    const url = kind === 'materials' ? `/production/materials/${product.id}/stock-history` : `/products/${product.id}/stock-history`;
    api.get(url, { params: { ...(from ? { from } : {}), ...(to ? { to } : {}) } })
      .then((r) => setData(r.data.data)).catch((e) => setErr(e.response?.data?.message || 'Failed to load history.'));
  }, [product.id, from, to, kind]);
  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-3xl max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
        <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center">
          <div>
            <h3 className="font-semibold text-navy">{product.name} — stock history</h3>
            <p className="text-xs text-gray-500">{from || 'start'} → {to || 'today'}</p>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl leading-none">×</button>
        </div>
        <div className="overflow-auto">
          {err ? <p className="p-6 text-sm text-red-600">{err}</p> : !data ? <p className="p-6 text-sm text-gray-500">Loading…</p> : (
            <table className="w-full text-sm">
              <thead><tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100 text-xs uppercase">
                <th className="px-4 py-2">Date</th><th className="px-4 py-2">Type</th><th className="px-4 py-2">Detail</th>
                <th className="px-4 py-2 text-right">In</th><th className="px-4 py-2 text-right">Out</th><th className="px-4 py-2 text-right">Balance</th>
              </tr></thead>
              <tbody>
                <tr className="bg-gray-50/60 border-b border-gray-100"><td className="px-4 py-2" colSpan={5}>Opening balance</td><td className="px-4 py-2 text-right font-semibold">{fmtQ(data.opening)}</td></tr>
                {data.rows.map((r) => (
                  <tr key={r.id} className="border-b border-gray-50">
                    <td className="px-4 py-2 whitespace-nowrap text-gray-500">{new Date(r.date + 'T00:00:00').toLocaleDateString('en-GB')}</td>
                    <td className="px-4 py-2 whitespace-nowrap">{MOVE_LABEL[r.type] || r.type}</td>
                    <td className="px-4 py-2 text-gray-500 text-xs">{r.note}</td>
                    <td className="px-4 py-2 text-right text-emerald-700">{r.in ? `+${fmtQ(r.in)}` : ''}</td>
                    <td className="px-4 py-2 text-right text-red-600">{r.out ? `−${fmtQ(r.out)}` : ''}</td>
                    <td className={`px-4 py-2 text-right font-semibold ${r.balance < 0 ? 'text-red-600' : 'text-navy'}`}>{fmtQ(r.balance)}</td>
                  </tr>
                ))}
                <tr className="bg-navy text-white"><td className="px-4 py-2 font-semibold" colSpan={5}>Closing balance</td><td className="px-4 py-2 text-right font-bold">{fmtQ(data.closing)}</td></tr>
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}

function MaterialsStockTable({ materials, conversionByMaterial = {}, onOpen }) {
  if (materials.length === 0) {
    return (
      <div className="bg-white rounded-2xl shadow-card border border-gray-100">
        <EmptyState icon={PackageSearch} title="No materials found" />
      </div>
    );
  }

  const outOfStock = materials.filter((m) => Number(m.closingBalance) <= 0).length;
  const lowStock = materials.filter((m) => m.minLevel > 0 && Number(m.closingBalance) > 0 && Number(m.closingBalance) <= Number(m.minLevel)).length;

  return (
    <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
              <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Material Name</th>
              <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Category</th>
              <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Unit</th>
              <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Opening</th>
              <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Stock In</th>
              <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Stock Out</th>
              <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Closing Balance</th>
              <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Min Level</th>
              <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Status</th>
            </tr>
          </thead>
          <tbody>
            {materials.map((m, i) => {
              const status = materialStatus(m);
              return (
                <tr key={m.id} onClick={() => onOpen && onOpen(m)} title={onOpen ? 'Click to see every stock movement' : ''}
                  className={`border-b border-gray-50 last:border-0 hover:bg-gray-50/80 transition-colors ${onOpen ? 'cursor-pointer' : ''} ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                  <td className="px-6 py-3.5 font-medium text-navy">{m.name}</td>
                  <td className="px-6 py-3.5 text-gray-600">{CATEGORY_LABEL[m.category] || m.category}</td>
                  <td className="px-6 py-3.5 text-gray-600">{m.unit}</td>
                  <td className={`px-6 py-3.5 text-right ${m.opening < 0 ? 'text-red-600' : 'text-gray-600'}`}>{fmtQ(m.opening)}</td>
                  <td className="px-6 py-3.5 text-right text-emerald-700 font-medium">
                    +{fmtQ(m.stockIn)}
                    <span className="block text-[11px] font-normal text-gray-400">{subParts([['Bought', m.in_purchase], ['Added', m.in_added], ['Returned', m.in_returned]])}</span>
                  </td>
                  <td className="px-6 py-3.5 text-right text-red-600 font-medium">
                    −{fmtQ(m.stockOut)}
                    <span className="block text-[11px] font-normal text-gray-400">{subParts([['Production', m.out_production], ['Removed', m.out_other]])}</span>
                  </td>
                  <td className={`px-6 py-3.5 text-right font-bold ${m.closingBalance < 0 ? 'text-red-600' : 'text-navy'}`}>
                    {Number(m.closingBalance).toLocaleString()} {m.unit}
                    {conversionByMaterial[m.id] && (
                      <span className="block text-[11px] font-normal text-gray-400">
                        ≈ {(Number(m.closingBalance) / Number(conversionByMaterial[m.id].bag_weight)).toFixed(1)} {conversionByMaterial[m.id].purchase_unit}
                      </span>
                    )}
                  </td>
                  <td className="px-6 py-3.5 text-right text-gray-500">{Number(m.minLevel).toLocaleString()} {m.unit}</td>
                  <td className="px-6 py-3.5">
                    <span className={`inline-block px-2.5 py-1 rounded-full text-[11px] font-semibold ${status.classes}`}>
                      {status.label}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="bg-navy">
              <td colSpan={4} className="px-6 py-3 text-white font-semibold text-sm">Total Materials: {materials.length}</td>
              <td colSpan={3} className="px-6 py-3 text-orange font-semibold text-sm">{lowStock} Low Stock</td>
              <td colSpan={2} className="px-6 py-3 text-red-300 font-semibold text-sm">{outOfStock} Out of Stock</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}
