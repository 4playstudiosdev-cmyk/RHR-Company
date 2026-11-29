import { PENDING_RING } from '../utils/pending';
import { navCityFor } from '../utils/navCity';
import CustomerSelect from '../components/CustomerSelect';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Plus, UserCog, UserCheck, Pencil, UserX, UserCheck2, Trash2,
  ShoppingCart, Wallet, Footprints, TrendingUp, Download, BarChart3, Users, Search, Banknote,
  ChevronDown, ChevronUp, IdCard, Phone, Mail, Briefcase, Calendar, MapPin
} from 'lucide-react';
import api, { getCurrentUser } from '../services/api';
import Modal from '../components/Modal';
import Button from '../components/Button';
import PageHeader from '../components/PageHeader';
import EmptyState from '../components/EmptyState';
import { SkeletonTable } from '../components/Skeleton';
import { useToast } from '../components/Toast';
import { exportTableToExcel } from './production/exportUtils';
import CityFilter from '../components/CityFilter';
import DateRangeFilter from '../components/DateRangeFilter';
import { fetchAllCities } from '../utils/multiCityFetch';
import { withoutDirectTransfer } from '../utils/bankFilters';

// Visit time to the second in Pakistan time, and a map link for the spot the
// salesman marked it from (see Customer Visits page).
const visitStamp = (iso) =>
  new Date(iso).toLocaleString('en-GB', {
    timeZone: 'Asia/Karachi', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true,
  });
