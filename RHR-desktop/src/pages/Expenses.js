import React, { useEffect, useRef, useState } from 'react';
import jsPDF from 'jspdf';
import { navCityFor } from '../utils/navCity';
import autoTable from 'jspdf-autotable';
import { Wallet, Plus, Download, Trash2, Receipt, Camera, Image as ImageIcon, X, Users, List, UserPlus, Search, Info, ChevronDown, ChevronUp } from 'lucide-react';
import api, { getCurrentUser } from '../services/api';
import Button from '../components/Button';
import Modal from '../components/Modal';
import EmptyState from '../components/EmptyState';
import { SkeletonTable } from '../components/Skeleton';
import { useToast } from '../components/Toast';
import CityFilter from '../components/CityFilter';
import DateRangeFilter from '../components/DateRangeFilter';
import { fetchAllCities } from '../utils/multiCityFetch';
import { withoutDirectTransfer } from '../utils/bankFilters';

const KARACHI_COMPANY_ID = '1e5962c6-33a7-460b-913e-9e08db46973a';
const EXPENSE_CATEGORIES = [
  'Fuel', 'Vehicle Maintenance', 'Office Supplies', 'Utilities', 'Rent',
  'Salaries', 'Transport', 'Raw Material Purchase', 'Equipment', 'Other'
];
// Categories that must name the vehicle the money was spent on
const VEHICLE_CATEGORIES = ['Fuel', 'Vehicle Maintenance'];

// Every expense can be tied to a person: a driver, a salesman, or one of the company's
// "expense accounts" (a shop, a mechanic, "Home expense" …). The Add Expense form has one
// Person / Account picker holding all three groups; its value is "<kind>:<id>".
const personKey = (kind, id) => (id ? `${kind}:${id}` : '');
// The person an already-saved expense belongs to, as { key, name, group } (or null).
const personOf = (e) => {
  if (e.drivers) return { key: personKey('driver', e.driver_id), name: e.drivers.full_name, group: 'Driver' };
  if (e.salesmen) return { key: personKey('salesman', e.salesman_id), name: e.salesmen.full_name, group: 'Salesman' };
  if (e.employees) return { key: personKey('employee', e.employee_id), name: e.employees.full_name, group: 'Employee' };
  if (e.manufacturing_heads) return { key: personKey('head', e.manufacturing_head_id), name: e.manufacturing_heads.full_name, group: 'Head' };
  if (e.expense_accounts) return { key: personKey('account', e.expense_account_id), name: e.expense_accounts.name, group: 'Account' };
  if (e.manufacturing_workers) return { key: personKey('worker', e.manufacturing_worker_id), name: e.manufacturing_workers.full_name, group: 'Worker' };
  return null;
};
const monthLabel = (ym) => new Date(`${ym}-01T00:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });

const todayISO = () => new Date().toISOString().split('T')[0];
// Defaults to the current calendar month (same range the old month-only
// picker always started on), but as real from/to dates now — so the
// native date picker opens on a day, like Reports.js's date filters,
// instead of only letting a whole month be picked at once.
const monthStartISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`; };
const EMPTY_FORM = {
  category: EXPENSE_CATEGORIES[0], amount: '', description: '', expense_date: todayISO(),
  method: 'cash', bank_account_id: '', person: '',
  supplier_id: '', vehicle_id: '', splitPayment: false, cashAmount: '', onlineAmount: '',
  payLater: false,
};

