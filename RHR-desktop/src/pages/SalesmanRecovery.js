import { PENDING_RING, PENDING_BADGE } from '../utils/pending';
import { navCityFor } from '../utils/navCity';
import { customerLabel } from '../utils/customerLabel';
import CustomerSelect from '../components/CustomerSelect';
import DateRangeFilter from '../components/DateRangeFilter';
import React, { useEffect, useRef, useState } from 'react';
import { Plus, Wallet, Smartphone, Clock3, ListChecks, Banknote, Trash2, FileText, ArrowLeftRight, Camera, X, CalendarClock, Info, ChevronDown, ChevronUp, Search } from 'lucide-react';
import api, { getCurrentUser } from '../services/api';
import PageHeader from '../components/PageHeader';
import Button from '../components/Button';
import EmptyState from '../components/EmptyState';
import Modal from '../components/Modal';
import { SkeletonTable } from '../components/Skeleton';
import { useToast } from '../components/Toast';
import CityFilter from '../components/CityFilter';
import { CITY_IDS, fetchAllCities } from '../utils/multiCityFetch';
import { withoutDirectTransfer } from '../utils/bankFilters';

const TABS = [
  { key: 'add', label: 'Add Recovery', icon: Plus },
  { key: 'closing', label: 'Cash Closing', icon: Wallet },
  { key: 'pending', label: 'Pending Approvals', icon: Clock3 },
  { key: 'cheques', label: 'Cheques', icon: FileText },
  { key: 'history', label: 'History', icon: ListChecks },
  { key: 'removed', label: 'Rejected / Deleted', icon: Trash2 },
];

const EMPTY_FORM = {
  salesman_id: '', customer_id: '', amount: '',
  payment_type: 'cash', payment_method: 'cash',
  reference_number: '', notes: '',
  cheque_bank: '', cheque_number: '', cheque_date: '',
  recovery_date: new Date().toISOString().split('T')[0],
  vendor_id: '', vendor_payment_method: 'cash', bank_account_id: '',
};

const EMPTY_CLOSING_FORM = { salesman_id: '', amount: '', deposit_to: 'bank', bank_account: '', bank_account_id: '', notes: '', closing_date: new Date().toISOString().split('T')[0] };

// Extract bank label from notes field: "Bank: Jazz Cash" → "Jazz Cash"
const bankLabel = (notes) => {
  if (!notes) return null;
  const m = String(notes).match(/Bank:\s*([^·]+)/i);
  return m ? m[1].trim() : null;
};

// When the payment was recorded, in Pakistan time (the app's own clock isn't used).
const recordedTime = (iso) => (iso
  ? new Date(iso).toLocaleTimeString('en-US', { timeZone: 'Asia/Karachi', hour: '2-digit', minute: '2-digit', hour12: true })
  : '');

// Date, plus the exact time the salesman recorded it.
function WhenCell({ date, createdAt }) {
  return (
    <>
      <span className="block">{date}</span>
      {createdAt && <span className="block text-xs text-gray-400">{recordedTime(createdAt)}</span>}
    </>
  );
}

// "View photo" — the proof photo the salesman took in Record Payment.
// How the customer paid the vendor (older salesman cash transfers were stored as 'vendor_transfer').
const vendorMethodLabel = (t) => (t.payment_method === 'bank_transfer' ? 'Bank Transfer'
  : t.payment_method === 'cheque' ? `Cheque${t.cheque_number ? ` #${t.cheque_number}` : ''}`
  : 'Cash');

function PhotoButton({ url, onOpen }) {
  const [broken, setBroken] = useState(false);
  if (!url) return <span className="text-gray-300">—</span>;
  if (broken) return <span className="text-xs text-gray-400" title="This photo was not copied from the old server">Photo not available</span>;
  return (
    <button
      type="button"
      onClick={() => onOpen(url)}
      className="inline-flex items-center gap-1.5 text-xs font-semibold text-navy hover:underline"
    >
      <img src={url} alt="" onError={() => setBroken(true)} className="w-8 h-8 rounded object-cover border border-gray-200" />
      View photo
    </button>
  );
}