const visitMapLink = (lat, lng) => `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
const hasCoords = (v) => v.latitude != null && v.longitude != null && !(Number(v.latitude) === 0 && Number(v.longitude) === 0);

const EMPTY_FORM = { full_name: '', phone: '', email: '', password: '', position: '' };
// New salesmen created while "All Cities" is selected land in Karachi —
// same default the Products/Raw Materials/Customers pages use.
const KARACHI_COMPANY_ID = '1e5962c6-33a7-460b-913e-9e08db46973a';
const CITY_LABELS = {
  '1e5962c6-33a7-460b-913e-9e08db46973a': 'Karachi',
  '09a1fda3-7ac0-406a-8f42-75d973dc3b7e': 'Hyderabad',
  '00f79d89-0d36-4704-8865-fc7bbd662267': 'Sukkur'
};

function getInitials(name) {
  if (!name) return '?';
  const parts = name.trim().split(/\s+/);
  const initials = parts.length > 1 ? parts[0][0] + parts[1][0] : parts[0].slice(0, 2);
  return initials.toUpperCase();
}

export default function Salesmen({ onViewLedger }) {
  const toast = useToast();
  const user = getCurrentUser();
  const defaultCity = navCityFor(user) || (user?.role === 'super_admin' ? '1e5962c6-33a7-460b-913e-9e08db46973a' : user?.companyId); // a clicked notification can open another city // KHI default
  const [selectedCity, setSelectedCity] = useState(defaultCity);
  const [tab, setTab] = useState('pending');
  const [pending, setPending] = useState([]);
  const [salesmen, setSalesmen] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showModal, setShowModal] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [approvingId, setApprovingId] = useState(null);
  const [expandedId, setExpandedId] = useState(null);
  const [customers, setCustomers] = useState([]);
  const [selectedCustomerIds, setSelectedCustomerIds] = useState([]);
  const [customerSearch, setCustomerSearch] = useState('');

  useEffect(() => {
    loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCity]);

  // Which branch an "Add Salesman" created right now would land in —
  // same rule handleSave already used, shared here so the customer
  // picklist in that modal only shows customers from that same branch.
  const targetCompanyId = selectedCity === 'all' ? KARACHI_COMPANY_ID : selectedCity;

  const loadAll = async () => {
    setLoading(true);
    setError('');
    try {
      const companyFilter = selectedCity === 'all' ? null : selectedCity;
      const params = { company_id: companyFilter };
      const [pendingData, allData, customersData] = companyFilter
        ? await Promise.all([
            api.get('/salesmen/pending', { params }).then((r) => r.data.data || []),
            api.get('/salesmen', { params }).then((r) => r.data.data || []),
            api.get('/customers', { params }).then((r) => r.data.data || [])
          ])
        : await Promise.all([
            fetchAllCities('/salesmen/pending'),
            fetchAllCities('/salesmen'),
            fetchAllCities('/customers')
          ]);
      setPending(pendingData);
      setSalesmen(allData);
      setCustomers(customersData);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load salesmen.');
    } finally {
      setLoading(false);
    }
  };

  const toggleCustomer = (customerId) => {
    setSelectedCustomerIds((prev) =>
      prev.includes(customerId) ? prev.filter((id) => id !== customerId) : [...prev, customerId]
    );
  };

  const handleApprove = async (salesman) => {
    if (!window.confirm(`Approve "${salesman.full_name}"?`)) return;
    setApprovingId(salesman.id);
    try {
      await api.patch(`/auth/approve-salesman/${salesman.id}`);
      toast.success(`${salesman.full_name} approved.`);
      loadAll();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to approve salesman.');
    } finally {
      setApprovingId(null);
    }
  };

  const openAddModal = () => {
    setEditing(null);
    setForm(EMPTY_FORM);
    setSelectedCustomerIds([]);
    setCustomerSearch('');
    setShowModal(true);
  };

  const openEditModal = (s) => {
    setEditing(s);
    setForm({ full_name: s.full_name || '', phone: s.phone || '', email: s.email || '', password: '', position: s.position || '' });
    setShowModal(true);
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (!form.full_name || (!editing && (!form.email || !form.password))) {
      toast.error('Full name, email and password are required.');
      return;
    }
    setSaving(true);
    try {
      if (editing) {
        await api.patch(`/salesmen/${editing.id}`, {
          full_name: form.full_name,
          phone: form.phone,
          position: form.position
        });
        toast.success('Salesman updated.');
      } else {
        // Target whichever branch the CityFilter dropdown is currently
        // showing — without this, a super_admin adding a salesman while
        // viewing Hyderabad/Sukkur would have it silently created in
        // Karachi instead (their own default branch) and never appear
        // in the list they're looking at.
        const res = await api.post('/salesmen', {
          full_name: form.full_name,
          phone: form.phone,
          email: form.email,
          password: form.password,
          position: form.position,
          company_id: targetCompanyId
        });
        const newSalesmanId = res.data.data?.id;
        if (newSalesmanId && selectedCustomerIds.length > 0) {
          await Promise.all(
            selectedCustomerIds.map((customerId) =>
              api.patch(`/customers/${customerId}/assign-salesman`, { salesman_id: newSalesmanId })
            )
          );
        }
        toast.success(
          selectedCustomerIds.length > 0
            ? `Salesman account created — ${selectedCustomerIds.length} customer${selectedCustomerIds.length > 1 ? 's' : ''} assigned.`
            : 'Salesman account created.'
        );
      }
      setShowModal(false);
      loadAll();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to save salesman.');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (s) => {
    const action = s.is_active ? 'deactivate' : 'reactivate';
    if (!window.confirm(`${action === 'deactivate' ? 'Deactivate' : 'Reactivate'} "${s.full_name}"?`)) return;
    setBusyId(s.id);
    try {
      if (s.is_active) {
        await api.delete(`/salesmen/${s.id}`);
      } else {
        await api.patch(`/salesmen/${s.id}`, { is_active: true });
      }
      toast.success(`Salesman ${action}d.`);
      loadAll();
    } catch (err) {
      toast.error(err.response?.data?.message || `Failed to ${action} salesman.`);
    } finally {
      setBusyId(null);
    }
  };

  // Real delete (the Deactivate button above only hides them) — erases the
  // salesman and their own payments/visits/recoveries from the database.
  // Double-confirmed, same as deleting a customer.
  const handleDeletePermanently = async (s) => {
    const first = window.confirm(
      `Delete salesman "${s.full_name}" permanently?\n\n` +
      `This erases their account, login, and the payments, visits, recoveries and cash closings recorded under them. ` +
      `Their customers and orders are kept but unassigned.\n\n` +
      `To just stop them logging in, use Deactivate instead.`
    );
    if (!first) return;
    const second = window.confirm(
      `⚠️ FINAL WARNING\n\n"${s.full_name}" and their records will be deleted for good.\n\nThis CANNOT be undone. Delete anyway?`
    );
    if (!second) return;
    setBusyId(s.id);
    try {
      await api.delete(`/salesmen/${s.id}/permanent`);
      toast.success('Salesman deleted permanently.');
      loadAll();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to delete salesman.');
    } finally {
      setBusyId(null);
    }
  };

  const [assignedSalesman, setAssignedSalesman] = useState(null);
  const [assignedCustomers, setAssignedCustomers] = useState([]);
  const [assignedLoading, setAssignedLoading] = useState(false);
  const [reassigningId, setReassigningId] = useState(null);
  // "Assign more customers" inside the same modal — separate state from
  // the Add Salesman form's selectedCustomerIds/customerSearch above so
  // the two pickers never bleed into each other.
  const [assignMoreSearch, setAssignMoreSearch] = useState('');
  const [assignMoreIds, setAssignMoreIds] = useState([]);
  const [assigningMore, setAssigningMore] = useState(false);

  const toggleAssignMore = (customerId) => {
    setAssignMoreIds((prev) =>
      prev.includes(customerId) ? prev.filter((id) => id !== customerId) : [...prev, customerId]
    );
  };

  const handleAssignMore = async () => {
    if (assignMoreIds.length === 0) return;
    setAssigningMore(true);
    try {
      await Promise.all(
        assignMoreIds.map((customerId) =>
          api.patch(`/customers/${customerId}/assign-salesman`, { salesman_id: assignedSalesman.id })
        )
      );
      toast.success(`${assignMoreIds.length} customer${assignMoreIds.length === 1 ? '' : 's'} assigned.`);
      setAssignMoreIds([]);
      setAssignMoreSearch('');
      const res = await api.get(`/salesmen/${assignedSalesman.id}/customers`);
      setAssignedCustomers(res.data.data || []);
      loadAll();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to assign customers.');
    } finally {
      setAssigningMore(false);
    }
  };

  const openAssignedCustomers = async (salesman) => {
    setAssignedSalesman(salesman);
    setAssignMoreIds([]);
    setAssignMoreSearch('');
    setAssignedLoading(true);
    try {
      const res = await api.get(`/salesmen/${salesman.id}/customers`);
      setAssignedCustomers(res.data.data || []);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to load assigned customers.');
      setAssignedCustomers([]);
    } finally {
      setAssignedLoading(false);
    }
  };

  const handleReassign = async (customer, newSalesmanId) => {
    setReassigningId(customer.id);
    try {
      await api.patch(`/customers/${customer.id}/assign-salesman`, { salesman_id: newSalesmanId || null });
      setAssignedCustomers((prev) => prev.filter((c) => c.id !== customer.id));
      toast.success(newSalesmanId ? 'Customer reassigned.' : 'Customer unassigned.');
      loadAll();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to reassign customer.');
    } finally {
      setReassigningId(null);
    }
  };

  // ── Recovery/Collection panel — a filtered view + entry form over the
  // existing Payments data (salesman_id, method, bank_account_id), not a
  // separate ledger. See phase18_bank_accounts_and_expenses.sql.
  const todayStr = () => new Date().toISOString().slice(0, 10);
  const EMPTY_RECOVERY_FORM = { customer_id: '', amount: '', method: 'cash', bank_account_id: '', notes: '', date: todayStr() };
  const [recoverySalesman, setRecoverySalesman] = useState(null);
  const [recoveryPayments, setRecoveryPayments] = useState([]);
  const [recoveryCustomers, setRecoveryCustomers] = useState([]);
  const [bankAccounts, setBankAccounts] = useState([]);
  const [recoveryLoading, setRecoveryLoading] = useState(false);
  const [recoveryForm, setRecoveryForm] = useState(EMPTY_RECOVERY_FORM);
  const [savingRecovery, setSavingRecovery] = useState(false);

  const openRecovery = async (salesman) => {
    setRecoverySalesman(salesman);
    setRecoveryForm(EMPTY_RECOVERY_FORM);
    setRecoveryLoading(true);
    try {
      const [paymentsRes, customersRes, banksRes] = await Promise.all([
        api.get('/payments', { params: { salesman_id: salesman.id } }),
        api.get(`/salesmen/${salesman.id}/customers`),
        api.get('/bank/accounts', { params: { company_id: salesman.company_id } })
      ]);
      setRecoveryPayments(paymentsRes.data.data || []);
      setRecoveryCustomers(customersRes.data.data || []);
      setBankAccounts(banksRes.data.data || []);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to load recovery data.');
    } finally {
      setRecoveryLoading(false);
    }
  };

  const handleAddRecovery = async (e) => {
    e.preventDefault();
    if (!recoveryForm.customer_id || !recoveryForm.amount || Number(recoveryForm.amount) <= 0) {
      toast.error('Select a customer and enter a valid amount.');
      return;
    }
    if (recoveryForm.method === 'bank' && !recoveryForm.bank_account_id) {
      toast.error('Select a bank account.');
      return;
    }
    setSavingRecovery(true);
    try {
      const res = await api.post('/payments', {
        customer_id: recoveryForm.customer_id,
        salesman_id: recoverySalesman.id,
        amount: Number(recoveryForm.amount),
        method: recoveryForm.method,
        bank_account_id: recoveryForm.method === 'bank' ? recoveryForm.bank_account_id : null,
        notes: recoveryForm.notes || null,
        date: recoveryForm.date || undefined
      });
      setRecoveryPayments((prev) => [res.data.data, ...prev]);
      setRecoveryForm(EMPTY_RECOVERY_FORM);
      toast.success('Recovery recorded and approved.');
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to record recovery.');
    } finally {
      setSavingRecovery(false);
    }
  };

  const recoveryTotalCollected = recoveryPayments
    .filter((p) => p.status === 'approved')
    .reduce((s, p) => s + Number(p.amount), 0);

  const tabs = [
    { key: 'pending', label: 'Pending Approval', count: pending.length },
    { key: 'all', label: 'All Salesmen', count: salesmen.length },
    { key: 'performance', label: 'Performance' }
  ];

  return (
    <div className="p-6">
      <PageHeader
        title="Salesmen"
        subtitle="Approve self-registered salesmen, manage accounts, and review performance"
        action={
          <div className="flex items-center gap-3">
            <CityFilter selectedCity={selectedCity} onChange={setSelectedCity} />
            {tab !== 'performance' && (
              <Button variant="accent" onClick={openAddModal} className="flex items-center gap-2">
                <Plus size={16} /> Add Salesman
              </Button>
            )}
          </div>
        }
      />

      <div className="flex gap-2 mb-6">
        {tabs.map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
              tab === t.key ? 'bg-navy text-white' : 'bg-white text-gray-600 border border-gray-200 hover:bg-gray-50'
            } ${t.key === 'pending' && t.count > 0 && tab !== t.key ? `${PENDING_RING} text-orange font-semibold animate-pulse` : ''}`}
          >
            {t.label}{t.count !== undefined ? ` (${t.count})` : ''}
          </button>
        ))}
      </div>

      {error && (
        <div className="mb-6 bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-xl text-sm">
          {error}
        </div>
      )}

      {tab === 'performance' ? (
        <PerformanceTab salesmen={salesmen} onViewLedger={onViewLedger} toast={toast} />
      ) : loading ? (
        <SkeletonTable rows={6} cols={5} />
      ) : tab === 'pending' ? (
        <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden">
          {pending.length === 0 ? (
            <EmptyState icon={UserCheck} title="No salesmen awaiting approval" subtitle="Self-registered salesmen will show up here" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Name</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Phone</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Photo & CNIC</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Registered</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {pending.map((s, i) => (
                    <tr
                      key={s.id}
                      className={`border-b border-gray-50 last:border-0 hover:bg-gray-50/80 transition-colors ${
                        i % 2 === 1 ? 'bg-gray-50/40' : ''
                      }`}
                    >
                      <td className="px-6 py-3.5 font-medium text-navy">{s.full_name}</td>
                      <td className="px-6 py-3.5 text-gray-600">{s.phone}</td>
                      <td className="px-6 py-3.5">
                        <div className="flex items-center gap-3">
                          {s.profile_photo_url ? (
                            <a href={s.profile_photo_url} target="_blank" rel="noreferrer">
                              <img src={s.profile_photo_url} alt="" className="w-10 h-10 rounded-full object-cover border border-gray-200" />
                            </a>
                          ) : (
                            <span className="w-10 h-10 rounded-full bg-gray-100 text-gray-300 flex items-center justify-center text-[10px]">No photo</span>
                          )}
                          <div className="text-xs">
                            <p className="font-medium text-navy">{s.nic_number || 'No CNIC given'}</p>
                            <p className="space-x-2">
                              {s.nic_image_url && <a href={s.nic_image_url} target="_blank" rel="noreferrer" className="text-navy hover:underline">Front</a>}
                              {s.nic_back_image_url && <a href={s.nic_back_image_url} target="_blank" rel="noreferrer" className="text-navy hover:underline">Back</a>}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="px-6 py-3.5 text-gray-500">
                        {new Date(s.created_at).toLocaleDateString('en-GB')}
                      </td>
                      <td className="px-6 py-3.5">
                        <Button
                          variant="accent"
                          className="text-xs px-3 py-1.5"
                          onClick={() => handleApprove(s)}
                          disabled={approvingId === s.id}
                        >
                          {approvingId === s.id ? 'Approving...' : 'Approve'}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : (
        <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden">
          {salesmen.length === 0 ? (
            <EmptyState icon={UserCog} title="No salesmen found" subtitle="Add a salesman account to get started" />
          ) : (
            <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                  <th className="px-4 py-3 font-semibold text-xs uppercase tracking-wide w-10"></th>
                  <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Name</th>
                  <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Position</th>
                  <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Phone</th>
                  <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Email</th>
                  <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Status</th>
                  <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Customers</th>
                  <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Actions</th>
                </tr>
              </thead>
              <tbody>
                {salesmen.map((s, i) => {
                  const isExpanded = expandedId === s.id;
                  return (
                  <React.Fragment key={s.id}>
                  <tr
                    className={`border-b border-gray-50 last:border-0 hover:bg-gray-50/80 transition-colors ${
                      i % 2 === 1 ? 'bg-gray-50/40' : ''
                    } ${isExpanded ? 'bg-navy-chip/30' : ''}`}
                  >
                    <td className="px-4 py-3.5">
                      <button
                        onClick={() => setExpandedId(isExpanded ? null : s.id)}
                        className="p-1.5 rounded-lg text-gray-400 hover:text-navy hover:bg-navy/10 transition-colors"
                        title={isExpanded ? 'Hide details' : 'View full details'}
                      >
                        {isExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                      </button>
                    </td>
                    <td
                      className="px-6 py-3.5 font-medium text-navy cursor-pointer hover:underline"
                      onClick={() => setExpandedId(isExpanded ? null : s.id)}
                      title="View full details"
                    >
                      {s.full_name}
                    </td>
                    <td className="px-6 py-3.5 text-gray-600">{s.position || '—'}</td>
                    <td className="px-6 py-3.5 text-gray-600">{s.phone || '—'}</td>
                    <td className="px-6 py-3.5 text-gray-600">{s.email || '—'}</td>
                    <td className="px-6 py-3.5">
                      <span
                        className={`inline-block px-3 py-1 rounded-full text-xs font-semibold ${
                          !s.is_active
                            ? 'bg-gray-100 text-gray-500'
                            : s.is_approved
                              ? 'bg-emerald-50 text-emerald-700'
                              : 'bg-amber-50 text-amber-700'
                        }`}
                      >
                        {!s.is_active ? 'Inactive' : s.is_approved ? 'Active' : 'Pending'}
                      </span>
                    </td>
                    <td className="px-6 py-3.5">
                      <button
                        onClick={() => openAssignedCustomers(s)}
                        className="flex items-center gap-1.5 bg-navy-chip text-navy border-none rounded-lg px-3 py-1.5 text-xs font-semibold hover:bg-navy-chip/70 transition-colors"
                      >
                        <Users size={13} /> {s.customer_count || 0} Customers
                      </button>
                    </td>
                    <td className="px-6 py-3.5">
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => openRecovery(s)}
                          className="p-2 rounded-lg text-emerald-600 hover:bg-emerald-50 transition-colors"
                          title="Recovery"
                        >
                          <Banknote size={15} />
                        </button>
                        <button
                          onClick={() => openEditModal(s)}
                          className="p-2 rounded-lg text-navy hover:bg-navy/10 transition-colors"
                          title="Edit"
                        >
                          <Pencil size={15} />
                        </button>
                        <button
                          onClick={() => handleToggleActive(s)}
                          disabled={busyId === s.id}
                          className={`p-2 rounded-lg transition-colors ${
                            s.is_active ? 'text-red-600 hover:bg-red-50' : 'text-emerald-600 hover:bg-emerald-50'
                          }`}
                          title={s.is_active ? 'Deactivate' : 'Reactivate'}
                        >
                          {s.is_active ? <UserX size={15} /> : <UserCheck2 size={15} />}
                        </button>
                        <button
                          onClick={() => handleDeletePermanently(s)}
                          disabled={busyId === s.id}
                          className="p-2 rounded-lg text-red-600 hover:bg-red-50 transition-colors"
                          title="Delete permanently"
                        >
                          <Trash2 size={15} />
                        </button>
                      </div>
                    </td>
                  </tr>
                  {isExpanded && (
                    <tr className="bg-navy-chip/10 border-b border-gray-100">
                      <td colSpan={8} className="px-8 py-6">
                        <div className="flex flex-col md:flex-row gap-6">
                          <div className="flex flex-col items-center gap-2 flex-shrink-0">
                            {s.profile_photo_url ? (
                              <img
                                src={s.profile_photo_url}
                                alt={s.full_name}
                                className="w-24 h-24 rounded-2xl object-cover border border-gray-200 shadow-sm"
                              />
                            ) : (
                              <div className="w-24 h-24 rounded-2xl bg-navy-chip text-navy flex items-center justify-center text-2xl font-bold border border-gray-200">
                                {getInitials(s.full_name)}
                              </div>
                            )}
                            <span className="text-xs text-gray-400">Profile Photo</span>
                            <button
                              onClick={() => openAssignedCustomers(s)}
                              className="flex items-center gap-1.5 bg-navy-chip text-navy border-none rounded-lg px-3 py-1.5 text-xs font-semibold hover:bg-navy-chip/70 transition-colors whitespace-nowrap mt-1"
                            >
                              <Users size={13} /> Manage Customers
                            </button>
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-3 flex-1">
                            <div className="flex items-center gap-2 text-sm">
                              <Phone size={14} className="text-gray-400 flex-shrink-0" />
                              <span className="text-gray-500">Phone:</span>
                              <span className="font-medium text-navy">{s.phone || '—'}</span>
                            </div>
                            <div className="flex items-center gap-2 text-sm">
                              <Mail size={14} className="text-gray-400 flex-shrink-0" />
                              <span className="text-gray-500">Email:</span>
                              <span className="font-medium text-navy">{s.email || '—'}</span>
                            </div>
                            <div className="flex items-center gap-2 text-sm">
                              <Briefcase size={14} className="text-gray-400 flex-shrink-0" />
                              <span className="text-gray-500">Position:</span>
                              <span className="font-medium text-navy">{s.position || '—'}</span>
                            </div>
                            <div className="flex items-center gap-2 text-sm">
                              <MapPin size={14} className="text-gray-400 flex-shrink-0" />
                              <span className="text-gray-500">Branch:</span>
                              <span className="font-medium text-navy">{CITY_LABELS[s.company_id] || '—'}</span>
                            </div>
                            <div className="flex items-center gap-2 text-sm">
                              <IdCard size={14} className="text-gray-400 flex-shrink-0" />
                              <span className="text-gray-500">CNIC Number:</span>
                              <span className="font-medium text-navy">{s.nic_number || '—'}</span>
                            </div>
                            <div className="flex items-center gap-2 text-sm">
                              <Calendar size={14} className="text-gray-400 flex-shrink-0" />
                              <span className="text-gray-500">Registered:</span>
                              <span className="font-medium text-navy">
                                {s.created_at ? new Date(s.created_at).toLocaleDateString('en-GB') : '—'}
                              </span>
                            </div>
                          </div>

                          <div className="flex gap-4 flex-shrink-0">
                            <div className="flex flex-col items-center gap-1.5">
                              <span className="text-xs text-gray-400">CNIC Front</span>
                              {s.nic_image_url ? (
                                <a href={s.nic_image_url} target="_blank" rel="noreferrer">
                                  <img
                                    src={s.nic_image_url}
                                    alt="CNIC Front"
                                    className="w-28 h-20 rounded-lg object-cover border border-gray-200 hover:opacity-80 transition-opacity"
                                  />
                                </a>
                              ) : (
                                <div className="w-28 h-20 rounded-lg bg-gray-100 border border-gray-200 flex items-center justify-center text-gray-300">
                                  <IdCard size={20} />
                                </div>
                              )}
                            </div>
                            <div className="flex flex-col items-center gap-1.5">
                              <span className="text-xs text-gray-400">CNIC Back</span>
                              {s.nic_back_image_url ? (
                                <a href={s.nic_back_image_url} target="_blank" rel="noreferrer">
                                  <img
                                    src={s.nic_back_image_url}
                                    alt="CNIC Back"
                                    className="w-28 h-20 rounded-lg object-cover border border-gray-200 hover:opacity-80 transition-opacity"
                                  />
                                </a>
                              ) : (
                                <div className="w-28 h-20 rounded-lg bg-gray-100 border border-gray-200 flex items-center justify-center text-gray-300">
                                  <IdCard size={20} />
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                  </React.Fragment>
                  );
                })}
              </tbody>
            </table>
            </div>
          )}
        </div>
      )}

      {showModal && (
        <Modal title={editing ? 'Edit Salesman' : 'Add Salesman'} onClose={() => setShowModal(false)}>
          <form onSubmit={handleSave} className="space-y-4">
            {!editing && user?.role === 'super_admin' && (
              <div className="bg-navy-chip/40 border border-navy-chip rounded-lg px-3.5 py-2 text-xs text-navy">
                Adding to: <strong>{selectedCity === 'all' ? 'Karachi (default)' : CITY_LABELS[selectedCity] || 'selected branch'}</strong>
              </div>
            )}
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Full Name *</label>
              <input
                type="text"
                required
                value={form.full_name}
                onChange={(e) => setForm({ ...form, full_name: e.target.value })}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Position</label>
              <input
                type="text"
                placeholder="e.g. Sales Executive, Area Manager"
                value={form.position}
                onChange={(e) => setForm({ ...form, position: e.target.value })}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">Phone</label>
              <input
                type="text"
                value={form.phone}
                onChange={(e) => setForm({ ...form, phone: e.target.value })}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
            </div>
            {!editing && (
              <>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1.5">Email *</label>
                  <input
                    type="email"
                    required
                    value={form.email}
                    onChange={(e) => setForm({ ...form, email: e.target.value })}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1.5">Password *</label>
                  <input
                    type="password"
                    required
                    value={form.password}
                    onChange={(e) => setForm({ ...form, password: e.target.value })}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
                  />
                </div>
                <p className="text-xs text-gray-400">
                  This creates an account directly (auto-approved). Most salesmen should instead self-register from the phone app and be approved from the "Pending Approval" tab.
                </p>

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1.5">Assign Customers (optional)</label>
                  <div className="relative mb-2">
                    <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                    <input
                      type="text"
                      value={customerSearch}
                      onChange={(e) => setCustomerSearch(e.target.value)}
                      placeholder="Search customers..."
                      className="w-full border border-gray-200 rounded-lg pl-8 pr-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy-chip focus:border-navy transition-shadow"
                    />
                  </div>
                  <div className="max-h-[200px] overflow-y-auto border border-gray-200 rounded-lg">
                    {customers
                      .filter((c) => c.company_id === targetCompanyId)
                      .filter((c) => c.full_name.toLowerCase().includes(customerSearch.toLowerCase()))
                      .map((c) => (
                        <label
                          key={c.id}
                          className="flex items-center px-3 py-2 cursor-pointer border-b border-gray-50 last:border-0 hover:bg-gray-50"
                        >
                          <input
                            type="checkbox"
                            checked={selectedCustomerIds.includes(c.id)}
                            onChange={() => toggleCustomer(c.id)}
                            className="mr-2.5"
                          />
                          <span className="text-sm text-gray-700 truncate">{c.full_name}</span>
                          <span className="ml-auto text-xs text-gray-400 flex-shrink-0">{c.phone}</span>
                        </label>
                      ))}
                    {customers.filter((c) => c.company_id === targetCompanyId).length === 0 && (
                      <p className="text-xs text-gray-400 text-center py-4">No customers in this branch yet.</p>
                    )}
                  </div>
                  <p className="text-xs text-gray-400 mt-1.5">{selectedCustomerIds.length} customer{selectedCustomerIds.length === 1 ? '' : 's'} selected</p>
                </div>
              </>
            )}
            {editing && (
              <p className="text-xs text-gray-400">Email and password can't be changed here — only name, phone and position.</p>
            )}
            <div className="flex justify-end gap-3 pt-2">
              <Button type="button" variant="secondary" onClick={() => setShowModal(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="accent" disabled={saving}>
                {saving ? 'Saving...' : 'Save'}
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {assignedSalesman && (
        <Modal title={`Assigned Customers — ${assignedSalesman.full_name}`} onClose={() => setAssignedSalesman(null)}>
          {assignedLoading ? (
            <p className="text-sm text-gray-400 py-6 text-center">Loading…</p>
          ) : assignedCustomers.length === 0 ? (
            <EmptyState icon={Users} title="No customers assigned" subtitle="Assign customers to this salesman from the Customers page" />
          ) : (
            <div className="max-h-[400px] overflow-y-auto -mx-1 space-y-2">
              {assignedCustomers.map((c) => (
                <div key={c.id} className="flex items-center gap-3 border border-gray-100 rounded-xl px-3.5 py-2.5 mx-1">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-navy truncate">{c.full_name}</p>
                    <p className="text-xs text-gray-400 truncate">{c.shop_name || c.phone}</p>
                  </div>
                  <select
                    defaultValue={assignedSalesman.id}
                    disabled={reassigningId === c.id}
                    onChange={(e) => handleReassign(c, e.target.value)}
                    className="border border-gray-300 rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white disabled:opacity-50"
                  >
                    <option value={assignedSalesman.id}>{assignedSalesman.full_name} (current)</option>
                    <option value="">— Unassign —</option>
                    {salesmen.filter((s) => s.id !== assignedSalesman.id).map((s) => (
                      <option key={s.id} value={s.id}>Reassign to {s.full_name}</option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
          )}

          <div className="border-t border-gray-100 mt-5 pt-5">
            <label className="block text-sm font-medium text-gray-700 mb-1.5">Assign More Customers</label>
            <div className="relative mb-2">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                type="text"
                value={assignMoreSearch}
                onChange={(e) => setAssignMoreSearch(e.target.value)}
                placeholder="Search customers to assign..."
                className="w-full border border-gray-200 rounded-lg pl-8 pr-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy-chip focus:border-navy transition-shadow"
              />
            </div>
            <div className="max-h-[200px] overflow-y-auto border border-gray-200 rounded-lg">
              {customers
                .filter((c) => c.company_id === assignedSalesman.company_id)
                .filter((c) => !assignedCustomers.some((ac) => ac.id === c.id))
                .filter((c) => c.full_name.toLowerCase().includes(assignMoreSearch.toLowerCase()))
                .map((c) => (
                  <label
                    key={c.id}
                    className="flex items-center px-3 py-2 cursor-pointer border-b border-gray-50 last:border-0 hover:bg-gray-50"
                  >
                    <input
                      type="checkbox"
                      checked={assignMoreIds.includes(c.id)}
                      onChange={() => toggleAssignMore(c.id)}
                      className="mr-2.5"
                    />
                    <span className="text-sm text-gray-700 truncate">{c.full_name}</span>
                    <span className="ml-auto text-xs text-gray-400 flex-shrink-0">
                      {c.salesman_id ? 'Reassign' : 'Unassigned'}
                    </span>
                  </label>
                ))}
              {customers
                .filter((c) => c.company_id === assignedSalesman.company_id)
                .filter((c) => !assignedCustomers.some((ac) => ac.id === c.id)).length === 0 && (
                <p className="text-xs text-gray-400 text-center py-4">Every customer in this branch is already assigned here.</p>
              )}
            </div>
            <div className="flex items-center justify-between mt-1.5">
              <p className="text-xs text-gray-400">{assignMoreIds.length} selected</p>
              <Button
                type="button"
                variant="accent"
                disabled={assignMoreIds.length === 0 || assigningMore}
                onClick={handleAssignMore}
              >
                {assigningMore ? 'Assigning...' : `Assign ${assignMoreIds.length || ''}`.trim()}
              </Button>
            </div>
          </div>

          <div className="flex justify-end pt-4">
            <Button type="button" variant="secondary" onClick={() => setAssignedSalesman(null)}>Close</Button>
          </div>
        </Modal>
      )}

      {recoverySalesman && (
        <Modal title={`Recovery — ${recoverySalesman.full_name}`} onClose={() => setRecoverySalesman(null)}>
          {recoveryLoading ? (
            <p className="text-sm text-gray-400 py-6 text-center">Loading…</p>
          ) : (
            <>
              <form onSubmit={handleAddRecovery} className="space-y-3 mb-5 pb-5 border-b border-gray-100">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Customer *</label>
                    <CustomerSelect
                      value={recoveryForm.customer_id}
                      onChange={(e) => setRecoveryForm({ ...recoveryForm, customer_id: e.target.value })}
                      customers={recoveryCustomers}
                      placeholder="Search or select..."
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Amount *</label>
                    <input
                      type="number"
                      min="1"
                      step="0.01"
                      value={recoveryForm.amount}
                      onChange={(e) => setRecoveryForm({ ...recoveryForm, amount: e.target.value })}
                      className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Date *</label>
                    <input
                      type="date"
                      required
                      max={todayStr()}
                      value={recoveryForm.date}
                      onChange={(e) => setRecoveryForm({ ...recoveryForm, date: e.target.value })}
                      className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Method</label>
                    <select
                      value={recoveryForm.method}
                      onChange={(e) => setRecoveryForm({ ...recoveryForm, method: e.target.value, bank_account_id: '' })}
                      className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
                    >
                      <option value="cash">Cash</option>
                      <option value="bank">Bank Transfer</option>
                    </select>
                  </div>
                  {recoveryForm.method === 'bank' && (
                    <div>
                      <label className="block text-xs font-medium text-gray-700 mb-1">Bank Account *</label>
                      <select
                        value={recoveryForm.bank_account_id}
                        onChange={(e) => setRecoveryForm({ ...recoveryForm, bank_account_id: e.target.value })}
                        className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
                      >
                        <option value="">— Select —</option>
                        {withoutDirectTransfer(bankAccounts).map((b) => (
                          <option key={b.id} value={b.id}>{b.account_name} — {b.bank_name}</option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Notes (optional)</label>
                  <input
                    type="text"
                    value={recoveryForm.notes}
                    onChange={(e) => setRecoveryForm({ ...recoveryForm, notes: e.target.value })}
                    className="w-full border border-gray-300 rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
                  />
                </div>
                <Button type="submit" variant="accent" disabled={savingRecovery} className="w-full">
                  {savingRecovery ? 'Recording...' : '+ Record Recovery'}
                </Button>
              </form>

              <div className="flex justify-between items-center mb-3">
                <h4 className="text-sm font-semibold text-navy">Collection History</h4>
                <span className="text-sm font-semibold text-emerald-600">Total: PKR {recoveryTotalCollected.toLocaleString()}</span>
              </div>
              {recoveryPayments.length === 0 ? (
                <p className="text-sm text-gray-400 py-6 text-center">No recoveries recorded yet.</p>
              ) : (
                <div className="max-h-[280px] overflow-y-auto -mx-1 space-y-2">
                  {recoveryPayments.map((p) => (
                    <div key={p.id} className="flex items-center gap-3 border border-gray-100 rounded-xl px-3.5 py-2.5 mx-1">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-navy truncate">{p.customer?.full_name || '—'}</p>
                        <p className="text-xs text-gray-400 truncate">
                          {new Date(p.created_at).toLocaleDateString('en-GB')} · {p.method}
                          {p.bank_accounts ? ` (${p.bank_accounts.account_name})` : ''}
                        </p>
                      </div>
                      <div className="text-right flex-shrink-0">
                        <p className="text-sm font-semibold text-navy">PKR {Number(p.amount).toLocaleString()}</p>
                        <StatusBadgeMini status={p.status} />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
          <div className="flex justify-end pt-4">
            <Button type="button" variant="secondary" onClick={() => setRecoverySalesman(null)}>Close</Button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function StatusBadgeMini({ status }) {
  const classes = status === 'approved'
    ? 'bg-emerald-50 text-emerald-700'
    : status === 'rejected'
      ? 'bg-red-50 text-red-600'
      : 'bg-amber-50 text-amber-700';
  return <span className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase ${classes}`}>{status}</span>;
}

// ── Performance ──
// Backed by GET /api/v1/analytics/salesman/:id — an endpoint that already
// existed but wasn't used by any page yet.

// A titled table block for the Performance view. rows are arrays of cells (strings
// or JSX); an optional foot row gives the totals.
function PerfTable({ title, subtitle, head, align = [], rows, foot, empty }) {
  const cls = (i) => (align[i] === 'right' ? 'text-right' : 'text-left');
  return (
    <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden mb-6">
      <div className="px-6 py-4 border-b border-gray-100 bg-gray-50/50">
        <h3 className="font-semibold text-navy text-sm">{title} <span className="text-gray-400 font-medium">({rows.length})</span></h3>
        {subtitle && <p className="text-xs text-gray-400 mt-0.5">{subtitle}</p>}
      </div>
      {rows.length === 0 ? (
        <p className="px-6 py-8 text-sm text-gray-400 text-center">{empty}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-gray-500 bg-gray-50 border-b border-gray-100">
                {head.map((h, i) => (
                  <th key={h} className={`px-6 py-3 font-semibold text-xs uppercase tracking-wide ${cls(i)} ${i === 0 ? 'w-10' : ''}`}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((cells, ri) => (
                <tr key={ri} className={`border-b border-gray-50 last:border-0 ${ri % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                  {cells.map((c, ci) => (
                    <td key={ci} className={`px-6 py-3 ${cls(ci)} ${ci === 0 ? 'text-xs font-semibold text-gray-400' : 'text-gray-700'}`}>{c}</td>
                  ))}
                </tr>
              ))}
            </tbody>
            {foot && (
              <tfoot>
                <tr className="bg-navy-chip/40 border-t border-gray-100 font-bold text-navy">
                  {foot.map((c, ci) => <td key={ci} className={`px-6 py-3 ${cls(ci)}`}>{c}</td>)}
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
    </div>
  );
}

function PerfStatus({ status }) {
  const tone = status === 'approved' ? 'bg-emerald-50 text-emerald-700' : status === 'rejected' ? 'bg-red-50 text-red-600' : 'bg-amber-50 text-amber-700';
  return <span className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${tone}`}>{status}</span>;
}

function PerformanceTab({ salesmen, onViewLedger, toast }) {
  const [userId, setUserId] = useState('');
  const [dateFrom, setDateFrom] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1).toISOString().split('T')[0];
  });
  const [dateTo, setDateTo] = useState(() => new Date().toISOString().split('T')[0]);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [balances, setBalances] = useState({});

  const load = useCallback(async () => {
    if (!userId) return;
    setLoading(true);
    try {
      const res = await api.get(`/analytics/salesman/${userId}`, { params: { from: dateFrom, to: dateTo } });
      setData(res.data.data);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to load performance data.');
    } finally {
      setLoading(false);
    }
  }, [userId, dateFrom, dateTo, toast]);

  useEffect(() => { load(); }, [load]);

  // Lazy-load ledger balances for the customers in the visit log.
  useEffect(() => {
    if (!data?.visits) return;
    const customerIds = [...new Set(data.visits.map((v) => v.customer_id).filter(Boolean))];
    const toFetch = customerIds.filter((id) => !(id in balances));
    if (toFetch.length === 0) return;
    Promise.all(
      toFetch.map((id) =>
        api.get(`/ledger/${id}`).then((res) => ({ id, balance: res.data.data.currentBalance || 0 })).catch(() => ({ id, balance: null }))
      )
    ).then((results) => {
      setBalances((prev) => {
        const next = { ...prev };
        results.forEach((r) => { next[r.id] = r.balance; });
        return next;
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const visitsByCustomer = useMemo(() => {
    if (!data?.visits) return [];
    const map = new Map();
    data.visits.forEach((v) => {
      const key = v.customer_id;
      if (!map.has(key)) {
        map.set(key, { customerId: key, name: v.users?.full_name || 'Unknown', lastVisit: v.visited_at, totalVisits: 0, notes: v.notes });
      }
      const entry = map.get(key);
      entry.totalVisits += 1;
      if (new Date(v.visited_at) > new Date(entry.lastVisit)) {
        entry.lastVisit = v.visited_at;
        entry.notes = v.notes || entry.notes;
      }
    });
    return Array.from(map.values()).sort((a, b) => new Date(b.lastVisit) - new Date(a.lastVisit));
  }, [data]);

  const rangeMs = useMemo(() => {
    const from = new Date(dateFrom);
    const to = new Date(dateTo);
    to.setHours(23, 59, 59, 999);
    return { from, to, spanMs: Math.max(to - from, 0) };
  }, [dateFrom, dateTo]);

  const weekCount = Math.max(1, Math.ceil(rangeMs.spanMs / (7 * 24 * 60 * 60 * 1000)));

  const weekBucket = useCallback((dateStr) => {
    const idx = Math.floor((new Date(dateStr) - rangeMs.from) / (7 * 24 * 60 * 60 * 1000));
    return Math.min(weekCount - 1, Math.max(0, idx));
  }, [rangeMs, weekCount]);

  const weeklyOrders = useMemo(() => {
    const buckets = Array.from({ length: weekCount }, () => 0);
    (data?.orders || []).forEach((o) => { if (o.created_at) buckets[weekBucket(o.created_at)] += 1; });
    return buckets;
  }, [data, weekCount, weekBucket]);

  const weeklyCollections = useMemo(() => {
    const buckets = Array.from({ length: weekCount }, () => 0);
    (data?.payments || []).forEach((p) => { if (p.created_at) buckets[weekBucket(p.created_at)] += Number(p.amount); });
    return buckets;
  }, [data, weekCount, weekBucket]);

  const maxOrders = Math.max(...weeklyOrders, 1);
  const maxCollections = Math.max(...weeklyCollections, 1);
  const avgOrderValue = data && data.totalOrders > 0 ? data.totalSales / data.totalOrders : 0;

  const handleExportVisitLog = () => {
    const visits = data?.visits || [];
    if (visits.length === 0) { toast.error('No visits to export.'); return; }
    const selected = salesmen.find((s) => s.id === userId);
    exportTableToExcel({
      sheetName: 'Visit Log',
      head: ['Date & Time', 'Customer', 'Notes', 'Latitude', 'Longitude', 'Map Link'],
      rows: visits.map((v) => [
        visitStamp(v.visited_at),
        v.users?.shop_name || v.users?.full_name || '',
        v.notes || '',
        hasCoords(v) ? Number(v.latitude) : '',
        hasCoords(v) ? Number(v.longitude) : '',
        hasCoords(v) ? visitMapLink(v.latitude, v.longitude) : 'No location captured'
      ]),
      filename: `${(selected?.full_name || 'salesman').replace(/s+/g, '-')}-visit-log-${dateFrom}-to-${dateTo}`
    });
  };

  const handleExportVisits = () => {
    if (visitsByCustomer.length === 0) { toast.error('No visits to export.'); return; }
    const selected = salesmen.find((s) => s.id === userId);
    exportTableToExcel({
      sheetName: 'Visits',
      head: ['Customer', 'Last Visit', 'Total Visits', 'Outstanding (PKR)', 'Notes'],
      rows: visitsByCustomer.map((v) => [
        v.name,
        new Date(v.lastVisit).toLocaleDateString('en-GB'),
        v.totalVisits,
        balances[v.customerId] ?? '',
        v.notes || ''
      ]),
      filename: `${(selected?.full_name || 'salesman').replace(/\s+/g, '-')}-visits-${dateFrom}-to-${dateTo}`
    });
  };

  return (
    <div>
      <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5 mb-6 flex flex-wrap gap-4 items-end justify-between">
        <div className="flex flex-wrap gap-4 items-end">
          <div className="min-w-[220px]">
            <label className="block text-sm font-medium text-gray-700 mb-1.5">Salesman</label>
            <select
              value={userId}
              onChange={(e) => setUserId(e.target.value)}
              className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow bg-white"
            >
              <option value="">— Select a salesman —</option>
              {salesmen.map((s) => (
                <option key={s.id} value={s.id}>{s.full_name}</option>
              ))}
            </select>
          </div>
          <DateRangeFilter
            from={dateFrom}
            to={dateTo}
            defaultPreset="This Month"
            onApply={(from, to) => { setDateFrom(from); setDateTo(to); }}
          />
        </div>
        {userId && (
          <button
            onClick={handleExportVisits}
            className="flex items-center gap-1.5 border border-gray-200 text-navy hover:bg-gray-50 text-sm font-medium px-3.5 py-2.5 rounded-lg transition-colors"
          >
            <Download size={15} /> Export Visits
          </button>
        )}
      </div>

      {!userId ? (
        <div className="bg-white rounded-2xl shadow-card border border-gray-100">
          <EmptyState icon={BarChart3} title="Select a salesman" subtitle="Choose a salesman above to review their performance" />
        </div>
      ) : loading || !data ? (
        <SkeletonTable rows={5} cols={4} />
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-5 mb-6">
            <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5 flex items-center gap-4">
              <div className="w-12 h-12 rounded-xl bg-navy-chip text-navy flex items-center justify-center flex-shrink-0">
                <ShoppingCart size={22} />
              </div>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">Total Orders</p>
                <p className="text-2xl font-bold text-navy leading-tight">{data.totalOrders}</p>
                <p className="text-xs text-gray-400">Sales PKR {Number(data.totalSales || 0).toLocaleString()}</p>
              </div>
            </div>
            <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5 flex items-center gap-4">
              <div className="w-12 h-12 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center flex-shrink-0">
                <Wallet size={22} />
              </div>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">Collections</p>
                <p className="text-2xl font-bold text-navy leading-tight">PKR {Number(data.totalCollected).toLocaleString()}</p>
                <p className="text-xs text-gray-400">Cash {Number(data.collectedCash || 0).toLocaleString()} · Bank/online {Number(data.collectedBank || 0).toLocaleString()}</p>
              </div>
            </div>
            <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5 flex items-center gap-4">
              <div className="w-12 h-12 rounded-xl bg-orange/10 text-orange flex items-center justify-center flex-shrink-0">
                <Footprints size={22} />
              </div>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">Customer Visits</p>
                <p className="text-2xl font-bold text-navy leading-tight">{data.totalVisits}</p>
              </div>
            </div>
            <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5 flex items-center gap-4">
              <div className="w-12 h-12 rounded-xl bg-navy-chip text-navy flex items-center justify-center flex-shrink-0">
                <TrendingUp size={22} />
              </div>
              <div>
                <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">Avg Order Value</p>
                <p className="text-2xl font-bold text-navy leading-tight">PKR {Math.round(avgOrderValue).toLocaleString()}</p>
              </div>
            </div>
          </div>

          {/* Second row: the money picture — what is with the salesman right now */}
          <div className="grid grid-cols-2 xl:grid-cols-5 gap-4 mb-6">
            {[
              { label: 'Total Sales', value: `PKR ${Number(data.totalSales || 0).toLocaleString()}`, sub: `${data.totalOrders} order(s) · ${data.deliveredOrders || 0} delivered`, tone: 'text-navy' },
              { label: 'Cash In Hand', value: `PKR ${Number(data.cashInHand || 0).toLocaleString()}`, sub: `Collected ${Number(data.totalCashCollected || 0).toLocaleString()} − deposited ${Number(data.totalDeposited || 0).toLocaleString()}`, tone: 'text-orange' },
              { label: 'Pending Approval', value: `PKR ${Number(data.pendingCollected || 0).toLocaleString()}`, sub: `${data.pendingCount || 0} payment(s) waiting`, tone: 'text-amber-600' },
              { label: 'Deposit Waiting', value: `PKR ${Number(data.pendingDeposit || 0).toLocaleString()}`, sub: 'cash deposit awaiting approval', tone: 'text-amber-600' },
              { label: 'Customers', value: data.totalCustomers, sub: 'assigned to this salesman', tone: 'text-navy' },
            ].map((c) => (
              <div key={c.label} className="bg-white rounded-2xl shadow-card border border-gray-100 px-4 py-3.5">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">{c.label}</p>
                <p className={`text-xl font-bold leading-tight ${c.tone}`}>{c.value}</p>
                <p className="text-[11px] text-gray-400 mt-0.5">{c.sub}</p>
              </div>
            ))}
          </div>

          {/* Customer-wise: orders, sales, collected and what each still owes */}
          <PerfTable
            title="Customer-wise Sales & Recovery"
            subtitle="Each customer of this salesman — orders and sales placed, money collected, and the balance still outstanding"
            empty="No customers assigned yet"
            head={['#', 'Customer', 'Orders', 'Sales', 'Collected', 'Outstanding']}
            align={['', '', 'right', 'right', 'right', 'right']}
            rows={(data.customerBreakdown || []).map((c, i) => [
              i + 1,
              <div key="n"><p className="font-semibold text-navy">{c.name}</p>{c.contact && <p className="text-xs text-gray-400">{c.contact}</p>}</div>,
              c.orders,
              `PKR ${Number(c.sales).toLocaleString()}`,
              <span key="c" className="text-emerald-600 font-semibold">PKR {Number(c.collected).toLocaleString()}</span>,
              <span key="o" className={c.outstanding > 0 ? 'text-red-600 font-semibold' : 'text-gray-500'}>{c.outstanding == null ? '—' : `PKR ${Number(c.outstanding).toLocaleString()}`}</span>,
            ])}
            foot={['', 'Total', (data.customerBreakdown || []).reduce((t, c) => t + c.orders, 0),
              `PKR ${(data.customerBreakdown || []).reduce((t, c) => t + Number(c.sales), 0).toLocaleString()}`,
              `PKR ${(data.customerBreakdown || []).reduce((t, c) => t + Number(c.collected), 0).toLocaleString()}`,
              `PKR ${(data.customerBreakdown || []).reduce((t, c) => t + (Number(c.outstanding) || 0), 0).toLocaleString()}`]}
          />

          <PerfTable
            title="Orders in this period"
            subtitle="Orders from this salesman's customers"
            empty="No orders in this period"
            head={['#', 'Date & Time', 'Customer', 'Status', 'Amount']}
            align={['', '', '', '', 'right']}
            rows={(data.orders || []).map((o, i) => [
              i + 1,
              visitStamp(o.created_at),
              o.users?.full_name || '—',
              <span key="s" className="capitalize">{o.status}</span>,
              `PKR ${Number(o.total_amount).toLocaleString()}`,
            ])}
          />

          <PerfTable
            title="Payments collected in this period"
            subtitle="Every payment the salesman recorded — cash, bank transfer and online — and its approval status"
            empty="No payments recorded in this period"
            head={['#', 'Date & Time', 'Customer', 'Method', 'Amount', 'Status']}
            align={['', '', '', '', 'right', '']}
            rows={(data.recoveries || []).map((r, i) => [
              i + 1,
              visitStamp(r.created_at),
              r.users?.shop_name || r.users?.full_name || '—',
              <span key="m" className="capitalize">{r.payment_type === 'cash' ? 'Cash' : String(r.payment_method || 'online').replace('_', ' ')}</span>,
              `PKR ${Number(r.amount).toLocaleString()}`,
              <PerfStatus key="st" status={r.status} />,
            ])}
          />

          <PerfTable
            title="Cash deposits in this period"
            subtitle="Cash the salesman handed over (to the bank or as petty cash)"
            empty="No deposits in this period"
            head={['#', 'Date & Time', 'Deposit to', 'Amount', 'Status']}
            align={['', '', '', 'right', '']}
            rows={(data.closings || []).map((c, i) => [
              i + 1,
              visitStamp(c.created_at),
              c.deposit_to === 'bank' ? `Bank${c.bank_account ? ` — ${c.bank_account}` : ''}` : 'Petty cash',
              `PKR ${Number(c.amount).toLocaleString()}`,
              <PerfStatus key="st" status={c.status} />,
            ])}
          />

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 mb-6">
            <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5">
              <h3 className="font-semibold text-navy mb-4 text-sm">Orders by Week — {dateFrom} to {dateTo}</h3>
              <div className="flex items-end justify-around gap-3 h-40">
                {weeklyOrders.map((v, i) => (
                  <div key={i} className="flex flex-col items-center gap-2 flex-1 h-full justify-end">
                    <div className="w-full max-w-[36px] bg-navy rounded-t-md transition-all" style={{ height: `${Math.max((v / maxOrders) * 100, v > 0 ? 6 : 2)}%` }} />
                    <span className="text-xs text-gray-400">W{i + 1}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="bg-white rounded-2xl shadow-card border border-gray-100 p-5">
              <h3 className="font-semibold text-navy mb-4 text-sm">Collections by Week — {dateFrom} to {dateTo}</h3>
              <div className="flex items-end justify-around gap-3 h-40">
                {weeklyCollections.map((v, i) => (
                  <div key={i} className="flex flex-col items-center gap-2 flex-1 h-full justify-end">
                    <div className="w-full max-w-[36px] bg-orange rounded-t-md transition-all" style={{ height: `${Math.max((v / maxCollections) * 100, v > 0 ? 6 : 2)}%` }} />
                    <span className="text-xs text-gray-400">W{i + 1}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden">
            <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center bg-gray-50/50">
              <h3 className="font-semibold text-navy text-sm">Customer Visit Log</h3>
              <span className="text-xs text-gray-400">Detailed breakdown of field activity this period</span>
            </div>
            {visitsByCustomer.length === 0 ? (
              <EmptyState icon={Footprints} title="No visits logged this period" />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                      <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Customer</th>
                      <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Last Visit</th>
                      <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Total Visits</th>
                      <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Outstanding</th>
                      <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Notes</th>
                      {onViewLedger && <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Action</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {visitsByCustomer.map((v, i) => {
                      const balance = balances[v.customerId];
                      return (
                        <tr key={v.customerId} className={`border-b border-gray-50 last:border-0 hover:bg-gray-50/80 transition-colors ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                          <td className="px-6 py-3.5">
                            <div className="flex items-center gap-2.5">
                              <div className="w-8 h-8 rounded-full bg-navy-chip text-navy flex items-center justify-center text-[11px] font-bold flex-shrink-0">
                                {getInitials(v.name)}
                              </div>
                              <span className="font-medium text-navy">{v.name}</span>
                            </div>
                          </td>
                          <td className="px-6 py-3.5 text-gray-500">{new Date(v.lastVisit).toLocaleDateString('en-GB')}</td>
                          <td className="px-6 py-3.5 text-gray-600">{v.totalVisits}</td>
                          <td className="px-6 py-3.5 text-right font-medium">
                            {balance === undefined ? (
                              <span className="text-gray-300 text-xs">loading…</span>
                            ) : balance > 0 ? (
                              <span className="text-red-600">PKR {Number(balance).toLocaleString()}</span>
                            ) : (
                              <span className="text-gray-400">PKR 0</span>
                            )}
                          </td>
                          <td className="px-6 py-3.5 text-gray-500 truncate max-w-[220px]">{v.notes || '—'}</td>
                          {onViewLedger && (
                            <td className="px-6 py-3.5 text-right">
                              <button onClick={() => onViewLedger(v.customerId)} className="text-xs text-navy hover:underline font-medium">
                                View Ledger
                              </button>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Every individual visit — exact time (to the second) and where it was marked from */}
          <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden mt-6">
            <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center bg-gray-50/50">
              <div>
                <h3 className="font-semibold text-navy text-sm">Visit Timeline & Locations</h3>
                <span className="text-xs text-gray-400">Each visit with its exact date, time and location</span>
              </div>
              <button
                onClick={handleExportVisitLog}
                className="flex items-center gap-1.5 text-navy hover:bg-navy-chip/40 text-xs font-medium px-2.5 py-1.5 rounded-lg transition-colors"
              >
                <Download size={14} /> Export
              </button>
            </div>
            {(data.visits || []).length === 0 ? (
              <EmptyState icon={Footprints} title="No visits logged this period" />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                      <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Date & Time</th>
                      <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Customer</th>
                      <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Notes</th>
                      <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Location</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.visits.map((v, i) => (
                      <tr key={v.id} className={`border-b border-gray-50 last:border-0 hover:bg-gray-50/80 transition-colors ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                        <td className="px-6 py-3 text-gray-700 whitespace-nowrap font-medium">{visitStamp(v.visited_at)}</td>
                        <td className="px-6 py-3 text-navy font-medium">{v.users?.shop_name || v.users?.full_name || 'Unknown'}</td>
                        <td className="px-6 py-3 text-gray-500 max-w-[280px] truncate">{v.notes || '—'}</td>
                        <td className="px-6 py-3 whitespace-nowrap">
                          {hasCoords(v) ? (
                            <a href={visitMapLink(v.latitude, v.longitude)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-xs font-semibold text-navy hover:underline">
                              <MapPin size={13} /> View on map
                            </a>
                          ) : (
                            <span className="text-xs text-gray-400">No location</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