// "By Person" picker: type a name to filter the people / expense accounts, grouped
// like before. Enter picks the first match, Esc closes, "All" clears the filter.
// `totals` (key → amount spent in the period) is shown next to each name.
function SearchablePersonFilter({ value, onChange, groups, totals = {} }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const boxRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e) => { if (boxRef.current && !boxRef.current.contains(e.target)) { setOpen(false); setQuery(''); } };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  const all = groups.flatMap((g) => g.items);
  const selected = all.find((i) => i.key === value);
  const q = query.trim().toLowerCase();
  const filtered = groups
    .map((g) => ({ ...g, items: q ? g.items.filter((i) => i.label.toLowerCase().includes(q)) : g.items }))
    .filter((g) => g.items.length);
  const firstMatch = filtered[0]?.items[0];

  const pick = (key) => { onChange(key); setOpen(false); setQuery(''); inputRef.current?.blur(); };

  return (
    <div ref={boxRef} className="relative min-w-[260px] w-full sm:w-80">
      <div className={`flex items-center gap-2 border rounded-lg px-3 py-2 bg-white ${open ? 'border-navy ring-2 ring-navy/30' : 'border-gray-300'}`}>
        <Search size={14} className="text-gray-400 shrink-0" />
        <input
          ref={inputRef}
          value={open ? query : (selected?.label || (value ? 'Selected person' : ''))}
          onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { setOpen(false); setQuery(''); e.currentTarget.blur(); }
            if (e.key === 'Enter') { e.preventDefault(); if (firstMatch) pick(firstMatch.key); }
          }}
          placeholder="All — type a name to search…"
          className="flex-1 min-w-0 text-sm outline-none bg-transparent"
        />
        {value ? (
          <button type="button" onClick={() => pick('')} className="text-gray-400 hover:text-red-500" title="Show everyone">
            <X size={14} />
          </button>
        ) : (
          <ChevronDown size={14} className="text-gray-400 shrink-0" />
        )}
      </div>
      {open && (
        <div className="absolute z-30 mt-1 w-full max-h-80 overflow-y-auto bg-white border border-gray-200 rounded-lg shadow-lg">
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => pick('')}
            className={`w-full text-left px-3 py-2 text-sm hover:bg-gray-50 ${!value ? 'bg-navy-chip font-semibold text-navy' : 'text-gray-700'}`}
          >
            All
          </button>
          {filtered.length === 0 ? (
            <p className="px-3 py-3 text-xs text-gray-400">No name matches “{query}”.</p>
          ) : filtered.map((g) => (
            <div key={g.label}>
              <p className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-400 bg-gray-50">{g.label}</p>
              {g.items.map((item) => (
                <button
                  type="button"
                  key={item.key}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(item.key)}
                  className={`w-full flex items-center justify-between gap-2 text-left px-3 py-2 text-sm hover:bg-gray-50 ${value === item.key ? 'bg-navy-chip font-semibold text-navy' : 'text-gray-800'}`}
                >
                  <span className="truncate">{item.label}</span>
                  {totals[item.key] ? <span className="text-xs text-red-600 shrink-0">PKR {Number(totals[item.key]).toLocaleString()}</span> : null}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function Expenses({ initialTab, initialTabToken }) {
  const toast = useToast();
  const user = getCurrentUser();
  const defaultCity = navCityFor(user) || (user?.role === 'super_admin' ? KARACHI_COMPANY_ID : user?.companyId); // a clicked notification can open another city
  const [selectedCity, setSelectedCity] = useState(defaultCity);
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  // opened from the Daily Report: show that day's expenses
  useEffect(() => {
    if (!initialTab || typeof initialTab !== 'object') return;
    if (initialTab.from) { setDateFrom(initialTab.from); setDateTo(initialTab.to || initialTab.from); }
  }, [initialTab, initialTabToken]);
  const [expenses, setExpenses] = useState([]);
  const [bankAccounts, setBankAccounts] = useState([]);
  const [driversList, setDriversList] = useState([]);
  const [salesmenList, setSalesmenList] = useState([]);
  const [headsList, setHeadsList] = useState([]);
  const [workersList, setWorkersList] = useState([]);
  const [employeesList, setEmployeesList] = useState([]);
  const [suppliersList, setSuppliersList] = useState([]);
  const [vehiclesList, setVehiclesList] = useState([]);
  const [accountsList, setAccountsList] = useState([]);
  const [tab, setTab] = useState('all');           // 'all' | 'person'
  const [personFilter, setPersonFilter] = useState('');   // person key shown in "By Person"
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  // Optional photo of the bill: picked here, uploaded when the expense is
  // saved, and kept on the expense (see receipt_url) for "View Photo".
  const [receiptFile, setReceiptFile] = useState(null);
  const [receiptPreview, setReceiptPreview] = useState('');
  const [viewReceipt, setViewReceipt] = useState(null);
  const receiptInputRef = useRef(null);
  const personDropdownRef = useRef(null);
  const [personSearch, setPersonSearch] = useState('');
  const [personDropdownOpen, setPersonDropdownOpen] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [expandedExpenseRow, setExpandedExpenseRow] = useState(null);
  // New account modal
  const [showNewAcctModal, setShowNewAcctModal] = useState(false);
  const [newAcctForm, setNewAcctForm] = useState({ name: '', opening_balance: '' });
  const [newAcctSaving, setNewAcctSaving] = useState(false);
  // Payments for the selected account (By Person tab)
  const [accountPayments, setAccountPayments] = useState([]);
  const [loadingPayments, setLoadingPayments] = useState(false);
  // Add payment modal
  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [paymentForm, setPaymentForm] = useState({ amount: '', notes: '', payment_date: todayISO() });
  const [paymentSaving, setPaymentSaving] = useState(false);

  useEffect(() => {
    loadExpenses();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCity, dateFrom, dateTo]);

  useEffect(() => {
    const loadBankAccounts = async () => {
      try {
        const companyFilter = selectedCity === 'all' ? null : selectedCity;
        const data = companyFilter
          ? (await api.get('/bank/accounts', { params: { company_id: companyFilter } })).data.data || []
          : await fetchAllCities('/bank/accounts');
        setBankAccounts(data);
      } catch (err) {
        setBankAccounts([]);
      }
    };
    loadBankAccounts();
  }, [selectedCity]);

  useEffect(() => {
    const loadDrivers = async () => {
      try {
        const companyFilter = selectedCity === 'all' ? null : selectedCity;
        const data = companyFilter
          ? (await api.get('/drivers', { params: { company_id: companyFilter } })).data.data || []
          : await fetchAllCities('/drivers');
        setDriversList(data);
      } catch (err) {
        setDriversList([]);
      }
    };
    loadDrivers();
  }, [selectedCity]);

  // Powers the "Employee" picker that appears when Category = Salaries —
  // every driver, salesman and Manufacturing Worker in one list, so a
  // salary paid to any of them lands in this same Expenses record.
  useEffect(() => {
    const companyFilter = selectedCity === 'all' ? null : selectedCity;
    const loadSalesmen = async () => {
      try {
        const data = companyFilter
          ? (await api.get('/salesmen', { params: { company_id: companyFilter } })).data.data || []
          : await fetchAllCities('/salesmen');
        setSalesmenList(data);
      } catch (err) {
        setSalesmenList([]);
      }
    };
    const loadWorkers = async () => {
      try {
        const data = companyFilter
          ? (await api.get('/manufacturing/workers', { params: { company_id: companyFilter } })).data.data || []
          : await fetchAllCities('/manufacturing/workers');
        setWorkersList(data);
      } catch (err) {
        setWorkersList([]);
      }
    };
    const loadHeads = async () => {
      try {
        const data = companyFilter
          ? (await api.get('/manufacturing/heads', { params: { company_id: companyFilter } })).data.data || []
          : await fetchAllCities('/manufacturing/heads');
        setHeadsList(data);
      } catch (err) {
        setHeadsList([]);
      }
    };
    loadSalesmen();
    loadWorkers();
    loadHeads();
  }, [selectedCity]);

  useEffect(() => {
    const loadEmployees = async () => {
      try {
        const companyFilter = selectedCity === 'all' ? null : selectedCity;
        const data = companyFilter
          ? (await api.get('/employees', { params: { company_id: companyFilter } })).data.data || []
          : await fetchAllCities('/employees');
        setEmployeesList(data);
      } catch (err) {
        setEmployeesList([]);
      }
    };
    loadEmployees();
  }, [selectedCity]);

  useEffect(() => {
    const loadVehicles = async () => {
      try {
        const companyFilter = selectedCity === 'all' ? null : selectedCity;
        const data = companyFilter
          ? (await api.get('/vehicles', { params: { company_id: companyFilter } })).data.data || []
          : await fetchAllCities('/vehicles');
        setVehiclesList(data.filter((v) => v.is_active !== false));
      } catch (err) {
        setVehiclesList([]);
      }
    };
    loadVehicles();
  }, [selectedCity]);

  // Powers the "Vendor" picker shown when Category = Raw Material Purchase.
  useEffect(() => {
    const loadSuppliers = async () => {
      try {
        const companyFilter = selectedCity === 'all' ? null : selectedCity;
        const data = companyFilter
          ? (await api.get('/suppliers', { params: { company_id: companyFilter } })).data.data || []
          : await fetchAllCities('/suppliers');
        setSuppliersList(data);
      } catch (err) {
        setSuppliersList([]);
      }
    };
    loadSuppliers();
  }, [selectedCity]);

  const loadAccounts = async () => {
    try {
      const companyFilter = selectedCity === 'all' ? KARACHI_COMPANY_ID : selectedCity;
      setAccountsList((await api.get('/expenses/accounts', { params: { company_id: companyFilter } })).data.data || []);
    } catch (err) {
      setAccountsList([]);
    }
  };
  useEffect(() => {
    loadAccounts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCity]);

  const handleAddAccount = () => {
    setNewAcctForm({ name: '', opening_balance: '' });
    setShowNewAcctModal(true);
  };

  const handleSaveNewAcct = async (e) => {
    e.preventDefault();
    const name = newAcctForm.name.trim();
    if (!name) return;
    setNewAcctSaving(true);
    try {
      const res = await api.post('/expenses/accounts', {
        name,
        opening_balance: newAcctForm.opening_balance ? Number(newAcctForm.opening_balance) : 0,
        company_id: selectedCity === 'all' ? KARACHI_COMPANY_ID : selectedCity,
      });
      await loadAccounts();
      if (res.data.data?.id) setForm((f) => ({ ...f, person: personKey('account', res.data.data.id) }));
      toast.success(res.data.message || 'Account added.');
      setShowNewAcctModal(false);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to add the account.');
    } finally {
      setNewAcctSaving(false);
    }
  };

  const loadAccountPayments = async (accountId) => {
    setLoadingPayments(true);
    try {
      const res = await api.get(`/expenses/accounts/${accountId}/payments`);
      setAccountPayments(res.data.data || []);
    } catch {
      setAccountPayments([]);
    } finally {
      setLoadingPayments(false);
    }
  };

  const handleSavePayment = async (e) => {
    e.preventDefault();
    const [, accountId] = personFilter.split(':');
    if (!accountId) return;
    setPaymentSaving(true);
    try {
      await api.post(`/expenses/accounts/${accountId}/payments`, {
        amount: Number(paymentForm.amount),
        notes: paymentForm.notes || null,
        payment_date: paymentForm.payment_date || todayISO(),
      });
      await loadAccountPayments(accountId);
      toast.success('Payment recorded.');
      setShowPaymentModal(false);
      setPaymentForm({ amount: '', notes: '', payment_date: todayISO() });
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to record payment.');
    } finally {
      setPaymentSaving(false);
    }
  };

  useEffect(() => {
    const onOutside = (e) => { if (personDropdownRef.current && !personDropdownRef.current.contains(e.target)) setPersonDropdownOpen(false); };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, []);

  // Load payments whenever an expense account is selected in By Person tab
  useEffect(() => {
    if (personFilter?.startsWith('account:')) {
      const [, id] = personFilter.split(':');
      loadAccountPayments(id);
    } else {
      setAccountPayments([]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [personFilter]);

  const personLabelFor = (key) => {
    if (!key) return '';
    const [kind, id] = key.split(':');
    if (kind === 'driver')   { const d = driversList.find((x) => x.id === id);    return d ? d.full_name + (d.car_number ? ` — ${d.car_number}` : '') : ''; }
    if (kind === 'salesman') { const s = salesmenList.find((x) => x.id === id);   return s?.full_name || ''; }
    if (kind === 'employee') { const e = employeesList.find((x) => x.id === id);  return e ? e.full_name + (e.city ? ` — ${e.city}` : '') : ''; }
    if (kind === 'head')     { const h = headsList.find((x) => x.id === id);      return h?.full_name || ''; }
    if (kind === 'account')  { const a = accountsList.find((x) => x.id === id);   return a?.name || ''; }
    if (kind === 'worker')   { const w = workersList.find((x) => x.id === id);    return w?.full_name || ''; }
    return '';
  };

  const loadExpenses = async () => {
    setLoading(true);
    setError('');
    try {
      const companyFilter = selectedCity === 'all' ? null : selectedCity;
      const params = { from: dateFrom, to: dateTo, company_id: companyFilter };
      const data = companyFilter
        ? (await api.get('/expenses', { params })).data.data || []
        : await fetchAllCities('/expenses', { from: dateFrom, to: dateTo });
      setExpenses(data);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load expenses.');
    } finally {
      setLoading(false);
    }
  };

  const isSplit = form.category === 'Raw Material Purchase' && form.splitPayment;
  const splitCash = Number(form.cashAmount) || 0;
  const splitOnline = Number(form.onlineAmount) || 0;
  const splitTotal = splitCash + splitOnline;

  const pickReceipt = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      toast.error('Please choose a JPG, PNG or WebP photo.');
      e.target.value = '';
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      toast.error('Photo is too large — max 10 MB.');
      e.target.value = '';
      return;
    }
    setReceiptFile(file);
    setReceiptPreview(URL.createObjectURL(file));
  };

  const clearReceipt = () => {
    if (receiptPreview) URL.revokeObjectURL(receiptPreview);
    setReceiptFile(null);
    setReceiptPreview('');
    if (receiptInputRef.current) receiptInputRef.current.value = '';
  };

  const uploadReceipt = async (file) => {
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const res = await api.post('/storage/upload', {
      bucket: 'expense-receipts',
      fileName: file.name,
      fileBase64: base64,
      mimeType: file.type,
    });
    return res.data.data.url;
  };

  // "<kind>:<id>" -> the matching column of the expense row
  const personFields = (value) => {
    const [kind, id] = (value || '').split(':');
    return {
      driver_id: kind === 'driver' ? id : null,
      salesman_id: kind === 'salesman' ? id : null,
      expense_account_id: kind === 'account' ? id : null,
      manufacturing_worker_id: kind === 'worker' ? id : null,
      manufacturing_head_id: kind === 'head' ? id : null,
      employee_id: kind === 'employee' ? id : null,
    };
  };

  const handleSave = async (e) => {
    e.preventDefault();
    // Every expense must say who it was for, which vehicle (fuel / maintenance)
    // and carry a bill photo — otherwise it can't be traced later.
    if (!form.person) {
      toast.error('Select a Person / Account for this expense.');
      return;
    }
    if (VEHICLE_CATEGORIES.includes(form.category) && !form.vehicle_id) {
      toast.error(`Select the vehicle for this ${form.category} expense.`);
      return;
    }
    // Bill / receipt photo is optional — the expense saves without one.
    if (!form.description.trim()) {
      toast.error('Description is required.');
      return;
    }
    if (isSplit) {
      if (splitCash <= 0 && splitOnline <= 0) {
        toast.error('Enter a cash amount, an online amount, or both.');
        return;
      }
      if (splitOnline > 0 && !form.bank_account_id) {
        toast.error('Select a bank account for the online portion.');
        return;
      }
    } else {
      if (!form.amount || Number(form.amount) <= 0) {
        toast.error('Amount is required.');
        return;
      }
      if (!form.payLater && form.method === 'bank' && !form.bank_account_id) {
        toast.error('Select a bank account.');
        return;
      }
    }
    setSaving(true);
    try {
      const targetCompanyId = selectedCity === 'all' ? KARACHI_COMPANY_ID : selectedCity;
      // Upload the photo first so the expense is saved with its link.
      const receipt_url = receiptFile ? await uploadReceipt(receiptFile) : undefined;
      const baseRow = {
        category: form.category,
        expense_date: form.expense_date,
        supplier_id: form.supplier_id || null,
        company_id: targetCompanyId,
        receipt_url,
        ...personFields(form.person),
      };
      if (isSplit) {
        // One row, method: 'split' — carries both the cash and bank
        // portions together instead of two separate expense entries. Bank
        // → Transactions reads bank_amount off this same row for its view.
        await api.post('/expenses', {
          ...baseRow,
          description: form.description,
          amount: splitTotal,
          method: 'split',
          cash_amount: splitCash,
          bank_amount: splitOnline,
          bank_account_id: splitOnline > 0 ? form.bank_account_id : null,
        });
      } else {
        const expensePayload = {
          ...form,
          ...baseRow,
          amount: Number(form.amount),
          method: form.payLater ? 'pending' : form.method,
          bank_account_id: form.payLater ? null : (form.bank_account_id || null),
        };
        await api.post('/expenses', expensePayload);
      }
      toast.success(receipt_url ? 'Expense recorded with photo.' : 'Expense recorded.');
      setForm({ ...EMPTY_FORM, expense_date: form.expense_date });
      clearReceipt();
      loadExpenses();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to record expense.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (expense) => {
    if (!window.confirm(`Delete this expense — "${expense.description}" (PKR ${Number(expense.amount).toLocaleString()})?`)) return;
    setDeletingId(expense.id);
    try {
      await api.delete(`/expenses/${expense.id}`);
      toast.success('Expense deleted.');
      loadExpenses();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to delete expense.');
    } finally {
      setDeletingId(null);
    }
  };

  const totalExpenses = expenses.reduce((s, e) => s + Number(e.amount), 0);

  // Whichever employee this expense is tied to — a Fuel/Vehicle
  // Maintenance expense always carries a driver (the vehicle operator);
  // a Salaries expense may instead carry a salesman or Manufacturing
  // Worker, see the Employee picker above.
  const getEmployeeLabel = (e) => {
    if (e.vehicles) return `${e.vehicles.name} (${e.vehicles.plate_number})`;
    if (e.vehicle_id) {
      const v = vehiclesList.find((x) => x.id === e.vehicle_id);
      if (v) return `${v.name} (${v.plate_number})`;
    }
    if (e.drivers) return `${e.drivers.full_name}${e.drivers.car_number ? ` — ${e.drivers.car_number}` : ''}`;
    if (e.salesmen) return e.salesmen.full_name;
    if (e.employees) return `${e.employees.full_name}${e.employees.city ? ` — ${e.employees.city}` : ''}`;
    if (e.manufacturing_heads) return e.manufacturing_heads.full_name;
    if (e.expense_accounts) return e.expense_accounts.name;
    if (e.manufacturing_workers) return e.manufacturing_workers.full_name;
    return '—';
  };

  // ── By Person: totals per person over the chosen dates, and the picked person's
  // month-by-month totals + running ledger ──
  const personTotals = (() => {
    const map = new Map();
    expenses.forEach((e) => {
      const who = personOf(e);
      if (!who) return;
      const row = map.get(who.key) || { ...who, total: 0, count: 0 };
      row.total += Number(e.amount);
      row.count += 1;
      map.set(who.key, row);
    });
    return [...map.values()].sort((a, b) => b.total - a.total);
  })();
  const unassignedTotal = expenses.filter((e) => !personOf(e)).reduce((n, e) => n + Number(e.amount), 0);
  const selectedPerson = personTotals.find((p) => p.key === personFilter) || null;
  // Opening balance of the selected expense account (if any)
  const selectedAccountOpeningBalance = (() => {
    if (!personFilter?.startsWith('account:')) return 0;
    const [, id] = personFilter.split(':');
    return Number(accountsList.find((a) => a.id === id)?.opening_balance || 0);
  })();
  // oldest first so the running total reads like a ledger
  // (with no person picked it is every expense in the period — the default "All" view)
  // A picked person with nothing in the period shows an empty ledger, never everyone's entries
  const personEntries = (personFilter ? expenses.filter((e) => personOf(e)?.key === personFilter) : [...expenses])
        .sort((a, b) => String(a.expense_date).localeCompare(String(b.expense_date)) || String(a.created_at).localeCompare(String(b.created_at)));
  // Merge expense entries + payment entries for a chronological ledger (account view only)
  const isAccountView = personFilter?.startsWith('account:');
  const mergedLedgerEntries = (() => {
    if (!isAccountView) return personEntries.map((e) => ({ ...e, _type: 'expense' }));
    const exps = personEntries.map((e) => ({ ...e, _type: 'expense', _date: e.expense_date }));
    const pmts = accountPayments.map((p) => ({ ...p, _type: 'payment', _date: p.payment_date }));
    return [...exps, ...pmts].sort((a, b) => String(a._date).localeCompare(String(b._date)) || String(a.created_at).localeCompare(String(b.created_at)));
  })();
  const personMonths = (() => {
    const map = new Map();
    personEntries.forEach((e) => {
      const ym = String(e.expense_date).slice(0, 7);
      const row = map.get(ym) || { ym, total: 0, count: 0 };
      row.total += Number(e.amount);
      row.count += 1;
      map.set(ym, row);
    });
    return [...map.values()].sort((a, b) => b.ym.localeCompare(a.ym));
  })();

  const getPaidFromLabel = (e) => {
    if (e.method === 'pending') return 'Pending';
    if (e.method === 'split') {
      return `Cash Rs ${Number(e.cash_amount || 0).toLocaleString()} + Bank Rs ${Number(e.bank_amount || 0).toLocaleString()}${e.bank_accounts ? ` — ${e.bank_accounts.account_name}` : ''}`;
    }
    if (e.method === 'bank') return `Bank${e.bank_accounts ? ` — ${e.bank_accounts.account_name}` : ''}`;
    return 'Cash';
  };

  const exportToPdf = () => {
    if (expenses.length === 0) { toast.error('No expenses to export.'); return; }
    const doc = new jsPDF();
    const M = 20;
    const PAGE_W = 210;

    doc.setTextColor(20, 20, 30);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(22);
    doc.text('RHR & COMPANY', M, 26);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(110, 110, 110);
    doc.text('Industrial Area, Karachi', M, 33);
    doc.text('Phone: +92 332 2110690', M, 38);

    doc.setTextColor(20, 20, 30);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(20);
    doc.text('EXPENSE REPORT', PAGE_W - M, 26, { align: 'right' });
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9.5);
    doc.text(`Period: ${dateFrom && dateTo ? `${dateFrom} to ${dateTo}` : "All Time"}`, PAGE_W - M, 34, { align: 'right' });
    doc.text(`Generated: ${new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}`, PAGE_W - M, 40, { align: 'right' });

    doc.setDrawColor(30, 30, 40);
    doc.setLineWidth(0.6);
    doc.line(M, 46, PAGE_W - M, 46);

    const rows = expenses.map((e) => [
      new Date(e.expense_date).toLocaleDateString('en-GB'),
      e.category,
      e.description,
      getEmployeeLabel(e),
      getPaidFromLabel(e),
      `Rs ${Number(e.amount).toLocaleString()}`
    ]);

    autoTable(doc, {
      startY: 56,
      head: [['Date', 'Category', 'Description', 'Person', 'Paid From', 'Amount']],
      body: rows,
      margin: { left: M, right: M },
      headStyles: { fillColor: [27, 39, 58], textColor: 255, fontStyle: 'bold', fontSize: 10 },
      bodyStyles: { fontSize: 10, textColor: [30, 30, 30] },
      columnStyles: { 5: { halign: 'right', fontStyle: 'bold' } },
      styles: { cellPadding: { top: 4, bottom: 4, left: 4, right: 4 } },
      foot: [['', '', '', '', 'TOTAL', `Rs ${totalExpenses.toLocaleString()}`]],

      showFoot: 'lastPage', // Grand Total once, after the last row — not on every page
      footStyles: { fillColor: [27, 39, 58], textColor: [230, 126, 34], fontStyle: 'bold', fontSize: 10 }
    });

    doc.save(`Expense-Report-${dateFrom}_to_${dateTo}.pdf`);
  };

  return (
    <div className="p-6">
      <div className="flex justify-between items-start flex-wrap gap-3 mb-6">
        <div>
          <h1 className="text-2xl font-bold text-navy">Company Expenses</h1>
          <p className="text-sm text-gray-500 mt-1">Track all company expenses by date range.</p>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <CityFilter selectedCity={selectedCity} onChange={setSelectedCity} />
          <DateRangeFilter
            from={dateFrom}
            to={dateTo}
            defaultPreset="All Time"
            onApply={(from, to) => { setDateFrom(from); setDateTo(to); }}
          />
          <Button variant="primary" onClick={exportToPdf} className="flex items-center gap-2">
            <Download size={15} /> Export PDF
          </Button>
        </div>
      </div>

      <div className="bg-navy rounded-2xl px-6 py-5 mb-6 flex items-center justify-between flex-wrap gap-4">
        <div>
          <p className="text-blue-200/70 text-xs font-semibold uppercase tracking-wide">Total Expenses — {dateFrom && dateTo ? `${dateFrom} to ${dateTo}` : 'All Time'}</p>
          <p className="text-white text-3xl font-bold mt-1">PKR {totalExpenses.toLocaleString()}</p>
        </div>
        <div className="text-right">
          <p className="text-blue-200/70 text-xs font-semibold uppercase tracking-wide">Total Entries</p>
          <p className="text-orange text-3xl font-bold mt-1">{expenses.length}</p>
        </div>
      </div>

      {error && (
        <div className="mb-6 bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-xl text-sm">{error}</div>
      )}

      <div className="flex gap-2 mb-5">
        {[['all', 'All Expenses', List], ['person', 'By Person', Users]].map(([id, label, Icon]) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold transition-colors ${tab === id ? 'bg-navy text-white' : 'bg-white text-gray-500 border border-gray-200 hover:text-navy'}`}
          >
            <Icon size={15} /> {label}
          </button>
        ))}
      </div>

      {tab === 'person' && (
        <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5 mb-5">
          <div className="flex items-end justify-between flex-wrap gap-3 mb-4">
            <div>
              <h3 className="font-semibold text-navy text-sm">Who the money went to — {dateFrom && dateTo ? `${dateFrom} to ${dateTo}` : 'all time'}</h3>
              <p className="text-xs text-gray-500 mt-0.5">Showing everyone together — pick a person to see only their expenses month by month and as a ledger. Use "All Time" in the date filter above for their full history.</p>
            </div>
            <SearchablePersonFilter
              value={personFilter}
              onChange={setPersonFilter}
              groups={[
                { label: 'Expense Accounts', items: accountsList.map((a) => ({ key: personKey('account', a.id), label: a.name })) },
                { label: 'Drivers', items: driversList.map((d) => ({ key: personKey('driver', d.id), label: d.full_name + (d.car_number ? ` — ${d.car_number}` : '') })) },
                { label: 'Salesmen', items: salesmenList.map((s) => ({ key: personKey('salesman', s.id), label: s.full_name })) },
                { label: 'HRM Employees', items: employeesList.map((emp) => ({ key: personKey('employee', emp.id), label: emp.full_name + (emp.city ? ` — ${emp.city}` : '') })) },
                { label: 'Manufacturing Heads', items: headsList.map((h) => ({ key: personKey('head', h.id), label: h.full_name })) },
                { label: 'Manufacturing Workers', items: workersList.map((w) => ({ key: personKey('worker', w.id), label: w.full_name })) },
              ]}
              totals={Object.fromEntries(personTotals.map((p) => [p.key, p.total]))}
            />
          </div>

          {(personEntries.length > 0 || personFilter) && (
            <div className="mt-6">
              {/* ── Summary cards ── */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-5">
                <div className="bg-white rounded-2xl shadow-card border border-red-100 p-5">
                  <div className="flex items-center gap-2 mb-2">
                    <div className="w-8 h-8 rounded-md bg-red-50 flex items-center justify-center">
                      <Receipt size={16} className="text-red-500" />
                    </div>
                    <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Total Spent</span>
                  </div>
                  <p className="text-2xl font-bold text-red-600">PKR {(selectedPerson ? selectedPerson.total : (personFilter ? 0 : totalExpenses)).toLocaleString()}</p>
                </div>
                <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5">
                  <div className="flex items-center gap-2 mb-2">
                    <div className="w-8 h-8 rounded-md bg-gray-50 flex items-center justify-center">
                      <List size={16} className="text-gray-500" />
                    </div>
                    <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Entries</span>
                  </div>
                  <p className="text-2xl font-bold text-navy">{personEntries.length}</p>
                </div>
                <div className="bg-white rounded-2xl shadow-card border border-blue-100 p-5">
                  <div className="flex items-center gap-2 mb-2">
                    <div className="w-8 h-8 rounded-md bg-blue-50 flex items-center justify-center">
                      <Users size={16} className="text-blue-500" />
                    </div>
                    <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">{personFilter ? 'Person' : 'People'}</span>
                  </div>
                  <p className="text-2xl font-bold text-navy truncate">{personFilter ? (selectedPerson?.name || personLabelFor(personFilter)) : personTotals.length}</p>
                </div>
              </div>

              {/* ── Month breakdown (only when a person is picked) ── */}
              {personFilter && personMonths.length > 0 && (
                <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden mb-5">
                  <div className="px-6 py-3.5 border-b border-gray-100 bg-gray-50/50">
                    <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Month by Month</h4>
                  </div>
                  <div className="divide-y divide-gray-50">
                    {personMonths.map((m) => (
                      <div key={m.ym} className="flex items-center justify-between px-6 py-3">
                        <div>
                          <p className="text-sm font-medium text-navy">{monthLabel(m.ym)}</p>
                          <p className="text-[11px] text-gray-400">{m.count} {m.count === 1 ? 'entry' : 'entries'}</p>
                        </div>
                        <p className="text-sm font-bold text-red-600">PKR {m.total.toLocaleString()}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* ── Ledger table ── */}
              <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden">
                <div className="px-6 py-4 border-b border-gray-100 bg-gray-50/50 flex items-center justify-between">
                  <h4 className="font-semibold text-navy text-sm">
                    {personFilter ? `${selectedPerson?.name || personLabelFor(personFilter)} — Ledger` : 'All Expense Entries'}
                  </h4>
                  {isAccountView && personFilter && (
                    <button
                      type="button"
                      onClick={() => { setPaymentForm({ amount: '', notes: '', payment_date: todayISO() }); setShowPaymentModal(true); }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-green-600 text-white text-xs font-semibold rounded-lg hover:bg-green-700 transition-colors"
                    >
                      <Plus size={13} /> Add Payment
                    </button>
                  )}
                </div>
                {mergedLedgerEntries.length === 0 && !selectedAccountOpeningBalance ? (
                  <div className="py-10 text-center text-sm text-gray-400">No entries in this period.</div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                          <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Date</th>
                          <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Description</th>
                          {/* All-expenses view: show Person column */}
                          {!personFilter && <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Person</th>}
                          {/* All-expenses view: Category + Paid From + Amount */}
                          {!personFilter && <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Category</th>}
                          {!personFilter && <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Paid From</th>}
                          {!personFilter && <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Amount</th>}
                          {/* Person-selected view: Debit / Credit */}
                          {personFilter && <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Debit</th>}
                          {personFilter && <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Credit</th>}
                          <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Balance</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(() => {
                          let run = selectedAccountOpeningBalance;
                          const rows = [];
                          // Opening balance row (expense accounts only)
                          if (isAccountView && selectedAccountOpeningBalance > 0) {
                            rows.push(
                              <tr key="opening" className="bg-gray-50/80 border-b border-gray-100">
                                <td className="px-6 py-3 text-gray-400 whitespace-nowrap text-xs">—</td>
                                <td className="px-6 py-3 text-gray-500 font-medium text-xs italic" colSpan={3}>Opening Balance</td>
                                <td className="px-6 py-3 text-right font-semibold text-gray-600 text-xs">PKR {selectedAccountOpeningBalance.toLocaleString()}</td>
                                <td className="px-6 py-3 text-right font-semibold text-navy text-xs">PKR {run.toLocaleString()}</td>
                              </tr>
                            );
                          }
                          mergedLedgerEntries.forEach((entry, i) => {
                            const stripe = i % 2 === 1 ? 'bg-gray-50/40' : '';
                            if (entry._type === 'payment') {
                              // Payment row (credit) — only for account view
                              run -= Number(entry.amount);
                              rows.push(
                                <tr key={`pmt-${entry.id}`} className={`border-b border-gray-50 last:border-0 hover:bg-green-50/40 transition-colors ${stripe}`}>
                                  <td className="px-6 py-3.5 text-gray-500 whitespace-nowrap">{new Date(entry.payment_date).toLocaleDateString('en-GB')}</td>
                                  <td className="px-6 py-3.5 text-green-700 font-medium">{entry.notes || 'Payment'}</td>
                                  <td className="px-6 py-3.5 text-right text-gray-300">—</td>
                                  <td className="px-6 py-3.5 text-right font-semibold text-green-600">PKR {Number(entry.amount).toLocaleString()}</td>
                                  <td className="px-6 py-3.5 text-right font-semibold text-navy">PKR {run.toLocaleString()}</td>
                                </tr>
                              );
                            } else {
                              // Expense row
                              run += Number(entry.amount);
                              if (personFilter) {
                                // Debit / Credit / Balance layout (quaideazam style)
                                rows.push(
                                  <tr key={`exp-${entry.id}`} className={`border-b border-gray-50 last:border-0 hover:bg-gray-50/80 transition-colors ${stripe}`}>
                                    <td className="px-6 py-3.5 text-gray-500 whitespace-nowrap">{new Date(entry.expense_date).toLocaleDateString('en-GB')}</td>
                                    <td className="px-6 py-3.5 text-navy font-medium">
                                      {entry.description}
                                      {entry.method === 'pending' && <span className="ml-2 px-1.5 py-0.5 rounded text-[9px] font-bold bg-orange/15 text-orange align-middle">PENDING</span>}
                                    </td>
                                    <td className="px-6 py-3.5 text-right font-semibold text-red-600">PKR {Number(entry.amount).toLocaleString()}</td>
                                    <td className="px-6 py-3.5 text-right text-gray-300">—</td>
                                    <td className="px-6 py-3.5 text-right font-semibold text-navy">PKR {run.toLocaleString()}</td>
                                  </tr>
                                );
                              } else {
                                // All-expenses layout: Category + Paid From + Amount
                                rows.push(
                                  <tr key={`exp-${entry.id}`} className={`border-b border-gray-50 last:border-0 hover:bg-gray-50/80 transition-colors ${stripe}`}>
                                    <td className="px-6 py-3.5 text-gray-500 whitespace-nowrap">{new Date(entry.expense_date).toLocaleDateString('en-GB')}</td>
                                    <td className="px-6 py-3.5 text-navy font-medium">{entry.description}</td>
                                    <td className="px-6 py-3.5 text-gray-600 text-xs">{personOf(entry)?.name || '—'}</td>
                                    <td className="px-6 py-3.5">
                                      <span className="inline-flex items-center justify-center px-2.5 py-1 rounded-full text-[11px] font-bold uppercase tracking-wide bg-navy-chip text-navy">{entry.category}</span>
                                    </td>
                                    <td className="px-6 py-3.5 text-gray-500 text-xs">
                                      {entry.method === 'pending'
                                        ? <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-orange/15 text-orange">PENDING</span>
                                        : getPaidFromLabel(entry)}
                                    </td>
                                    <td className="px-6 py-3.5 text-right font-semibold text-red-600">PKR {Number(entry.amount).toLocaleString()}</td>
                                    <td className="px-6 py-3.5 text-right font-semibold text-navy">PKR {run.toLocaleString()}</td>
                                  </tr>
                                );
                              }
                            }
                          });
                          return rows;
                        })()}
                      </tbody>
                      <tfoot>
                        <tr className="bg-navy">
                          <td colSpan={personFilter ? 2 : 5} className="px-6 py-3.5 text-white font-bold text-xs">TOTAL</td>
                          {personFilter && <td className="px-6 py-3.5 text-orange font-bold text-right">PKR {personEntries.reduce((s, e) => s + Number(e.amount), 0).toLocaleString()}</td>}
                          {personFilter && <td className="px-6 py-3.5 text-green-300 font-bold text-right">PKR {accountPayments.reduce((s, p) => s + Number(p.amount), 0).toLocaleString()}</td>}
                          {!personFilter && <td className="px-6 py-3.5 text-orange font-bold text-right">PKR {personEntries.reduce((s, e) => s + Number(e.amount), 0).toLocaleString()}</td>}
                          <td></td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {tab === 'all' && (
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-4 bg-white rounded-2xl shadow-card border border-gray-100 p-5 h-fit lg:sticky lg:top-5 self-start">
          <h3 className="font-semibold text-navy text-sm mb-4 flex items-center gap-2"><Plus size={15} /> Add Expense</h3>
          <form onSubmit={handleSave} className="space-y-3">
            <div>
              <label className="flex items-center justify-between text-xs font-medium text-gray-700 mb-1">
                <span>Person / Account</span>
                <button type="button" onClick={handleAddAccount} className="inline-flex items-center gap-1 text-[11px] font-semibold text-navy hover:underline">
                  <UserPlus size={12} /> New account
                </button>
              </label>
              <div className="relative" ref={personDropdownRef}>
                {/* Always-visible search input — click / type to open the list */}
                <div className="relative flex items-center">
                  <Search size={13} className="absolute left-2.5 text-gray-400 pointer-events-none" />
                  <input
                    type="text"
                    value={personDropdownOpen ? personSearch : (form.person ? (personLabelFor(form.person) || '') : '')}
                    placeholder="Search name…"
                    onFocus={() => { setPersonDropdownOpen(true); setPersonSearch(''); }}
                    onChange={(e) => { setPersonSearch(e.target.value); setPersonDropdownOpen(true); }}
                    className="w-full border border-gray-300 rounded-lg pl-8 pr-7 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
                  />
                  {form.person && !personDropdownOpen && (
                    <button type="button" onClick={() => setForm({ ...form, person: '' })}
                      className="absolute right-2 text-gray-400 hover:text-red-500">
                      <X size={13} />
                    </button>
                  )}
                </div>
                {!form.person && !personDropdownOpen && (
                  <p className="text-[11px] text-red-500 mt-1">Required — pick who this expense is for (or create a new account).</p>
                )}
                {personDropdownOpen && (
                  <div className="absolute z-50 left-0 right-0 top-full mt-1 bg-white border border-gray-200 rounded-xl shadow-lg max-h-56 overflow-y-auto">
                    {(!personSearch || 'general'.includes(personSearch.toLowerCase())) && (
                      <button type="button"
                        onClick={() => { setForm({ ...form, person: '' }); setPersonDropdownOpen(false); }}
                        className="w-full text-left px-3 py-2 text-sm text-gray-400 italic hover:bg-gray-50 border-b border-gray-100">
                        — General / not person-specific —
                      </button>
                    )}
                    {[
                      { label: 'Drivers', items: driversList.map((d) => ({ key: personKey('driver', d.id), label: d.full_name + (d.car_number ? ` — ${d.car_number}` : '') })) },
                      { label: 'Salesmen', items: salesmenList.map((s) => ({ key: personKey('salesman', s.id), label: s.full_name })) },
                      { label: 'HRM Employees', items: employeesList.map((emp) => ({ key: personKey('employee', emp.id), label: emp.full_name + (emp.city ? ` — ${emp.city}` : '') })) },
                      { label: 'Manufacturing Heads', items: headsList.map((h) => ({ key: personKey('head', h.id), label: h.full_name })) },
                      { label: 'Manufacturing Workers', items: workersList.map((w) => ({ key: personKey('worker', w.id), label: w.full_name })) },
                      { label: 'Expense Accounts', items: accountsList.map((a) => ({ key: personKey('account', a.id), label: a.name })) },
                    ].map(({ label, items }) => {
                      const q = personSearch.toLowerCase();
                      const filtered = q ? items.filter((i) => i.label.toLowerCase().includes(q) || label.toLowerCase().includes(q)) : items;
                      if (!filtered.length) return null;
                      return (
                        <div key={label}>
                          <p className="px-3 py-1 text-[10px] font-bold uppercase tracking-wide text-gray-400 bg-gray-50 sticky top-0 border-b border-gray-100">{label}</p>
                          {filtered.map((item) => (
                            <button key={item.key} type="button"
                              onClick={() => { setForm({ ...form, person: item.key }); setPersonDropdownOpen(false); }}
                              className={`w-full text-left px-3 py-2 text-sm hover:bg-gray-50 ${form.person === item.key ? 'bg-navy-chip font-semibold text-navy' : 'text-gray-800'}`}>
                              {item.label}
                            </button>
                          ))}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Category</label>
              <select
                value={form.category}
                onChange={(e) => setForm({
                  ...form,
                  category: e.target.value,
                  person: e.target.value === 'Salaries' || !form.person.startsWith('worker:') ? form.person : '',
                  supplier_id: '',
                  splitPayment: false,
                  cashAmount: '',
                  onlineAmount: '',
                  amount: '',
                  bank_account_id: '',
                })}
                className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
              >
                {EXPENSE_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
            {VEHICLE_CATEGORIES.includes(form.category) && (
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Vehicle *</label>
                <select
                  value={form.vehicle_id}
                  onChange={(e) => setForm({ ...form, vehicle_id: e.target.value })}
                  className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
                >
                  <option value="">— Select Vehicle —</option>
                  {vehiclesList.map((v) => (
                    <option key={v.id} value={v.id}>{v.name} ({v.plate_number})</option>
                  ))}
                </select>
              </div>
            )}
            {form.category === 'Raw Material Purchase' && (
              <>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Vendor (optional)</label>
                  <select
                    value={form.supplier_id}
                    onChange={(e) => setForm({ ...form, supplier_id: e.target.value })}
                    className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
                  >
                    <option value="">— Select —</option>
                    {suppliersList.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
                <label className="flex items-center gap-2 text-xs font-medium text-gray-700">
                  <input
                    type="checkbox"
                    checked={form.splitPayment}
                    onChange={(e) => setForm({ ...form, splitPayment: e.target.checked, amount: '', cashAmount: '', onlineAmount: '' })}
                    className="rounded border-gray-300 text-navy focus:ring-navy"
                  />
                  Split between cash and online (e.g. 50/50)
                </label>
              </>
            )}
            {isSplit ? (
              <>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Cash Amount (PKR)</label>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={form.cashAmount}
                      onChange={(e) => setForm({ ...form, cashAmount: e.target.value })}
                      placeholder="0"
                      className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Online Amount (PKR)</label>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={form.onlineAmount}
                      onChange={(e) => setForm({ ...form, onlineAmount: e.target.value })}
                      placeholder="0"
                      className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
                    />
                  </div>
                </div>
                {splitOnline > 0 && (
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Bank Account (for online portion) *</label>
                    <select
                      value={form.bank_account_id}
                      onChange={(e) => setForm({ ...form, bank_account_id: e.target.value })}
                      className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
                    >
                      <option value="">— Select —</option>
                      {withoutDirectTransfer(bankAccounts).map((b) => (
                        <option key={b.id} value={b.id}>{b.account_name} — {b.bank_name}</option>
                      ))}
                    </select>
                  </div>
                )}
                <p className="text-xs text-gray-500 bg-gray-50 rounded-lg px-2.5 py-2">
                  Total: <span className="font-semibold text-navy">PKR {splitTotal.toLocaleString()}</span> — will be recorded as a single expense entry.
                </p>
              </>
            ) : (
              <>
                {/* ── Pay Now / Pay Later toggle ── */}
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Payment</label>
                  <div className="flex rounded-lg overflow-hidden border border-gray-300">
                    <button
                      type="button"
                      onClick={() => setForm({ ...form, payLater: false })}
                      className={`flex-1 py-2 text-sm font-semibold transition-colors ${!form.payLater ? 'bg-navy text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                    >
                      Pay Now
                    </button>
                    <button
                      type="button"
                      onClick={() => setForm({ ...form, payLater: true, bank_account_id: '' })}
                      className={`flex-1 py-2 text-sm font-semibold transition-colors border-l border-gray-300 ${form.payLater ? 'bg-orange text-white' : 'bg-white text-gray-500 hover:bg-gray-50'}`}
                    >
                      Pay Later
                    </button>
                  </div>
                  {form.payLater && (
                    <p className="text-[11px] text-orange mt-1.5">Expense will be recorded as pending — pay from the ledger when ready.</p>
                  )}
                </div>

                {/* ── Paid From (only when Pay Now) ── */}
                {!form.payLater && (
                  <>
                    <div>
                      <label className="block text-xs font-medium text-gray-700 mb-1">Paid From</label>
                      <select
                        value={form.method}
                        onChange={(e) => setForm({ ...form, method: e.target.value, bank_account_id: '' })}
                        className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
                      >
                        <option value="cash">Cash</option>
                        <option value="bank">Bank Transfer</option>
                      </select>
                    </div>
                    {form.method === 'bank' && (
                      <div>
                        <label className="block text-xs font-medium text-gray-700 mb-1">Bank Account *</label>
                        <select
                          value={form.bank_account_id}
                          onChange={(e) => setForm({ ...form, bank_account_id: e.target.value })}
                          className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
                        >
                          <option value="">— Select —</option>
                          {withoutDirectTransfer(bankAccounts).map((b) => (
                            <option key={b.id} value={b.id}>{b.account_name} — {b.bank_name}</option>
                          ))}
                        </select>
                      </div>
                    )}
                  </>
                )}

                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Amount (PKR) *</label>
                  <input
                    type="number"
                    min="1"
                    step="0.01"
                    value={form.amount}
                    onChange={(e) => setForm({ ...form, amount: e.target.value })}
                    placeholder="0"
                    className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
                  />
                </div>
              </>
            )}
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Description *</label>
              <input
                type="text"
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                placeholder="e.g. Fuel for delivery van"
                className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Date</label>
              <input
                type="date"
                value={form.expense_date}
                onChange={(e) => setForm({ ...form, expense_date: e.target.value })}
                className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Bill / Receipt Photo <span className="text-gray-400 font-normal">(optional)</span></label>
              <input
                ref={receiptInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={pickReceipt}
                className="hidden"
              />
              {receiptPreview ? (
                <div className="relative inline-block">
                  <img src={receiptPreview} alt="Receipt preview" className="h-28 rounded-lg border border-gray-200 object-cover" />
                  <button
                    type="button"
                    onClick={clearReceipt}
                    title="Remove photo"
                    className="absolute -top-2 -right-2 bg-white border border-gray-300 rounded-full p-1 text-gray-500 hover:text-red-600 shadow"
                  >
                    <X size={13} />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => receiptInputRef.current?.click()}
                  className="w-full flex items-center justify-center gap-2 border border-dashed border-gray-300 rounded-lg py-2.5 text-sm text-gray-500 hover:border-navy hover:text-navy transition-colors"
                >
                  <Camera size={15} /> Add Photo
                </button>
              )}
            </div>
            <Button type="submit" variant="accent" disabled={saving} className="w-full flex items-center justify-center gap-2">
              <Wallet size={15} /> {saving ? (receiptFile ? 'Uploading & saving...' : 'Saving...') : 'Save Expense'}
            </Button>
          </form>
        </div>

        <div className="lg:col-span-8 bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden">
          {loading ? (
            <SkeletonTable rows={6} cols={5} />
          ) : expenses.length === 0 ? (
            <EmptyState icon={Receipt} title="No expenses for this month" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Date</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Category</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Description</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Person</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Paid From</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Amount</th>
                    <th className="px-3 py-3 w-8 text-center"><Info size={12} /></th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {expenses.map((e, i) => (
                    <React.Fragment key={e.id}>
                    <tr className={`border-b ${expandedExpenseRow === e.id ? 'border-blue-100' : 'border-gray-50'} last:border-0 hover:bg-gray-50/80 transition-colors ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                      <td className="px-6 py-3.5 text-gray-500 whitespace-nowrap">{new Date(e.expense_date).toLocaleDateString('en-GB')}</td>
                      <td className="px-6 py-3.5">
                        <span className="inline-block px-2.5 py-1 rounded-full text-[11px] font-bold bg-navy-chip text-navy">{e.category}</span>
                      </td>
                      <td className="px-6 py-3.5 text-gray-700">
                        {e.description}
                        {e.suppliers?.name && <span className="block text-[11px] text-gray-400">Vendor: {e.suppliers.name}</span>}
                      </td>
                      <td className="px-6 py-3.5 text-gray-600 text-xs">
                        {getEmployeeLabel(e)}
                      </td>
                      <td className="px-6 py-3.5 text-gray-600 text-xs">
                        {e.method === 'pending'
                          ? <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-orange/15 text-orange">PENDING</span>
                          : getPaidFromLabel(e)}
                      </td>
                      <td className="px-6 py-3.5 text-right font-semibold text-red-600">PKR {Number(e.amount).toLocaleString()}</td>
                      <td className="px-3 py-3.5 text-center">
                        <button
                          onClick={() => setExpandedExpenseRow(expandedExpenseRow === e.id ? null : e.id)}
                          className="text-gray-300 hover:text-blue-500 p-1 rounded transition-colors"
                          title="View details"
                        >
                          {expandedExpenseRow === e.id ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                        </button>
                      </td>
                      <td className="px-6 py-3.5 whitespace-nowrap">
                        {e.receipt_url && (
                          <button
                            onClick={() => setViewReceipt(e)}
                            className="inline-flex items-center gap-1.5 text-xs text-navy hover:underline font-medium mr-3"
                          >
                            <ImageIcon size={13} /> View Photo
                          </button>
                        )}
                        <button
                          onClick={() => handleDelete(e)}
                          disabled={deletingId === e.id}
                          className="inline-flex items-center gap-1.5 text-xs text-red-600 hover:underline font-medium disabled:opacity-50"
                        >
                          <Trash2 size={13} /> Delete
                        </button>
                      </td>
                    </tr>
                    {expandedExpenseRow === e.id && (
                      <tr className="bg-blue-50/40 border-b border-blue-100">
                        <td colSpan={8} className="px-8 py-4">
                          <div className="flex items-center gap-1.5 mb-3 text-blue-600 text-xs font-semibold uppercase tracking-wide">
                            <Info size={12} /> Entry Details
                          </div>
                          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm mb-3">
                            <div>
                              <div className="text-xs text-gray-400 mb-0.5">Amount</div>
                              <div className="font-semibold text-red-600">PKR {Number(e.amount).toLocaleString()}</div>
                            </div>
                            <div>
                              <div className="text-xs text-gray-400 mb-0.5">Category</div>
                              <div className="font-medium text-gray-700">{e.category || '—'}</div>
                            </div>
                            <div>
                              <div className="text-xs text-gray-400 mb-0.5">Method</div>
                              <div className="font-medium text-gray-700 capitalize">{(e.method || '—').replace(/_/g, ' ')}</div>
                            </div>
                            <div>
                              <div className="text-xs text-gray-400 mb-0.5">Date</div>
                              <div className="font-medium text-gray-700">{new Date(e.expense_date).toLocaleDateString('en-GB')}</div>
                            </div>
                            {e.suppliers?.name && (
                              <div>
                                <div className="text-xs text-gray-400 mb-0.5">Vendor Paid</div>
                                <div className="font-semibold text-indigo-700">{e.suppliers.name}</div>
                              </div>
                            )}
                            {e.bank_accounts?.bank_name && (
                              <div>
                                <div className="text-xs text-gray-400 mb-0.5">Bank Account</div>
                                <div className="font-medium text-gray-700">{e.bank_accounts.bank_name}</div>
                              </div>
                            )}
                          </div>
                          {e.description && (
                            <div>
                              <div className="text-xs text-gray-400 mb-0.5">Full description:</div>
                              <div className="text-xs text-gray-600">{e.description}</div>
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                    </React.Fragment>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="bg-navy">
                    <td colSpan={5} className="px-6 py-3.5 text-white font-semibold text-sm">TOTAL</td>
                    <td className="px-6 py-3.5 text-orange font-bold text-sm text-right">PKR {totalExpenses.toLocaleString()}</td>
                    <td colSpan={2}></td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </div>
      </div>
      )}

      {viewReceipt && (
        <Modal
          title={`${viewReceipt.category} — PKR ${Number(viewReceipt.amount).toLocaleString()}`}
          onClose={() => setViewReceipt(null)}
          size="lg"
        >
          <p className="text-sm text-gray-600 mb-3">
            {viewReceipt.description} · {new Date(viewReceipt.expense_date).toLocaleDateString('en-GB')}
          </p>
          <img src={viewReceipt.receipt_url} alt="Bill / receipt" className="w-full rounded-xl border border-gray-200" />
          <div className="flex justify-end pt-4">
            <a
              href={viewReceipt.receipt_url}
              target="_blank"
              rel="noreferrer"
              className="text-sm font-medium text-navy hover:underline"
            >
              Open in new tab
            </a>
          </div>
        </Modal>
      )}

      {/* ── New Account Modal ── */}
      {showNewAcctModal && (
        <Modal title="New Expense Account" onClose={() => setShowNewAcctModal(false)}>
          <form onSubmit={handleSaveNewAcct} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Account Name *</label>
              <input
                type="text"
                required
                placeholder="e.g. Safeer Mechanic, Kohinoor Oil…"
                value={newAcctForm.name}
                onChange={(e) => setNewAcctForm((f) => ({ ...f, name: e.target.value }))}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Opening Balance <span className="text-gray-400 font-normal">(optional)</span></label>
              <p className="text-xs text-gray-400 mb-2">How much the company already owes this account before any expenses are recorded here.</p>
              <input
                type="number"
                min="0"
                step="1"
                placeholder="0"
                value={newAcctForm.opening_balance}
                onChange={(e) => setNewAcctForm((f) => ({ ...f, opening_balance: e.target.value }))}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
            </div>
            <div className="flex justify-end gap-3 pt-2">
              <Button type="button" variant="secondary" onClick={() => setShowNewAcctModal(false)}>Cancel</Button>
              <Button type="submit" variant="accent" disabled={newAcctSaving}>{newAcctSaving ? 'Saving…' : 'Create Account'}</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* ── Add Payment Modal ── */}
      {showPaymentModal && (
        <Modal title={`Add Payment — ${selectedPerson?.name || personLabelFor(personFilter)}`} onClose={() => setShowPaymentModal(false)}>
          <form onSubmit={handleSavePayment} className="space-y-4">
            <p className="text-xs text-gray-500">Record a payment made <strong>to</strong> this account. It will appear as a credit (green) in the ledger and reduce the outstanding balance.</p>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Amount (PKR) *</label>
              <input
                type="number"
                required
                min="1"
                step="1"
                placeholder="0"
                value={paymentForm.amount}
                onChange={(e) => setPaymentForm((f) => ({ ...f, amount: e.target.value }))}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Date</label>
              <input
                type="date"
                value={paymentForm.payment_date}
                onChange={(e) => setPaymentForm((f) => ({ ...f, payment_date: e.target.value }))}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Notes <span className="text-gray-400 font-normal">(optional)</span></label>
              <input
                type="text"
                placeholder="e.g. Cash paid, cheque #…"
                value={paymentForm.notes}
                onChange={(e) => setPaymentForm((f) => ({ ...f, notes: e.target.value }))}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
            </div>
            <div className="flex justify-end gap-3 pt-2">
              <Button type="button" variant="secondary" onClick={() => setShowPaymentModal(false)}>Cancel</Button>
              <Button type="submit" variant="accent" disabled={paymentSaving}>{paymentSaving ? 'Saving…' : 'Record Payment'}</Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