export default function SalesmanRecovery({ initialTab, initialTabToken, initialRecoveryFilter, onGlobalCompanyChange }) {
  const toast = useToast();
  const user = getCurrentUser();
  const defaultCity = navCityFor(user) || (user?.role === 'super_admin' ? '1e5962c6-33a7-460b-913e-9e08db46973a' : user?.companyId); // a clicked notification can open another city
  const [selectedCity, setSelectedCity] = useState(defaultCity);
  const [tab, setTab] = useState(initialRecoveryFilter ? 'history' : (initialTab || 'add'));
  // opened from a notification: jump to the tab it is about
  useEffect(() => { if (initialTab) setTab(initialTab); }, [initialTab, initialTabToken]);
  // deep-linked from Daily Report: pre-filter by salesman + date
  useEffect(() => {
    if (!initialRecoveryFilter?.token) return;
    setTab('history');
    setHistorySalesman(initialRecoveryFilter.salesman_id || '');
    if (initialRecoveryFilter.from) setHistoryRange({ from: initialRecoveryFilter.from, to: initialRecoveryFilter.to || initialRecoveryFilter.from });
  }, [initialRecoveryFilter?.token]); // eslint-disable-line react-hooks/exhaustive-deps

  const [salesmenList, setSalesmenList] = useState([]);
  const [customersList, setCustomersList] = useState([]);
  const [transactions, setTransactions] = useState([]);
  const [historySalesman, setHistorySalesman] = useState(initialRecoveryFilter?.salesman_id || '');
  const [historySearch, setHistorySearch] = useState('');
  const todayStr = new Date().toISOString().split('T')[0];
  const [historyRange, setHistoryRange] = useState(
    initialRecoveryFilter?.from
      ? { from: initialRecoveryFilter.from, to: initialRecoveryFilter.to || initialRecoveryFilter.from }
      : { from: todayStr, to: todayStr }
  );
  const [transactionsLoading, setTransactionsLoading] = useState(true);
  const [pendingData, setPendingData] = useState({ online_payments: [], cash_closings: [] });
  const [cashInHand, setCashInHand] = useState({});
  const [amountChanges, setAmountChanges] = useState([]);   // vendor-transfer amount edits waiting for approval
  const [changeBusyId, setChangeBusyId] = useState(null);

  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [closingForm, setClosingForm] = useState(EMPTY_CLOSING_FORM);
  const [savingClosing, setSavingClosing] = useState(false);
  const [approvingId, setApprovingId] = useState(null);
  const [photoUrl, setPhotoUrl] = useState(null);

  // Cheques: wait as "pending" until the bank clears them; clearing asks where the money went.
  const [cheques, setCheques] = useState([]);
  const [chequeFilter, setChequeFilter] = useState('pending');
  const [banksList, setBanksList] = useState([]);
  const [clearTarget, setClearTarget] = useState(null);   // the cheque being cleared
  const [clearDest, setClearDest] = useState('');          // 'cash' | a bank account id
  const [chequeBusy, setChequeBusy] = useState(false);
  const [removed, setRemoved] = useState([]);   // rejected + deleted payments, kept for the record
  const [suppliersList, setSuppliersList] = useState([]);
  const [photoFile, setPhotoFile] = useState(null);
  const [photoPreview, setPhotoPreview] = useState('');
  const photoInputRef = useRef(null);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);

  // Date edit modal
  const [editDateTarget, setEditDateTarget] = useState(null);
  const [editDateValue, setEditDateValue] = useState('');
  const [editDateSaving, setEditDateSaving] = useState(false);
  const [expandedHistoryRow, setExpandedHistoryRow] = useState(null);

  useEffect(() => {
    loadSalesmen();
    loadCustomers();
    loadTransactions();
    loadPending();
    loadCheques();
    loadBanks();
    loadRemoved();
    loadSuppliers();
    if (onGlobalCompanyChange) {
      onGlobalCompanyChange(selectedCity === 'all' ? '' : (selectedCity || ''));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCity]);

  const companyFilter = selectedCity === 'all' ? null : selectedCity;

  const loadSalesmen = async () => {
    try {
      const data = companyFilter
        ? (await api.get('/salesmen', { params: { company_id: companyFilter } })).data.data || []
        : await fetchAllCities('/salesmen');
      setSalesmenList(data);
    } catch (err) {
      toast.error('Failed to load salesmen.');
    }
  };

  const loadCustomers = async () => {
    try {
      const data = companyFilter
        ? (await api.get('/customers', { params: { company_id: companyFilter } })).data.data || []
        : await fetchAllCities('/customers');
      setCustomersList(data);
    } catch (err) {
      toast.error('Failed to load customers.');
    }
  };

  const loadTransactions = async () => {
    setTransactionsLoading(true);
    setTransactions([]);
    try {
      const data = companyFilter
        ? (await api.get('/recovery/transactions', { params: { company_id: companyFilter } })).data.data || []
        : await fetchAllCities('/recovery/transactions');
      setTransactions(data);
    } catch (err) {
      toast.error('Failed to load transaction history.');
    } finally {
      setTransactionsLoading(false);
    }
  };

  const loadCheques = async () => {
    try {
      const data = companyFilter
        ? (await api.get('/recovery/cheques', { params: { company_id: companyFilter } })).data.data || []
        : await fetchAllCities('/recovery/cheques');
      setCheques(data);
    } catch (err) {
      setCheques([]);
    }
  };

  const loadRemoved = async () => {
    try {
      const data = companyFilter
        ? (await api.get('/recovery/removed', { params: { company_id: companyFilter } })).data.data || []
        : await fetchAllCities('/recovery/removed');
      setRemoved(data);
    } catch (err) {
      setRemoved([]);
    }
  };

  const loadBanks = async () => {
    try {
      const data = companyFilter
        ? (await api.get('/bank/accounts', { params: { company_id: companyFilter } })).data.data || []
        : await fetchAllCities('/bank/accounts');
      setBanksList(data);
    } catch (err) {
      setBanksList([]);
    }
  };

  const loadSuppliers = async () => {
    try {
      const data = companyFilter
        ? (await api.get('/suppliers', { params: { company_id: companyFilter } })).data.data || []
        : await fetchAllCities('/suppliers');
      setSuppliersList(data);
    } catch (err) {
      setSuppliersList([]);
    }
  };

  const pickPhoto = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      toast.error('Please choose a JPG, PNG or WebP photo.');
      e.target.value = '';
      return;
    }
    if (file.size > 10 * 1024 * 1024) { toast.error('Photo is too large — max 10 MB.'); e.target.value = ''; return; }
    setPhotoFile(file);
    setPhotoPreview(URL.createObjectURL(file));
  };

  const clearPhoto = () => {
    if (photoPreview) URL.revokeObjectURL(photoPreview);
    setPhotoFile(null);
    setPhotoPreview('');
    if (photoInputRef.current) photoInputRef.current.value = '';
  };

  const uploadPhoto = async (file) => {
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const res = await api.post('/storage/upload', {
      bucket: 'payment-proofs',
      fileName: file.name,
      fileBase64: base64,
      mimeType: file.type,
    });
    return res.data.data.url;
  };

  const handleClearCheque = async () => {
    if (!clearDest) { toast.error('Select where the cheque amount was deposited.'); return; }
    setChequeBusy(true);
    try {
      // the picked account decides bank vs cash on the server (the 'Cash in Hand' account = cash)
      const res = await api.patch(`/recovery/cheques/${clearTarget.id}/clear`, { destination: 'bank', bank_account_id: clearDest });
      toast.success(res.data.message || 'Cheque cleared.');
      setClearTarget(null);
      setClearDest('');
      loadCheques(); loadTransactions();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to clear the cheque.');
    } finally {
      setChequeBusy(false);
    }
  };

  const handleRejectCheque = async (c) => {
    const reason = askDeleteReason(`Reject cheque ${c.cheque_bank || ''} #${c.cheque_number || '—'} (PKR ${Number(c.amount).toLocaleString()})? It moves to the Rejected / Deleted tab and the salesman is told.${c.status === 'approved' ? ' It was already credited to the customer, so that credit is taken back.' : ''}`);
    if (!reason) return;
    setChequeBusy(true);
    try {
      const res = await api.patch(`/recovery/cheques/${c.id}/reject`, { reason });
      toast.success(res.data.message || 'Cheque rejected.');
      loadCheques(); loadTransactions(); loadRemoved();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to reject the cheque.');
    } finally {
      setChequeBusy(false);
    }
  };

  const handleReturnCheque = async (c) => {
    const reason = window.prompt(`Mark cheque #${c.cheque_number} (PKR ${Number(c.amount).toLocaleString()}) as RETURNED?\n\nOptional reason (e.g. insufficient funds):`, '');
    if (reason === null) return;
    setChequeBusy(true);
    try {
      await api.patch(`/recovery/cheques/${c.id}/return`, { reason: reason.trim() });
      toast.success('Cheque marked as returned — see Rejected / Deleted.');
      loadCheques(); loadTransactions(); loadRemoved();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to mark the cheque as returned.');
    } finally {
      setChequeBusy(false);
    }
  };

  const loadAmountChanges = async () => {
    try {
      if (companyFilter) {
        const res = await api.get('/recovery/amount-changes', { params: { company_id: companyFilter } });
        setAmountChanges(res.data.data || []);
      } else {
        const results = await Promise.all(CITY_IDS.map((id) => api.get('/recovery/amount-changes', { params: { company_id: id } })));
        setAmountChanges(results.flatMap((r) => r.data.data || []));
      }
    } catch (err) {
      setAmountChanges([]);
    }
  };

  const approveAmountChange = async (r) => {
    const fmt = (n) => `PKR ${Number(n).toLocaleString()}`;
    if (!window.confirm(`Approve changing the ${r.supplier_name || 'vendor'} transfer from ${fmt(r.old_amount)} to ${fmt(r.new_amount)}?\n\nThis updates the vendor ledger${r.recovery_id ? ', Salesman Recovery history, the customer ledger' : ''} and the expense.`)) return;
    setChangeBusyId(r.id);
    try {
      await api.patch(`/recovery/amount-changes/${r.id}/approve`);
      toast.success('Amount change approved and applied everywhere.');
      loadPending(); loadTransactions(); loadRemoved();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to approve the amount change.');
    } finally {
      setChangeBusyId(null);
    }
  };

  const rejectAmountChange = async (r) => {
    const reason = askDeleteReason('Reject this amount change? Nothing is changed anywhere.');
    if (!reason) return;
    setChangeBusyId(r.id);
    try {
      await api.patch(`/recovery/amount-changes/${r.id}/reject`, { reason });
      toast.success('Amount change rejected.');
      loadPending();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to reject the amount change.');
    } finally {
      setChangeBusyId(null);
    }
  };

  const loadPending = async () => {
    loadAmountChanges();
    try {
      if (companyFilter) {
        const res = await api.get('/recovery/pending-approvals', { params: { company_id: companyFilter } });
        setPendingData(res.data.data);
      } else {
        const results = await Promise.all(
          CITY_IDS.map((id) => api.get('/recovery/pending-approvals', { params: { company_id: id } }))
        );
        setPendingData({
          online_payments: results.flatMap((r) => r.data.data.online_payments || []),
          cash_closings: results.flatMap((r) => r.data.data.cash_closings || []),
        });
      }
    } catch (err) {
      toast.error('Failed to load pending approvals.');
    }
  };

  const loadCashInHand = async (salesmanId) => {
    if (!salesmanId) { setCashInHand({}); return; }
    try {
      const res = await api.get(`/recovery/cash-in-hand/${salesmanId}`);
      setCashInHand(res.data.data);
    } catch (err) {
      setCashInHand({});
    }
  };

  const handleAddRecovery = async (e) => {
    e.preventDefault();
    if (form.payment_type === 'vendor_transfer') {
      if (!form.customer_id || !form.amount || Number(form.amount) <= 0 || !form.vendor_id) {
        toast.error('Customer, vendor and a valid amount are required.');
        return;
      }
      if (form.vendor_payment_method === 'cheque' && (!form.cheque_number.trim() || !form.cheque_bank.trim())) {
        toast.error('Cheque needs the bank name and cheque number.');
        return;
      }
      setSaving(true);
      try {
        setUploadingPhoto(true);
        const uploadedUrl = photoFile ? await uploadPhoto(photoFile) : null;
        setUploadingPhoto(false);
        await api.post('/recovery/vendor-transfer', {
          customer_id: form.customer_id,
          supplier_id: form.vendor_id,
          salesman_id: form.salesman_id || null,
          amount: Number(form.amount),
          recovery_date: form.recovery_date,
          reference_number: form.reference_number || null,
          notes: form.notes || null,
          // cash → Cash in Hand; cheque / bank transfer → the branch's Direct Transfer account (chosen by the server)
          vendor_payment_method: form.vendor_payment_method || 'cash',
          ...(form.vendor_payment_method === 'cheque' ? {
            cheque_number: form.cheque_number || null,
            cheque_date:   form.cheque_date   || null,
            cheque_bank:   form.cheque_bank   || null,
          } : {}),
          photo_url: uploadedUrl || null,
        });
        toast.success(form.vendor_payment_method === 'cash'
          ? 'Vendor transfer recorded — Cash in Hand IN and OUT, customer balance updated.'
          : 'Vendor transfer recorded — Direct Transfer IN and OUT, customer balance updated.');
        setForm({ ...EMPTY_FORM, salesman_id: form.salesman_id });
        clearPhoto();
        loadTransactions();
      } catch (err) {
        setUploadingPhoto(false);
        toast.error(err.response?.data?.message || 'Failed to record vendor transfer.');
      } finally {
        setSaving(false);
      }
      return;
    }

    if (!form.salesman_id || !form.customer_id || !form.amount || Number(form.amount) <= 0) {
      toast.error('Salesman, customer and a valid amount are required.');
      return;
    }
    if (form.payment_type === 'cheque' && (!form.cheque_bank.trim() || !form.cheque_number.trim() || !form.cheque_date)) {
      toast.error('Cheque needs the bank name, cheque number and cheque date.');
      return;
    }
    if (form.payment_type === 'online' && !form.bank_account_id) {
      toast.error('Please select the account the money was received in.');
      return;
    }
    setSaving(true);
    try {
      setUploadingPhoto(true);
      const uploadedUrl = photoFile ? await uploadPhoto(photoFile) : null;
      setUploadingPhoto(false);

      const payload = { ...form, amount: Number(form.amount), photo_url: uploadedUrl || null };
      // For online bank_transfer, pass the selected bank account id
      if (form.payment_type === 'online') {
        const selectedBank = banksList.find((b) => b.id === form.bank_account_id);
        if (selectedBank) payload.bank_account_label = selectedBank.account_name || selectedBank.bank_name || '';
      }
      await api.post('/recovery/transactions', payload);
      toast.success(
        form.payment_type === 'cash'
          ? 'Cash payment recorded — auto-approved.'
          : form.payment_type === 'cheque'
            ? 'Cheque recorded — pending until it clears (see the Cheques tab).'
            : 'Online payment recorded — pending approval.'
      );
      if (form.payment_type === 'cheque') loadCheques();
      setForm({ ...EMPTY_FORM, salesman_id: form.salesman_id });
      clearPhoto();
      loadCashInHand(form.salesman_id);
      loadTransactions();
      loadPending();
    } catch (err) {
      setUploadingPhoto(false);
      toast.error(err.response?.data?.message || 'Failed to record recovery.');
    } finally {
      setSaving(false);
    }
  };

  const handleCashClosing = async (e) => {
    e.preventDefault();
    if (!closingForm.salesman_id || !closingForm.amount || Number(closingForm.amount) <= 0) {
      toast.error('Salesman and a valid amount are required.');
      return;
    }
    if (closingForm.deposit_to === 'bank' && !closingForm.bank_account_id) {
      toast.error('Please select a bank account.');
      return;
    }
    if (cashInHand.cash_in_hand !== undefined && Number(closingForm.amount) > Number(cashInHand.cash_in_hand) + 0.5) {
      toast.error(`Amount is more than the cash in hand (PKR ${Math.max(0, Math.round(Number(cashInHand.cash_in_hand))).toLocaleString()}).`);
      return;
    }
    setSavingClosing(true);
    try {
      const payload = { ...closingForm };
      if (payload.bank_account_id) {
        const sel = banksList.find(b => b.id === payload.bank_account_id);
        if (sel) payload.bank_account = sel.bank_name + (sel.account_number ? ' — ' + sel.account_number : '');
      }
      await api.post('/recovery/cash-closing', payload);
      toast.success('Cash closing submitted — pending admin approval.');
      setClosingForm(EMPTY_CLOSING_FORM);
      setCashInHand({});
      loadPending();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to submit cash closing.');
    } finally {
      setSavingClosing(false);
    }
  };

  const handleApprove = async (id, type) => {
    setApprovingId(id);
    try {
      const endpoint = type === 'payment'
        ? `/recovery/transactions/${id}/approve`
        : `/recovery/cash-closing/${id}/approve`;
      await api.patch(endpoint, {});
      toast.success('Approved.');
      loadPending();
      loadTransactions();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to approve.');
    } finally {
      setApprovingId(null);
    }
  };

  // Reject keeps the entry (shown as rejected in History) and tells the
  // salesman; Delete removes it for good. Both are only for entries that were
  // never approved — approving is what moves money in the books.
  const handleReject = async (id, type) => {
    const reason = askDeleteReason('Reject this entry? It moves to the Rejected / Deleted tab and the salesman is told.');
    if (!reason) return; // cancelled
    setApprovingId(id);
    try {
      const endpoint = type === 'payment' ? `/recovery/transactions/${id}/reject` : `/recovery/cash-closing/${id}/reject`;
      await api.patch(endpoint, { reason });
      toast.success('Rejected — moved to Rejected / Deleted.');
      loadPending();
      loadTransactions();
      loadRemoved();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to reject.');
    } finally {
      setApprovingId(null);
    }
  };

  // Deleting always needs a written reason: the box keeps coming back until one is typed
  // (Cancel stops the delete). Returns the reason, or null if cancelled.
  const askDeleteReason = (intro) => {
    for (;;) {
      const r = window.prompt(intro + '\n\nWajah likhein (zaroori) — jaise "payment dobara enter ho gayi":', '');
      if (r === null) return null;
      if (r.trim().length >= 3) return r.trim();
      window.alert('Wajah likhna zaroori hai (kam az kam 3 akshar).');
    }
  };

  const handleDeleteEntry = async (id, type) => {
    const reason = askDeleteReason('Delete this entry? It is kept in the Rejected / Deleted tab (with your reason) but no longer counts anywhere.');
    if (!reason) return;
    setApprovingId(id);
    try {
      const endpoint = type === 'payment' ? `/recovery/transactions/${id}` : `/recovery/cash-closing/${id}`;
      await api.delete(endpoint, { data: { reason } });
      toast.success('Deleted — moved to Rejected / Deleted.');
      loadPending();
      loadTransactions();
      loadRemoved();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to delete.');
    } finally {
      setApprovingId(null);
    }
  };

  // Delete from History. For an approved payment the server also puts the amount back on the
  // customer's balance (their ledger gets a reversing entry), so this is the fix for a payment
  // that was recorded twice by mistake.
  const handleDeleteHistory = async (t) => {
    const who = t.users?.shop_name || t.users?.full_name || 'the customer';
    const msg = t.status === 'approved'
      ? 'Delete this PKR ' + Number(t.amount).toLocaleString() + ' payment from ' + who + '?\n\nIt was already counted: the amount is added back to what ' + who + ' owes (a reversing entry appears in their ledger) and is taken off the salesman\'s collections / cash in hand. Use this for a payment recorded twice by mistake. The entry itself stays visible in Rejected / Deleted.'
      : 'Delete this ' + t.status + ' entry? It is kept in the Rejected / Deleted tab (with your reason) but no longer counts anywhere.';
    const reason = askDeleteReason(msg);
    if (!reason) return;
    setApprovingId(t.id);
    try {
      await api.delete('/recovery/transactions/' + t.id, { data: { reason } });
      toast.success(t.status === 'approved' ? 'Payment deleted and the customer balance restored — see Rejected / Deleted.' : 'Deleted — see Rejected / Deleted.');
      loadTransactions();
      loadPending();
      loadRemoved();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to delete.');
    } finally {
      setApprovingId(null);
    }
  };

  const handleEditDateSave = async () => {
    if (!editDateTarget || !editDateValue) return;
    setEditDateSaving(true);
    try {
      await api.patch(`/recovery/${editDateTarget.id}/date`, { new_date: editDateValue });
      toast.success('Date updated successfully.');
      setEditDateTarget(null);
      loadTransactions();
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to update date.');
    } finally {
      setEditDateSaving(false);
    }
  };

  const pendingCount = pendingData.online_payments.length + pendingData.cash_closings.length + amountChanges.length;
  const pendingChequeCount = cheques.filter((c) => c.cheque_status === 'pending').length;
  // number shown on a tab (and the highlight ring) while something there is waiting on an admin
  const tabWaiting = (key) => (key === 'pending' ? pendingCount : key === 'cheques' ? pendingChequeCount : 0);

  // History for everyone, or for one salesman. The picker lists every salesman
  // — the salesmen list plus anyone who appears in the history itself.
  const directTransferAccounts = banksList.filter(b =>
    (b.account_name || b.bank_name || '').toLowerCase().includes('direct transfer')
  );
  const historySalesmen = (salesmenList || [])
    .map((x) => ({ id: x.id, name: x.full_name }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const inHistoryRange = (t) => (!historyRange.from || String(t.recovery_date) >= historyRange.from) && (!historyRange.to || String(t.recovery_date) <= historyRange.to);
  const historySearchLower = historySearch.trim().toLowerCase();
  const visibleTransactions = transactions.filter((t) => {
    if (t.status === 'rejected' || t.status === 'deleted') return false;
    if (historySalesman && t.salesman_id !== historySalesman) return false;
    if (!inHistoryRange(t)) return false;
    if (historySearchLower) {
      const u = t.users || {};
      const customerName = `${u.shop_name || ''} ${u.full_name || ''}`.toLowerCase();
      const salesmanName = (t.salesmen?.full_name || '').toLowerCase();
      if (!customerName.includes(historySearchLower) && !salesmanName.includes(historySearchLower)) return false;
    }
    return true;
  });
  // Rejected / Deleted tab: same salesman + date filters as History
  const removedRowsAll = removed.filter((t) => (!historySalesman || t.salesman_id === historySalesman));
  const removedInRange = (t) => { const d = String(t.removed_at || t.approved_at || t.created_at || '').slice(0, 10); return (!historyRange.from || d >= historyRange.from) && (!historyRange.to || d <= historyRange.to); };
  const removedRows = removedRowsAll.filter(removedInRange);
  const historySum = (rows) => rows.reduce((sum, t) => sum + Number(t.amount || 0), 0);
  const historyApproved = visibleTransactions.filter((t) => t.status === 'approved');
  const historyStats = {
    count: visibleTransactions.length,
    total: historySum(historyApproved),
    cash: historySum(historyApproved.filter((t) => t.payment_type === 'cash')),
    online: historySum(historyApproved.filter((t) => t.payment_type !== 'cash' && t.payment_type !== 'vendor_transfer')),
    vendor: historySum(historyApproved.filter((t) => t.payment_type === 'vendor_transfer')),
    pending: historySum(visibleTransactions.filter((t) => t.status === 'pending')),
  };

  return (
    <div className="p-6">
      <PageHeader
        title="Salesman Recovery"
        subtitle="Manage cash and online payment collections"
        action={<CityFilter selectedCity={selectedCity} onChange={setSelectedCity} />}
      />

      <div className="flex gap-2 mb-6 flex-wrap">
        {TABS.map((t) => {
          const Icon = t.icon;
          return (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                tab === t.key ? 'bg-navy text-white' : 'bg-white text-gray-600 border border-gray-200 hover:bg-gray-50'
              } ${tabWaiting(t.key) > 0 && tab !== t.key ? PENDING_RING : ''}`}
            >
              <Icon size={15} />
              {t.label}
              {tabWaiting(t.key) > 0 && (
                <span className={PENDING_BADGE}>{tabWaiting(t.key)}</span>
              )}
            </button>
          );
        })}
      </div>

      {tab === 'add' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <form onSubmit={handleAddRecovery} className="lg:col-span-7 bg-white rounded-2xl shadow-card border border-gray-100 p-5 space-y-4">
            <h3 className="font-semibold text-navy text-sm">Record Payment Collection</h3>

            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1.5">Payment Type *</label>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                {[
                  { v: 'cash',            label: 'Cash',           desc: 'Auto-approved',       icon: Banknote },
                  { v: 'online',          label: 'Online',         desc: 'Needs approval',      icon: Smartphone },
                  { v: 'cheque',          label: 'Cheque',         desc: 'Pending till cleared', icon: FileText },
                  { v: 'vendor_transfer', label: 'Vendor Transfer', desc: 'Direct to vendor',    icon: ArrowLeftRight },
                ].map((pt) => {
                  const Icon = pt.icon;
                  const active = form.payment_type === pt.v;
                  return (
                    <button
                      type="button"
                      key={pt.v}
                      onClick={() => { clearPhoto(); setForm({ ...form, payment_type: pt.v, payment_method: pt.v === 'cash' ? 'cash' : pt.v === 'cheque' ? 'cheque' : pt.v === 'vendor_transfer' ? 'vendor_transfer' : 'easypaisa', bank_account_id: '', vendor_payment_method: 'cash' }); }}
                      className={`flex flex-col items-center gap-1 rounded-xl border-2 px-3 py-3 text-center transition-colors ${
                        active ? 'border-navy bg-navy-chip/30' : 'border-gray-200 hover:border-navy/40'
                      }`}
                    >
                      <Icon size={18} className="text-navy" />
                      <span className="font-semibold text-navy text-sm">{pt.label}</span>
                      <span className="text-xs text-gray-400">{pt.desc}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {form.payment_type === 'online' && (
              <>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1.5">Payment Method</label>
                  <select
                    value={form.payment_method}
                    onChange={(e) => {
                      // Easypaisa / JazzCash pre-select the account with that name (still changeable)
                      const m = e.target.value;
                      const match = m === 'bank_transfer' ? null : withoutDirectTransfer(banksList).find((b) => new RegExp(m, 'i').test(`${b.account_name || ''} ${b.bank_name || ''}`));
                      setForm({ ...form, payment_method: m, bank_account_id: match ? match.id : '' });
                    }}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
                  >
                    <option value="easypaisa">Easypaisa</option>
                    <option value="jazzcash">JazzCash</option>
                    <option value="bank_transfer">Bank Transfer</option>
                  </select>
                </div>
                {/* every online payment lands in one of our accounts — always ask which */}
                {(
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1.5">Received in account (RHR) *</label>
                    <select
                      value={form.bank_account_id}
                      onChange={(e) => setForm({ ...form, bank_account_id: e.target.value })}
                      className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
                    >
                      <option value="">— Select Bank Account —</option>
                      {withoutDirectTransfer(banksList).map((b) => (
                        <option key={b.id} value={b.id}>{b.account_name || b.bank_name}</option>
                      ))}
                    </select>
                  </div>
                )}
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1.5">Reference / Transaction Number</label>
                  <input
                    type="text"
                    value={form.reference_number}
                    onChange={(e) => setForm({ ...form, reference_number: e.target.value })}
                    placeholder="e.g. TXN-123456"
                    className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1.5">Payment Photo (optional)</label>
                  <input ref={photoInputRef} type="file" accept="image/jpeg,image/png,image/webp" onChange={pickPhoto} className="hidden" />
                  {photoPreview ? (
                    <div className="relative inline-block">
                      <img src={photoPreview} alt="Preview" className="h-24 rounded-lg border border-gray-200 object-cover" />
                      <button type="button" onClick={clearPhoto} className="absolute -top-2 -right-2 bg-white border border-gray-300 rounded-full p-1 text-gray-500 hover:text-red-600 shadow"><X size={13} /></button>
                    </div>
                  ) : (
                    <button type="button" onClick={() => photoInputRef.current?.click()} className="w-full flex items-center justify-center gap-2 border border-dashed border-gray-300 rounded-lg py-2.5 text-sm text-gray-500 hover:border-navy hover:text-navy transition-colors">
                      <Camera size={15} /> Add Photo
                    </button>
                  )}
                </div>
              </>
            )}

            {form.payment_type === 'cheque' && (
              <div className="bg-gray-50 border border-gray-200 rounded-xl p-3.5 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1.5">Bank Name *</label>
                    <input
                      type="text"
                      value={form.cheque_bank}
                      onChange={(e) => setForm({ ...form, cheque_bank: e.target.value })}
                      placeholder="e.g. HBL"
                      className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1.5">Cheque Number *</label>
                    <input
                      type="text"
                      value={form.cheque_number}
                      onChange={(e) => setForm({ ...form, cheque_number: e.target.value })}
                      className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1.5">Cheque Date *</label>
                    <input
                      type="date"
                      value={form.cheque_date}
                      onChange={(e) => setForm({ ...form, cheque_date: e.target.value })}
                      className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1.5">Cheque Photo (optional)</label>
                  <input ref={photoInputRef} type="file" accept="image/jpeg,image/png,image/webp" onChange={pickPhoto} className="hidden" />
                  {photoPreview ? (
                    <div className="relative inline-block">
                      <img src={photoPreview} alt="Preview" className="h-24 rounded-lg border border-gray-200 object-cover" />
                      <button type="button" onClick={clearPhoto} className="absolute -top-2 -right-2 bg-white border border-gray-300 rounded-full p-1 text-gray-500 hover:text-red-600 shadow"><X size={13} /></button>
                    </div>
                  ) : (
                    <button type="button" onClick={() => photoInputRef.current?.click()} className="w-full flex items-center justify-center gap-2 border border-dashed border-gray-300 rounded-lg py-2.5 text-sm text-gray-500 hover:border-navy hover:text-navy transition-colors">
                      <Camera size={15} /> Add Photo
                    </button>
                  )}
                </div>
              </div>
            )}

            {form.payment_type === 'vendor_transfer' && (
              <div className="bg-indigo-50 border border-indigo-200 rounded-xl p-3.5 space-y-3">
                <p className="text-xs text-indigo-700 font-medium">
                  Customer's outstanding balance reduces immediately. Vendor payable is also cleared.
                </p>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1.5">Vendor / Supplier *</label>
                  <select
                    value={form.vendor_id}
                    onChange={(e) => setForm({ ...form, vendor_id: e.target.value })}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
                  >
                    <option value="">— Select Vendor —</option>
                    {suppliersList.map((s) => (
                      <option key={s.id} value={s.id}>{s.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1.5">How did the customer pay the vendor? *</label>
                  <div className="grid grid-cols-3 gap-2">
                    {[
                      { v: 'cash', label: 'Cash' },
                      { v: 'cheque', label: 'Cheque' },
                      { v: 'bank_transfer', label: 'Bank Transfer' },
                    ].map((m) => (
                      <button
                        key={m.v}
                        type="button"
                        onClick={() => setForm({ ...form, vendor_payment_method: m.v })}
                        className={`py-2 rounded-lg border text-sm font-semibold transition-colors ${
                          form.vendor_payment_method === m.v
                            ? 'bg-indigo-600 border-indigo-600 text-white'
                            : 'bg-white border-gray-300 text-gray-700 hover:border-indigo-400'
                        }`}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                  <p className="text-xs text-indigo-700 mt-1.5">
                    {form.vendor_payment_method === 'cash'
                      ? 'Goes IN to Cash in Hand and straight OUT to the vendor.'
                      : `Goes IN to Direct Transfer and straight OUT to the vendor${directTransferAccounts.length ? '' : ' (no Direct Transfer account found for this branch)'}.`}
                  </p>
                </div>
                {form.vendor_payment_method === 'cheque' && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <div>
                      <label className="block text-xs font-medium text-gray-700 mb-1.5">Cheque Bank *</label>
                      <input
                        type="text"
                        value={form.cheque_bank}
                        onChange={(e) => setForm({ ...form, cheque_bank: e.target.value })}
                        placeholder="e.g. HBL"
                        className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-700 mb-1.5">Cheque Number *</label>
                      <input
                        type="text"
                        value={form.cheque_number}
                        onChange={(e) => setForm({ ...form, cheque_number: e.target.value })}
                        placeholder="e.g. 12345678"
                        className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-700 mb-1.5">Cheque Date</label>
                      <input
                        type="date"
                        value={form.cheque_date}
                        onChange={(e) => setForm({ ...form, cheque_date: e.target.value })}
                        className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy"
                      />
                    </div>
                  </div>
                )}
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1.5">Reference / Transaction Number</label>
                  <input
                    type="text"
                    value={form.reference_number}
                    onChange={(e) => setForm({ ...form, reference_number: e.target.value })}
                    placeholder="e.g. TXN-123456"
                    className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1.5">Payment Photo (optional)</label>
                  <input ref={photoInputRef} type="file" accept="image/jpeg,image/png,image/webp" onChange={pickPhoto} className="hidden" />
                  {photoPreview ? (
                    <div className="relative inline-block">
                      <img src={photoPreview} alt="Preview" className="h-24 rounded-lg border border-gray-200 object-cover" />
                      <button type="button" onClick={clearPhoto} className="absolute -top-2 -right-2 bg-white border border-gray-300 rounded-full p-1 text-gray-500 hover:text-red-600 shadow"><X size={13} /></button>
                    </div>
                  ) : (
                    <button type="button" onClick={() => photoInputRef.current?.click()} className="w-full flex items-center justify-center gap-2 border border-dashed border-gray-300 rounded-lg py-2.5 text-sm text-gray-500 hover:border-indigo-400 hover:text-indigo-600 transition-colors">
                      <Camera size={15} /> Add Photo
                    </button>
                  )}
                </div>
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1.5">
                Salesman{form.payment_type === 'vendor_transfer' ? ' (optional)' : ' *'}
              </label>
              <select
                value={form.salesman_id}
                onChange={(e) => { setForm({ ...form, salesman_id: e.target.value, customer_id: '' }); loadCashInHand(e.target.value); }}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
              >
                <option value="">— Select Salesman —</option>
                {salesmenList.map((s) => (
                  <option key={s.id} value={s.id}>{s.full_name}</option>
                ))}
              </select>
            </div>

            {form.salesman_id && cashInHand.cash_in_hand !== undefined && (
              <div className="bg-orange/10 border border-orange/30 rounded-lg px-3.5 py-2.5 flex items-center justify-between">
                <span className="text-xs text-gray-600">Current Cash-in-Hand:</span>
                <span className="font-bold text-orange text-sm">PKR {Number(cashInHand.cash_in_hand || 0).toLocaleString()}</span>
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1.5">Customer *</label>
              <CustomerSelect
                value={form.customer_id}
                onChange={(e) => setForm({ ...form, customer_id: e.target.value })}
                customers={form.salesman_id ? customersList.filter(c => c.salesman_id === form.salesman_id) : customersList}
                placeholder="Search or select customer..."
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1.5">{form.payment_type === 'cheque' ? 'Cheque Amount (PKR) *' : 'Amount (PKR) *'}</label>
                <input
                  type="number"
                  min="1"
                  step="0.01"
                  value={form.amount}
                  onChange={(e) => setForm({ ...form, amount: e.target.value })}
                  placeholder="0"
                  className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1.5">Date</label>
                <input
                  type="date"
                  value={form.recovery_date}
                  onChange={(e) => setForm({ ...form, recovery_date: e.target.value })}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1.5">Notes (optional)</label>
              <input
                type="text"
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
              />
            </div>

            <Button type="submit" variant="accent" disabled={saving} className="w-full">
              {saving ? (uploadingPhoto ? 'Uploading photo...' : 'Saving...') : form.payment_type === 'cash' ? 'Record Cash Payment' : form.payment_type === 'cheque' ? 'Record Cheque' : form.payment_type === 'vendor_transfer' ? 'Record Vendor Transfer' : 'Submit Online Payment'}
            </Button>
          </form>

          <div className="lg:col-span-5 flex flex-col gap-4">
            <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-5">
              <h4 className="font-semibold text-emerald-800 text-sm mb-1.5">Cash Payment</h4>
              <p className="text-sm text-emerald-900/80">
                Customer hands cash directly to the salesman. The entry is approved immediately and the
                customer's balance updates right away. The cash adds to that salesman's Cash-in-Hand.
              </p>
            </div>
            <div className="bg-amber-50 border border-amber-200 rounded-2xl p-5">
              <h4 className="font-semibold text-amber-800 text-sm mb-1.5">Cheque</h4>
              <p className="text-sm text-amber-900/80">
                The cheque is saved with its bank, number and date and stays <b>Pending</b> in the Cheques tab.
                When the bank passes it, mark it <b>Cleared</b> and choose where the money was deposited
                (a bank account or Cash) — only then does the customer's balance go down. If it bounces,
                mark it <b>Returned</b>.
              </p>
            </div>
            <div className="bg-navy-chip/40 border border-navy-chip rounded-2xl p-5">
              <h4 className="font-semibold text-navy text-sm mb-1.5">Online Payment</h4>
              <p className="text-sm text-navy/80">
                Customer pays directly via Easypaisa/JazzCash/bank transfer. It sits pending until an admin
                verifies and approves it from the Pending Approvals tab — only then does the customer's
                balance update.
              </p>
            </div>
            <div className="bg-indigo-50 border border-indigo-200 rounded-2xl p-5">
              <h4 className="font-semibold text-indigo-800 text-sm mb-1.5">Vendor Transfer</h4>
              <p className="text-sm text-indigo-900/80">
                Customer's outstanding balance is settled by offsetting it against money we owe a vendor.
                Auto-approved — balance updates immediately. Does <b>not</b> touch company cash or bank.
                Visible in Recovery History and the Payments page under <b>Direct Transfers</b>.
              </p>
            </div>
          </div>
        </div>
      )}

      {tab === 'closing' && (
        <form onSubmit={handleCashClosing} className="max-w-lg bg-white rounded-2xl shadow-card border border-gray-100 p-5 space-y-4">
          <div>
            <h3 className="font-semibold text-navy text-sm">End of Day Cash Closing</h3>
            <p className="text-xs text-gray-400 mt-1">
              Salesman deposits everything they collected in cash. Once an admin approves it, that salesman's
              cash balance clears.
            </p>
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1.5">Salesman *</label>
            <select
              value={closingForm.salesman_id}
              onChange={(e) => {
                const salesmanId = e.target.value;
                setClosingForm({ ...closingForm, salesman_id: salesmanId });
                if (salesmanId) {
                  api.get(`/recovery/cash-in-hand/${salesmanId}`).then((res) => {
                    setCashInHand(res.data.data);
                    setClosingForm((prev) => ({ ...prev, salesman_id: salesmanId, amount: res.data.data.cash_in_hand || '' }));
                  }).catch(() => setCashInHand({}));
                } else {
                  setCashInHand({});
                }
              }}
              className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
            >
              <option value="">— Select Salesman —</option>
              {salesmenList.map((s) => (
                <option key={s.id} value={s.id}>{s.full_name}</option>
              ))}
            </select>
          </div>

          {closingForm.salesman_id && cashInHand.cash_in_hand !== undefined && (
            <div className="bg-orange/10 border border-orange/30 rounded-lg px-3.5 py-2.5 space-y-1">
              <div className="flex justify-between text-xs text-gray-600">
                <span>Total Collected:</span>
                <span className="font-semibold text-navy">PKR {Number(cashInHand.total_collected || 0).toLocaleString()}</span>
              </div>
              <div className="flex justify-between text-xs text-gray-600">
                <span>Previously Deposited:</span>
                <span className="font-semibold text-navy">PKR {Number(cashInHand.total_deposited || 0).toLocaleString()}</span>
              </div>
              <div className="flex justify-between text-sm pt-1 border-t border-orange/20">
                <span className="font-semibold text-orange">Cash in Hand:</span>
                <span className="font-bold text-orange">PKR {Number(cashInHand.cash_in_hand || 0).toLocaleString()}</span>
              </div>
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1.5">Closing Date *</label>
            <input
              type="date"
              value={closingForm.closing_date}
              onChange={(e) => setClosingForm({ ...closingForm, closing_date: e.target.value })}
              className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1.5">Amount to Deposit (PKR) *</label>
            <input
              type="number"
              min="1"
              step="0.01"
              value={closingForm.amount}
              onChange={(e) => setClosingForm({ ...closingForm, amount: e.target.value })}
              className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1.5">Deposit To</label>
            <select
              value={closingForm.deposit_to}
              onChange={(e) => setClosingForm({ ...closingForm, deposit_to: e.target.value, bank_account_id: '' })}
              className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
            >
              <option value="bank">Bank Account</option>
              <option value="petty_cash">Petty Cash / Office</option>
            </select>
          </div>

          {closingForm.deposit_to === 'bank' && (
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1.5">Bank Account *</label>
              <select
                value={closingForm.bank_account_id}
                onChange={(e) => setClosingForm({ ...closingForm, bank_account_id: e.target.value })}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
              >
                <option value="">— Select Bank Account —</option>
                {withoutDirectTransfer(banksList).map(b => (
                  <option key={b.id} value={b.id}>
                    {b.bank_name}{b.account_number ? ` — ${b.account_number}` : ''}{b.account_name ? ` (${b.account_name})` : ''}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-gray-700 mb-1.5">Notes (optional)</label>
            <input
              type="text"
              value={closingForm.notes}
              onChange={(e) => setClosingForm({ ...closingForm, notes: e.target.value })}
              className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy transition-shadow"
            />
          </div>

          <Button type="submit" variant="accent" disabled={savingClosing} className="w-full">
            {savingClosing ? 'Submitting...' : 'Submit Cash Closing'}
          </Button>
        </form>
      )}

      {tab === 'pending' && (
        <div className="space-y-8">
          {amountChanges.length > 0 && (
            <div>
              <h3 className="font-semibold text-navy text-sm mb-3">Vendor Amount Change Requests ({amountChanges.length})</h3>
              <div className="bg-white rounded-2xl shadow-card border border-amber-200 overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Requested</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Requested By</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Vendor</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Customer</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Transfer Date</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Amount Change</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Will Update</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {amountChanges.map((r, i) => (
                        <tr key={r.id} className={`border-b border-gray-50 last:border-0 ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                          <td className="px-6 py-3.5 text-gray-500 whitespace-nowrap"><WhenCell date={String(r.created_at || '').slice(0, 10)} createdAt={r.created_at} /></td>
                          <td className="px-6 py-3.5 font-medium text-navy">{r.requested_by_name || '—'}</td>
                          <td className="px-6 py-3.5 text-gray-700">{r.supplier_name || '—'}</td>
                          <td className="px-6 py-3.5 text-gray-600">{r.customer_name || <span className="text-gray-300">—</span>}</td>
                          <td className="px-6 py-3.5 text-gray-500 whitespace-nowrap">{r.entry_date || '—'}</td>
                          <td className="px-6 py-3.5 text-right whitespace-nowrap">
                            <span className="text-gray-400 line-through">PKR {Number(r.old_amount).toLocaleString()}</span>
                            <span className="mx-1.5 text-gray-400">→</span>
                            <span className="font-bold text-navy">PKR {Number(r.new_amount).toLocaleString()}</span>
                          </td>
                          <td className="px-6 py-3.5 text-[11px] text-gray-500 max-w-[200px]">
                            {r.recovery_id
                              ? 'Vendor ledger · Recovery history · Customer ledger · Expense'
                              : 'Vendor ledger · Expense (no linked salesman transfer found)'}
                          </td>
                          <td className="px-6 py-3.5">
                            <div className="flex gap-2">
                              <button
                                onClick={() => approveAmountChange(r)}
                                disabled={changeBusyId === r.id}
                                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold disabled:opacity-50"
                              >Approve</button>
                              <button
                                onClick={() => rejectAmountChange(r)}
                                disabled={changeBusyId === r.id}
                                className="px-3 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 text-xs font-semibold disabled:opacity-50"
                              >Reject</button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
          <div>
            <h3 className="font-semibold text-navy text-sm mb-3">Pending Online, Bank Transfer, Cheque &amp; Vendor Transfer Payments ({pendingData.online_payments.length})</h3>
            {pendingData.online_payments.length === 0 ? (
              <div className="bg-white rounded-2xl shadow-card border border-gray-100">
                <EmptyState icon={Smartphone} title="No pending online, bank transfer or vendor transfer payments" />
              </div>
            ) : (
              <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Date &amp; Time</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Salesman</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Customer</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Method</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Ref # / Note</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Photo</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Amount</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pendingData.online_payments.map((p, i) => (
                        <tr key={p.id} className={`border-b border-gray-50 last:border-0 ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                          <td className="px-6 py-3.5 text-gray-500 whitespace-nowrap"><WhenCell date={p.recovery_date} createdAt={p.created_at} /></td>
                          <td className="px-6 py-3.5 font-medium text-navy">{p.salesmen?.full_name || '—'}</td>
                          <td className="px-6 py-3.5 text-gray-600">
                        {(p.users || {}).shop_name || (p.users || {}).full_name || '—'}
                        {(p.users || {}).shop_name && (p.users || {}).full_name && (p.users || {}).shop_name.trim().toLowerCase() !== (p.users || {}).full_name.trim().toLowerCase() && (
                          <span className="block text-[11px] text-gray-400">{(p.users || {}).full_name}</span>
                        )}
                      </td>
                          <td className="px-6 py-3.5">
                            <span className="inline-block px-2.5 py-1 rounded-full text-[11px] font-bold bg-navy-chip text-navy capitalize">
                              {p.payment_type === 'vendor_transfer'
                                ? `Vendor Transfer (${p.payment_method === 'bank_transfer' ? 'Bank' : p.payment_method === 'cheque' ? 'Cheque' : 'Cash'})`
                                : p.payment_method === 'bank_transfer' && bankLabel(p.notes)
                                  ? `bank_transfer (${bankLabel(p.notes)})`
                                  : p.payment_method}
                            </span>
                          </td>
                          <td className="px-6 py-3.5 text-gray-400 text-xs">{p.payment_method === 'bank_transfer' ? (p.notes || '—') : (p.reference_number || '—')}</td>
                          <td className="px-6 py-3.5"><PhotoButton url={p.photo_url} onOpen={setPhotoUrl} /></td>
                          <td className="px-6 py-3.5 text-right font-semibold text-emerald-600">PKR {Number(p.amount).toLocaleString()}</td>
                          <td className="px-6 py-3.5">
                            <div className="flex items-center gap-2">
                              <button
                                onClick={() => handleApprove(p.id, 'payment')}
                                disabled={approvingId === p.id}
                                className="bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-medium px-3 py-1.5 rounded-lg transition-colors"
                              >
                                {approvingId === p.id ? 'Working...' : 'Approve'}
                              </button>
                              <button
                                onClick={() => handleReject(p.id, 'payment')}
                                disabled={approvingId === p.id}
                                className="bg-white border border-red-300 text-red-600 hover:bg-red-50 disabled:opacity-60 text-xs font-medium px-3 py-1.5 rounded-lg transition-colors"
                              >
                                Reject
                              </button>
                              <button
                                onClick={() => handleDeleteEntry(p.id, 'payment')}
                                disabled={approvingId === p.id}
                                title="Delete this entry"
                                className="text-gray-400 hover:text-red-600 disabled:opacity-60 p-1.5 rounded-lg transition-colors"
                              >
                                <Trash2 size={15} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>

          <div>
            <h3 className="font-semibold text-navy text-sm mb-3">Pending Cash Closings ({pendingData.cash_closings.length})</h3>
            {pendingData.cash_closings.length === 0 ? (
              <div className="bg-white rounded-2xl shadow-card border border-gray-100">
                <EmptyState icon={Wallet} title="No pending cash closings" />
              </div>
            ) : (
              <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Date</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Salesman</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Amount</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Deposit To</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Bank</th>
                        <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pendingData.cash_closings.map((c, i) => (
                        <tr key={c.id} className={`border-b border-gray-50 last:border-0 ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                          <td className="px-6 py-3.5 text-gray-500 whitespace-nowrap">{c.closing_date}</td>
                          <td className="px-6 py-3.5 font-medium text-navy">{c.salesmen?.full_name || '—'}</td>
                          <td className="px-6 py-3.5 text-right font-semibold text-orange">PKR {Number(c.amount).toLocaleString()}</td>
                          <td className="px-6 py-3.5 text-gray-600 capitalize">{c.deposit_to === 'bank' ? 'Bank' : 'Petty Cash'}</td>
                          <td className="px-6 py-3.5 text-gray-400 text-xs">{c.bank_account || '—'}</td>
                          <td className="px-6 py-3.5">
                            <div className="flex items-center gap-2">
                              <button
                                onClick={() => handleApprove(c.id, 'closing')}
                                disabled={approvingId === c.id}
                                className="bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-medium px-3 py-1.5 rounded-lg transition-colors"
                              >
                                {approvingId === c.id ? 'Working...' : 'Approve'}
                              </button>
                              <button
                                onClick={() => handleReject(c.id, 'closing')}
                                disabled={approvingId === c.id}
                                className="bg-white border border-red-300 text-red-600 hover:bg-red-50 disabled:opacity-60 text-xs font-medium px-3 py-1.5 rounded-lg transition-colors"
                              >
                                Reject
                              </button>
                              <button
                                onClick={() => handleDeleteEntry(c.id, 'closing')}
                                disabled={approvingId === c.id}
                                title="Delete this entry"
                                className="text-gray-400 hover:text-red-600 disabled:opacity-60 p-1.5 rounded-lg transition-colors"
                              >
                                <Trash2 size={15} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'cheques' && (() => {
        const counts = { pending: 0, cleared: 0, returned: 0 };
        cheques.forEach((c) => { if (counts[c.cheque_status] !== undefined) counts[c.cheque_status] += 1; });
        const shown = cheques.filter((c) => chequeFilter === 'all' || c.cheque_status === chequeFilter);
        const pendingTotal = cheques.filter((c) => c.cheque_status === 'pending').reduce((n, c) => n + Number(c.amount), 0);
        const today = new Date().toISOString().split('T')[0];
        const STATUS_STYLE = { pending: 'bg-amber-50 text-amber-700', cleared: 'bg-emerald-50 text-emerald-700', returned: 'bg-red-50 text-red-600', rejected: 'bg-red-50 text-red-600' };
        return (
          <div>
            <div className="flex flex-wrap items-center gap-2 mb-4">
              {[['pending', 'Pending'], ['cleared', 'Cleared'], ['returned', 'Returned'], ['all', 'All']].map(([k, label]) => (
                <button
                  key={k}
                  onClick={() => setChequeFilter(k)}
                  className={`px-3.5 py-1.5 rounded-lg text-sm font-medium transition-colors ${chequeFilter === k ? 'bg-navy text-white' : 'bg-white text-gray-600 border border-gray-200 hover:bg-gray-50'}`}
                >
                  {label}{k !== 'all' ? ` (${counts[k]})` : ` (${cheques.length})`}
                </button>
              ))}
              <span className="ml-auto text-sm text-gray-500">Pending cheques total: <b className="text-amber-700">PKR {pendingTotal.toLocaleString()}</b></span>
            </div>
            <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden">
              {shown.length === 0 ? (
                <EmptyState icon={FileText} title="No cheques here" subtitle="Cheques recorded by salesmen or from Add Recovery show up in this list" />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                        <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide">Cheque Date</th>
                        <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide">Customer</th>
                        <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide">Salesman</th>
                        <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide">Bank / Cheque #</th>
                        <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide text-right">Amount</th>
                        <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide">Photo</th>
                        <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide">Status</th>
                        <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((c) => (
                        <tr key={c.id} className="border-b border-gray-50 last:border-0 hover:bg-gray-50/70">
                          <td className="px-5 py-3.5 whitespace-nowrap">
                            <span className="block text-gray-700 font-medium">{c.cheque_date ? new Date(c.cheque_date + 'T00:00:00').toLocaleDateString('en-GB') : '—'}</span>
                            {c.cheque_status === 'pending' && c.cheque_date && c.cheque_date <= today && (
                              <span className="block text-[11px] font-semibold text-emerald-600">Due — can be deposited</span>
                            )}
                            <span className="block text-[11px] text-gray-400">received {c.recovery_date}</span>
                          </td>
                          <td className="px-5 py-3.5 text-gray-700">{customerLabel(c.users) || '—'}</td>
                          <td className="px-5 py-3.5 font-medium text-navy">{c.salesmen?.full_name || '—'}</td>
                          <td className="px-5 py-3.5 text-gray-600">
                            {c.cheque_bank || '—'}
                            <span className="block text-xs text-gray-400">#{c.cheque_number || '—'}</span>
                          </td>
                          <td className="px-5 py-3.5 text-right font-semibold text-navy">PKR {Number(c.amount).toLocaleString()}</td>
                          <td className="px-5 py-3.5"><PhotoButton url={c.photo_url} onOpen={setPhotoUrl} /></td>
                          <td className="px-5 py-3.5">
                            <span className={`inline-block px-2.5 py-1 rounded-full text-[10px] font-bold uppercase tracking-wide ${STATUS_STYLE[c.cheque_status] || 'bg-gray-100 text-gray-500'}`}>{c.cheque_status}</span>
                            {c.cheque_status === 'cleared' && (
                              <span className="block text-[11px] text-gray-500 mt-1">
                                → {c.cleared_to === 'cash' ? 'Cash' : (c.cleared_bank ? `${c.cleared_bank.bank_name} — ${c.cleared_bank.account_name}` : 'Bank')}
                                {c.cleared_at && <span className="block text-gray-400">{new Date(c.cleared_at).toLocaleDateString('en-GB')}</span>}
                              </span>
                            )}
                            {c.cheque_status === 'returned' && c.return_reason && (
                              <span className="block text-[11px] text-red-500 mt-1">{c.return_reason}</span>
                            )}
                          </td>
                          <td className="px-5 py-3.5 whitespace-nowrap">
                            {c.cheque_status === 'pending' ? (
                              <div className="flex gap-2">
                                <button
                                  onClick={() => { setClearTarget(c); setClearDest(''); }}
                                  disabled={chequeBusy}
                                  className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 disabled:opacity-50"
                                >
                                  Mark Cleared
                                </button>
                                <button
                                  onClick={() => handleRejectCheque(c)}
                                  disabled={chequeBusy}
                                  className="px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-semibold hover:bg-red-700 disabled:opacity-50"
                                >
                                  Reject
                                </button>
                                <button
                                  onClick={() => handleReturnCheque(c)}
                                  disabled={chequeBusy}
                                  className="px-3 py-1.5 rounded-lg border border-red-300 text-red-600 text-xs font-semibold hover:bg-red-50 disabled:opacity-50"
                                >
                                  Return
                                </button>
                              </div>
                            ) : <span className="text-gray-300">—</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {clearTarget && (
        <Modal title="Cheque cleared — where was it deposited?" onClose={() => setClearTarget(null)}>
          <div className="space-y-4">
            <div className="bg-gray-50 rounded-xl p-3.5 text-sm text-gray-700">
              <b className="text-navy">PKR {Number(clearTarget.amount).toLocaleString()}</b> — {clearTarget.cheque_bank} #{clearTarget.cheque_number}
              <span className="block text-xs text-gray-500 mt-0.5">from {customerLabel(clearTarget.users)} · salesman {clearTarget.salesmen?.full_name}</span>
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1.5">Deposited into *</label>
              <select
                value={clearDest}
                onChange={(e) => setClearDest(e.target.value)}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy bg-white"
              >
                <option value="">— Select —</option>
                {withoutDirectTransfer(banksList).sort((a, b) => (String(b.bank_name).toLowerCase() === 'cash') - (String(a.bank_name).toLowerCase() === 'cash')).map((b) => (
                  <option key={b.id} value={b.id}>
                    {String(b.bank_name).toLowerCase() === 'cash' ? 'Cash — ' + b.account_name : b.bank_name + ' — ' + b.account_name}
                  </option>
                ))}
              </select>
            </div>
            <p className="text-xs text-gray-500">
              Marking it cleared adds the amount to the chosen bank / cash and reduces the customer's outstanding balance by the same amount. This cannot be undone from here.
            </p>
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="secondary" onClick={() => setClearTarget(null)}>Cancel</Button>
              <Button variant="accent" onClick={handleClearCheque} disabled={chequeBusy}>{chequeBusy ? 'Saving...' : 'Mark Cleared'}</Button>
            </div>
          </div>
        </Modal>
      )}

      {tab === 'removed' && (
        <>
        <div className="flex items-center gap-3 flex-wrap mb-4">
          <DateRangeFilter
            from={historyRange.from}
            to={historyRange.to}
            defaultPreset="Today"
            onApply={(from, to) => setHistoryRange({ from, to })}
          />
          <select
            value={historySalesman}
            onChange={(e) => setHistorySalesman(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-navy-chip focus:border-navy"
          >
            <option value="">All salesmen ({historySalesmen.length})</option>
            {historySalesmen.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
          <div className="flex gap-2 flex-wrap text-xs font-semibold">
            <span className="px-3 py-1.5 rounded-full bg-navy-chip text-navy">{removedRows.length} entries</span>
            <span className="px-3 py-1.5 rounded-full bg-red-50 text-red-600">PKR {removedRows.reduce((n, t) => n + Number(t.amount || 0), 0).toLocaleString()} not counted</span>
          </div>
        </div>
        <p className="text-xs text-gray-500 mb-3">Payments an admin rejected or deleted (and returned cheques). They are kept here for the record and do not count in any total or balance.</p>
        <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden">
          {removedRows.length === 0 ? (
            <EmptyState icon={Trash2} title="Nothing rejected or deleted in this period" subtitle="Change the date range above to look further back" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                    <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide">Removed On</th>
                    <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide">Salesman</th>
                    <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide">Customer</th>
                    <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide">Type</th>
                    <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide text-right">Amount</th>
                    <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide">Photo</th>
                    <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide text-center">Status</th>
                    <th className="px-5 py-3 font-semibold text-xs uppercase tracking-wide">Reason / By</th>
                  </tr>
                </thead>
                <tbody>
                  {removedRows.map((t, i) => {
                    const u = t.users || {};
                    const label = t.status === 'deleted' ? 'Deleted' : t.cheque_status === 'returned' ? 'Returned' : 'Rejected';
                    const reason = t.removed_reason || t.return_reason || (t.status === 'deleted' ? t.notes : '') || '';
                    return (
                      <tr key={t.id} className={`border-b border-gray-50 last:border-0 hover:bg-gray-50/80 ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                        <td className="px-5 py-3.5 text-gray-500 whitespace-nowrap">
                          <WhenCell date={String(t.removed_at || t.approved_at || t.created_at || '').slice(0, 10)} createdAt={t.removed_at || t.approved_at} />
                          <span className="block text-[11px] text-gray-400">entered {t.recovery_date}</span>
                        </td>
                        <td className="px-5 py-3.5 font-medium text-navy">{t.salesmen?.full_name || '—'}</td>
                        <td className="px-5 py-3.5 text-gray-600">
                          {u.shop_name || u.full_name || '—'}
                          {u.shop_name && u.full_name && u.shop_name.trim().toLowerCase() !== u.full_name.trim().toLowerCase() && (
                            <span className="block text-[11px] text-gray-400">{u.full_name}</span>
                          )}
                        </td>
                        <td className="px-5 py-3.5 text-gray-600 text-xs max-w-[260px]">
                          {(() => {
                            const isVendor = t.payment_type === 'vendor_transfer';
                            const isCashOrder = t.payment_method === 'cash_order';
                            const title = isVendor ? 'Vendor Transfer'
                              : isCashOrder ? 'Cash order — received in office cash'
                              : t.payment_type === 'bank' ? 'Bank Transfer'
                              : t.payment_type === 'cheque' ? 'Cheque'
                              : t.payment_type === 'cash' ? 'Cash'
                              : String(t.payment_method || 'online').replace(/_/g, ' ');
                            const via = isVendor
                              ? (t.payment_method === 'bank_transfer' ? 'Bank transfer' : t.payment_method === 'cheque' ? 'Cheque' : 'Cash')
                              : null;
                            const b = t.bank_account;
                            const ref = t.reference_number && !b && !isCashOrder ? t.reference_number : null;
                            return (
                              <>
                                <span className="block font-semibold text-navy text-[13px] capitalize">{title}</span>
                                {isVendor && t.suppliers?.name && <span className="block">To vendor: <b>{t.suppliers.name}</b></span>}
                                {via && <span className="block text-gray-500">Paid via {via}</span>}
                                {b && <span className="block">Bank: {b.bank_name}{b.account_name ? ` — ${b.account_name}` : ''}{b.account_number ? ` (${b.account_number})` : ''}</span>}
                                {ref && <span className="block">Ref: {ref}</span>}
                                {(t.cheque_number || t.cheque_bank) && (
                                  <span className="block">Cheque: {t.cheque_bank || ''}{t.cheque_number ? ` #${t.cheque_number}` : ''}{t.cheque_date ? ` · dated ${t.cheque_date}` : ''}</span>
                                )}
                                {t.notes && t.status !== 'deleted' && <span className="block text-[11px] text-gray-400">{t.notes}</span>}
                              </>
                            );
                          })()}
                        </td>
                        <td className="px-5 py-3.5 text-right font-semibold text-navy">PKR {Number(t.amount).toLocaleString()}</td>
                        <td className="px-5 py-3.5"><PhotoButton url={t.photo_url} onOpen={setPhotoUrl} /></td>
                        <td className="px-5 py-3.5 text-center">
                          <span className={`inline-block px-2.5 py-1 rounded-full text-[10px] font-bold uppercase tracking-wide ${label === 'Deleted' ? 'bg-gray-200 text-gray-700' : 'bg-red-50 text-red-600'}`}>{label}</span>
                        </td>
                        <td className="px-5 py-3.5 text-gray-600 max-w-[260px]">
                          {reason ? <span className="block text-[13px]">{reason}</span> : <span className="text-gray-300">—</span>}
                          {t.remover?.full_name && <span className="block text-[11px] text-gray-400">by {t.remover.full_name}</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
        </>
      )}

      {tab === 'history' && (
        <>
        <div className="flex items-center gap-3 flex-wrap mb-4">
          <DateRangeFilter
            from={historyRange.from}
            to={historyRange.to}
            defaultPreset="Today"
            onApply={(from, to) => setHistoryRange({ from, to })}
          />
          <select
            value={historySalesman}
            onChange={(e) => setHistorySalesman(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-navy-chip focus:border-navy"
          >
            <option value="">All salesmen ({historySalesmen.length})</option>
            {historySalesmen.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
          <div className="relative">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
            <input
              type="text"
              value={historySearch}
              onChange={(e) => setHistorySearch(e.target.value)}
              placeholder="Search customer / salesman..."
              className="border border-gray-300 rounded-lg pl-8 pr-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-navy-chip focus:border-navy w-56"
            />
            {historySearch && (
              <button onClick={() => setHistorySearch('')} className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">
                <X size={13} />
              </button>
            )}
          </div>
          <div className="flex gap-2 flex-wrap text-xs font-semibold">
            <span className="px-3 py-1.5 rounded-full bg-navy-chip text-navy">{historyStats.count} entries</span>
            <span className="px-3 py-1.5 rounded-full bg-emerald-50 text-emerald-700">Collected PKR {historyStats.total.toLocaleString()}</span>
            <span className="px-3 py-1.5 rounded-full bg-gray-100 text-gray-600">Cash {historyStats.cash.toLocaleString()} · Bank/online {historyStats.online.toLocaleString()}</span>
            {historyStats.vendor > 0 && <span className="px-3 py-1.5 rounded-full bg-indigo-50 text-indigo-700">Vendor Transfer PKR {historyStats.vendor.toLocaleString()}</span>}
            {historyStats.pending > 0 && <span className="px-3 py-1.5 rounded-full bg-orange/10 text-orange">Pending PKR {historyStats.pending.toLocaleString()}</span>}
          </div>
        </div>
        <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden">
          {transactionsLoading ? (
            <SkeletonTable rows={6} cols={9} />
          ) : visibleTransactions.length === 0 ? (
            <EmptyState icon={ListChecks} title="No transactions yet" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-gray-500 bg-gray-50 border-b border-gray-100">
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Date &amp; Time</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Salesman</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Customer</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Type</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Method</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-right">Amount</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide">Photo</th>
                    <th className="px-6 py-3 font-semibold text-xs uppercase tracking-wide text-center">Status</th>
                    <th className="px-3 py-3 w-8 text-center"><Info size={12} /></th>
                    <th className="px-4 py-3 w-12"></th>
                  </tr>
                </thead>
                <tbody>
                  {visibleTransactions.map((t, i) => (
                    <React.Fragment key={t.id}>
                    <tr className={`border-b ${expandedHistoryRow === t.id ? 'border-blue-100' : 'border-gray-50'} last:border-0 hover:bg-gray-50/80 transition-colors ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                      <td className="px-6 py-3.5 text-gray-500 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <WhenCell date={t.recovery_date} createdAt={t.created_at} />
                          <button
                            type="button"
                            title="Edit date"
                            onClick={() => { setEditDateTarget(t); setEditDateValue(t.recovery_date || ''); }}
                            className="text-gray-300 hover:text-navy transition-colors p-0.5 rounded"
                          >
                            <CalendarClock size={13} />
                          </button>
                        </div>
                      </td>
                      <td className="px-6 py-3.5 font-medium text-navy">{t.salesmen?.full_name || '—'}</td>
                      <td className="px-6 py-3.5 text-gray-600">
                        {(t.users || {}).shop_name || (t.users || {}).full_name || '—'}
                        {(t.users || {}).shop_name && (t.users || {}).full_name && (t.users || {}).shop_name.trim().toLowerCase() !== (t.users || {}).full_name.trim().toLowerCase() && (
                          <span className="block text-[11px] text-gray-400">{(t.users || {}).full_name}</span>
                        )}
                      </td>
                      <td className="px-6 py-3.5">
                        <span className={`inline-block px-2.5 py-1 rounded-full text-[11px] font-bold ${
                          t.payment_type === 'cash' ? 'bg-emerald-50 text-emerald-700'
                          : t.payment_type === 'cheque' ? 'bg-amber-50 text-amber-700'
                          : t.payment_type === 'vendor_transfer' ? 'bg-indigo-50 text-indigo-700'
                          : 'bg-navy-chip text-navy'
                        }`}>
                          {t.payment_type === 'cash' ? 'Cash' : t.payment_type === 'cheque' ? 'Cheque' : t.payment_type === 'vendor_transfer' ? 'Direct Transfer' : 'Online'}
                        </span>
                      </td>
                      <td className="px-6 py-3.5 text-gray-500 text-xs capitalize">
                        {t.payment_type === 'vendor_transfer'
                          ? vendorMethodLabel(t)
                          : t.payment_method === 'bank_transfer' && bankLabel(t.notes)
                            ? `bank_transfer (${bankLabel(t.notes)})`
                            : t.payment_method}
                      </td>
                      <td className="px-6 py-3.5 text-right font-semibold text-navy">PKR {Number(t.amount).toLocaleString()}</td>
                      <td className="px-6 py-3.5"><PhotoButton url={t.photo_url} onOpen={setPhotoUrl} /></td>
                      <td className="px-6 py-3.5 text-center">
                        <span className={`inline-block px-2.5 py-1 rounded-full text-[10px] font-bold uppercase tracking-wide ${
                          t.status === 'approved' ? 'bg-emerald-50 text-emerald-700'
                            : t.status === 'rejected' ? 'bg-red-50 text-red-600' : 'bg-orange/10 text-orange'
                        }`}>
                          {t.status}
                        </span>
                      </td>
                      <td className="px-3 py-3.5 text-center">
                        <button
                          onClick={() => setExpandedHistoryRow(expandedHistoryRow === t.id ? null : t.id)}
                          className="text-gray-300 hover:text-blue-500 p-1 rounded transition-colors"
                          title="View details"
                        >
                          {expandedHistoryRow === t.id ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                        </button>
                      </td>
                      <td className="px-4 py-3.5 text-center">
                        <button
                          onClick={() => handleDeleteHistory(t)}
                          disabled={approvingId === t.id}
                          title="Delete this payment"
                          className="text-gray-400 hover:text-red-600 disabled:opacity-50 p-1.5 rounded-lg transition-colors"
                        >
                          <Trash2 size={15} />
                        </button>
                      </td>
                    </tr>
                    {expandedHistoryRow === t.id && (
                      <tr className="bg-blue-50/40 border-b border-blue-100">
                        <td colSpan={11} className="px-8 py-4">
                          <div className="flex items-center gap-1.5 mb-3 text-blue-600 text-xs font-semibold uppercase tracking-wide">
                            <Info size={12} /> Entry Details
                          </div>
                          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm mb-3">
                            <div>
                              <div className="text-xs text-gray-400 mb-0.5">Amount</div>
                              <div className="font-semibold text-navy">PKR {Number(t.amount).toLocaleString()}</div>
                            </div>
                            <div>
                              <div className="text-xs text-gray-400 mb-0.5">Payment Type</div>
                              <div className="font-medium text-gray-700 capitalize">{(t.payment_type || '—').replace(/_/g, ' ')}</div>
                            </div>
                            <div>
                              <div className="text-xs text-gray-400 mb-0.5">Method</div>
                              <div className="font-medium text-gray-700 capitalize">{t.payment_type === 'vendor_transfer' ? vendorMethodLabel(t) : (t.payment_method || t.payment_type || '—').replace(/_/g, ' ')}</div>
                            </div>
                            <div>
                              <div className="text-xs text-gray-400 mb-0.5">Date</div>
                              <div className="font-medium text-gray-700">{t.recovery_date ? new Date(t.recovery_date).toLocaleDateString('en-GB') : '—'}</div>
                            </div>
                            {t.payment_type === 'vendor_transfer' && (t.suppliers?.name || t.vendor_name) && (
                              <div>
                                <div className="text-xs text-gray-400 mb-0.5">Vendor Paid</div>
                                <div className="font-semibold text-indigo-700">{t.suppliers?.name || t.vendor_name}</div>
                              </div>
                            )}
                            {t.cheque_number && (
                              <div>
                                <div className="text-xs text-gray-400 mb-0.5">Cheque #</div>
                                <div className="font-medium text-gray-700">{t.cheque_number}</div>
                              </div>
                            )}
                            {t.cheque_bank && (
                              <div>
                                <div className="text-xs text-gray-400 mb-0.5">Cheque Bank</div>
                                <div className="font-medium text-gray-700">{t.cheque_bank}</div>
                              </div>
                            )}
                          </div>
                          {t.notes && (
                            <div>
                              <div className="text-xs text-gray-400 mb-0.5">Notes:</div>
                              <div className="text-xs text-gray-600">{t.notes}</div>
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        </>
      )}

      {photoUrl && (
        <Modal title="Payment proof photo" onClose={() => setPhotoUrl(null)} size="lg">
          <img src={photoUrl} alt="Payment proof" className="w-full max-h-[70vh] object-contain rounded-xl border border-gray-200 bg-gray-50" />
          <div className="pt-3 text-right">
            <a href={photoUrl} target="_blank" rel="noreferrer" className="text-sm font-semibold text-navy hover:underline">
              Open full size
            </a>
          </div>
        </Modal>
      )}

      {editDateTarget && (
        <Modal title="Edit Entry Date" onClose={() => setEditDateTarget(null)} size="sm">
          <div className="space-y-4">
            <div>
              <p className="text-xs text-gray-500 mb-3">
                Changing the date updates: recovery record, customer ledger entry, daily report
                {editDateTarget.payment_type === 'vendor_transfer' ? ', and vendor ledger.' : '.'}
              </p>
              <label className="block text-xs font-medium text-gray-700 mb-1.5">New Date</label>
              <input
                type="date"
                value={editDateValue}
                onChange={(e) => setEditDateValue(e.target.value)}
                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-navy focus:border-navy"
              />
            </div>
            <div className="text-xs text-gray-400 bg-gray-50 rounded-lg p-2.5">
              <span className="font-medium text-gray-600">Customer:</span> {editDateTarget.users?.shop_name || editDateTarget.users?.full_name || '—'}<br />
              <span className="font-medium text-gray-600">Amount:</span> PKR {Number(editDateTarget.amount).toLocaleString()}<br />
              <span className="font-medium text-gray-600">Current date:</span> {editDateTarget.recovery_date}
            </div>
            <div className="flex gap-2 pt-1">
              <button
                onClick={() => setEditDateTarget(null)}
                className="flex-1 px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleEditDateSave}
                disabled={editDateSaving || !editDateValue || editDateValue === editDateTarget.recovery_date}
                className="flex-1 px-4 py-2 text-sm bg-navy text-white rounded-lg hover:bg-navy/90 disabled:opacity-50 transition-colors font-medium"
              >
                {editDateSaving ? 'Saving…' : 'Save Date'}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
