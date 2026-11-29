import React, { useEffect, useMemo, useState } from 'react';
import { ReceiptText, Search, X, ArrowUpDown, BookOpen } from 'lucide-react';
import api, { getCurrentUser } from '../services/api';
import CityFilter from '../components/CityFilter';
import EmptyState from '../components/EmptyState';
import { SkeletonTable } from '../components/Skeleton';
import { exportTableToExcel } from './production/exportUtils';

// Outstanding — what each customer owes right now (sum of their ledger, the same
// figure as the Ledger page and the Dashboard's "Outstanding (Dealers)" card).
const pkr = (n) => `PKR ${Math.round(Number(n) || 0).toLocaleString('en-US')}`;
const dt = (t) => (t ? new Date(t).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');
const daysSince = (t) => (t ? Math.floor((Date.now() - new Date(t).getTime()) / 86400000) : null);

export default function Outstanding({ onViewLedger, initialTab }) {
  const user = getCurrentUser();
  const defaultCity = initialTab?.city || (user?.role === 'super_admin' ? 'all' : user?.companyId);
  const [city, setCity] = useState(defaultCity);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [salesman, setSalesman] = useState('');
  const [show, setShow] = useState('owing'); // owing | credit | all
  const [sort, setSort] = useState({ key: 'outstanding', dir: 'desc' });

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    api.get('/reports/outstanding', { params: city && city !== 'all' ? { company_id: city } : {} })
      .then((res) => alive && setRows(res.data?.data || []))
      .catch((e) => alive && setError(e.response?.data?.message || 'Failed to load outstanding.'))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [city]);

  const salesmen = useMemo(() => [...new Set(rows.map((r) => r.salesman).filter(Boolean))].sort(), [rows]);

  const list = useMemo(() => {
    const q = search.trim().toLowerCase();
    let l = rows.filter((r) => (show === 'owing' ? r.outstanding > 0 : show === 'credit' ? r.outstanding < 0 : r.outstanding !== 0));
    if (salesman) l = l.filter((r) => r.salesman === salesman);
    if (q) l = l.filter((r) => [r.shop_name, r.full_name, r.phone, r.area, r.city, r.salesman].filter(Boolean).join(' ').toLowerCase().includes(q));
    const k = sort.key;
    const val = (r) => (k === 'name' ? (r.shop_name || r.full_name || '').toLowerCase()
      : k === 'last_payment_at' ? (r.last_payment_at ? new Date(r.last_payment_at).getTime() : 0)
      : k === 'limit_used' ? (r.credit_limit ? r.outstanding / r.credit_limit : -1)
      : Number(r[k]) || 0);
    l = [...l].sort((a, b) => (val(a) < val(b) ? -1 : val(a) > val(b) ? 1 : 0) * (sort.dir === 'asc' ? 1 : -1));
    return l;
  }, [rows, search, salesman, show, sort]);

  const totalOwed = rows.reduce((s, r) => s + (r.outstanding > 0 ? r.outstanding : 0), 0);
  const listTotal = list.reduce((s, r) => s + r.outstanding, 0);
  const owingCount = rows.filter((r) => r.outstanding > 0).length;
  const overLimit = rows.filter((r) => r.credit_limit && r.outstanding > r.credit_limit).length;

  const sortBy = (key) => setSort((s) => ({ key, dir: s.key === key && s.dir === 'desc' ? 'asc' : 'desc' }));
  const Th = ({ k, children, right }) => (
    <th className={`px-4 py-3 font-semibold text-xs uppercase tracking-wide ${right ? 'text-right' : ''}`}>
      <button onClick={() => sortBy(k)} className={`inline-flex items-center gap-1 hover:text-navy ${sort.key === k ? 'text-navy' : ''}`}>
        {children} <ArrowUpDown size={11} />
      </button>
    </th>
  );

  const exportExcel = () => exportTableToExcel({
    sheetName: 'Outstanding',
    filename: 'outstanding',
    head: ['#', 'Customer', 'Owner', 'Phone', 'Area', 'Salesman', 'Credit Limit', 'Last Payment', 'Last Payment Amount', 'Outstanding'],
    rows: list.map((r, i) => [
      i + 1, r.shop_name || r.full_name, r.full_name, r.phone || '', r.area || r.city || '',
      r.salesman || '', r.credit_limit ?? '', dt(r.last_payment_at), r.last_payment_amount ?? '', r.outstanding,
    ]),
  });

  return (
    <div className="p-6 lg:p-8 flex flex-col gap-5">
      <div className="flex items-start justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-bold text-navy">Outstanding</h1>
          <p className="text-sm text-gray-500 mt-1">How much each customer owes right now — the same balance as their ledger.</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <CityFilter selectedCity={city} onChange={setCity} />
          <button onClick={exportExcel} className="px-3.5 py-2 rounded-lg text-sm font-semibold border border-gray-200 bg-white text-navy hover:bg-gray-50">Export Excel</button>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5">
          <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">Total Outstanding</p>
          <p className="text-2xl font-bold text-red-600 mt-2">{pkr(totalOwed)}</p>
          <p className="text-xs text-gray-500 mt-1">{owingCount} customers owe money</p>
        </div>
        <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5">
          <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">Over Credit Limit</p>
          <p className="text-2xl font-bold text-orange mt-2">{overLimit}</p>
          <p className="text-xs text-gray-500 mt-1">customers above their limit</p>
        </div>
        <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5">
          <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">Shown Below</p>
          <p className="text-2xl font-bold text-navy mt-2">{pkr(listTotal)}</p>
          <p className="text-xs text-gray-500 mt-1">{list.length} customers</p>
        </div>
      </div>

      <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden">
        <div className="px-5 py-3 border-b border-gray-100 flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 border border-gray-300 rounded-lg px-3 py-2 bg-white w-72 max-w-full focus-within:ring-2 focus-within:ring-navy">
            <Search size={15} className="text-gray-400" />
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search customer, phone, area…" className="flex-1 min-w-0 bg-transparent outline-none text-sm text-gray-800 placeholder-gray-400" />
            {search && <button onClick={() => setSearch('')} className="text-gray-400 hover:text-gray-700"><X size={14} /></button>}
          </div>
          <select value={salesman} onChange={(e) => setSalesman(e.target.value)} className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white">
            <option value="">All Salesmen</option>
            {salesmen.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
          <div className="flex gap-1 ml-auto">
            {[['owing', 'Owe money'], ['credit', 'In credit'], ['all', 'All']].map(([v, l]) => (
              <button key={v} onClick={() => setShow(v)} className={`px-3 py-1.5 rounded-lg text-xs font-medium border ${show === v ? 'bg-navy text-white border-navy' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'}`}>{l}</button>
            ))}
          </div>
        </div>

        {loading ? <SkeletonTable rows={8} cols={7} /> : error ? (
          <p className="px-6 py-6 text-sm text-red-600">{error}</p>
        ) : list.length === 0 ? (
          <EmptyState icon={ReceiptText} title="Nothing to show" subtitle="No customer matches these filters" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                  <th className="px-4 py-3 font-semibold text-xs uppercase tracking-wide">#</th>
                  <Th k="name">Customer</Th>
                  <th className="px-4 py-3 font-semibold text-xs uppercase tracking-wide">Salesman</th>
                  <Th k="credit_limit" right>Credit Limit</Th>
                  <Th k="limit_used" right>Limit Used</Th>
                  <Th k="last_payment_at">Last Payment</Th>
                  <Th k="outstanding" right>Outstanding</Th>
                  <th className="px-4 py-3" />
                </tr>
              </thead>
              <tbody>
                {list.map((r, i) => {
                  const used = r.credit_limit ? Math.round((r.outstanding / r.credit_limit) * 100) : null;
                  const ago = daysSince(r.last_payment_at);
                  return (
                    <tr key={r.customer_id} className={`border-b border-gray-50 last:border-0 hover:bg-gray-50/80 ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                      <td className="px-4 py-3 text-gray-400">{i + 1}</td>
                      <td className="px-4 py-3">
                        <p className="font-medium text-navy">{r.shop_name || r.full_name}</p>
                        <p className="text-xs text-gray-400">{[r.shop_name && r.full_name !== r.shop_name ? r.full_name : null, r.phone, r.area || r.city].filter(Boolean).join(' · ')}</p>
                      </td>
                      <td className="px-4 py-3 text-gray-600">{r.salesman || '—'}</td>
                      <td className="px-4 py-3 text-right text-gray-600">{r.credit_limit ? pkr(r.credit_limit) : '—'}</td>
                      <td className="px-4 py-3 text-right">
                        {used == null ? <span className="text-gray-300">—</span> : (
                          <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${used > 100 ? 'bg-red-50 text-red-600' : used > 80 ? 'bg-amber-50 text-amber-700' : 'bg-emerald-50 text-emerald-700'}`}>{used}%</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-gray-600">
                        {r.last_payment_at ? (
                          <>
                            <p>{dt(r.last_payment_at)}</p>
                            <p className={`text-xs ${ago > 30 ? 'text-red-500' : 'text-gray-400'}`}>{pkr(r.last_payment_amount)} · {ago === 0 ? 'today' : `${ago}d ago`}</p>
                          </>
                        ) : <span className="text-xs text-gray-400">never paid</span>}
                      </td>
                      <td className={`px-4 py-3 text-right font-bold ${r.outstanding > 0 ? 'text-red-600' : 'text-emerald-600'}`}>{pkr(r.outstanding)}</td>
                      <td className="px-4 py-3 text-right">
                        {onViewLedger && (
                          <button onClick={() => onViewLedger(r.customer_id)} className="text-xs text-navy font-medium hover:underline inline-flex items-center gap-1">
                            <BookOpen size={12} /> Ledger
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
