import React, { useCallback, useEffect, useState } from 'react';
import { navCityFor, setNavCity } from '../utils/navCity';
import { FileText, RefreshCw, Download, Calendar, X } from 'lucide-react';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import api, { getCurrentUser } from '../services/api';
import PageHeader from '../components/PageHeader';
import Button from '../components/Button';
import CityFilter from '../components/CityFilter';
import { loadLogoDataUrl, drawPdfHeader } from '../utils/pdfBranding';
import { chargeRows } from '../utils/orderCharges';

const todayISO = () => new Date().toISOString().split('T')[0];
const fmtPKR = (n) => `Rs ${Number(n || 0).toLocaleString()}`;
const fmtN = (n) => Number(n || 0).toLocaleString();
// How a customer paid (Customer Recovery table)
const recoveryMethodLabel = (r) => {
  if (r.payment_type === 'vendor_transfer') return 'Vendor Transfer';
  if (r.payment_type === 'cheque') return 'Cheque';
  if (r.payment_type === 'bank' || r.payment_method === 'bank_transfer') return 'Bank Transfer';
  if (r.payment_type === 'cash') return 'Cash';
  return r.payment_type ? r.payment_type.replace(/_/g, ' ') : '—';
};
const fmtOutstanding = (o) => (o == null ? '-' : o < 0 ? `${fmtPKR(Math.abs(o))} Adv.` : fmtPKR(o));

const NAVY = [27, 39, 58];
const ORANGE = [232, 132, 26];
const WHITE = [255, 255, 255];

// ─── Section header used throughout the PDF ───────────────────────────
function pdfSectionHeader(doc, y, title, pageW, M) {
  doc.setFillColor(...NAVY);
  doc.rect(M, y, pageW - M * 2, 8, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.setTextColor(...WHITE);
  doc.text(title, M + 3, y + 5.5);
  return y + 8;
}

const CITY_NAMES = {
  '1e5962c6-33a7-460b-913e-9e08db46973a': 'Karachi',
  '09a1fda3-7ac0-406a-8f42-75d973dc3b7e': 'Hyderabad',
  '00f79d89-0d36-4704-8865-fc7bbd662267': 'Sukkur',
};

async function buildDailyReportPdf(reportDate, data, cityName) {
  const doc = new jsPDF();
  const M = 14;
  const PAGE_W = 210;

  const logoDataUrl = await loadLogoDataUrl();
  const headerEnd = drawPdfHeader(doc, logoDataUrl, {
    title: 'DAILY REPORT',
    subtitle: `Date: ${reportDate}`,
  });

  if (cityName) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(27, 46, 107);
    doc.text(cityName.toUpperCase(), PAGE_W - 20, 31, { align: 'right' });
  }

  // Print date/time line
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(110, 110, 110);
  const now = new Date();
  doc.text(
    `Print Date: ${now.toLocaleDateString('en-GB')}   Print Time: ${now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`,
    M, headerEnd + 6
  );

  let y = headerEnd + 12;

  const checkPage = (needed) => {
    if (y + needed > 280) { doc.addPage(); y = 15; }
  };

  // ── EXPENSE SECTION ────────────────────────────────────────────────
  checkPage(20);
  y = pdfSectionHeader(doc, y, 'EXPENSE', PAGE_W, M);

  if (data.expenses.length === 0) {
    doc.setFont('helvetica', 'italic');
    doc.setFontSize(8);
    doc.setTextColor(150, 150, 150);
    doc.text('No expenses recorded for this date.', M + 3, y + 6);
    y += 10;
  } else {
    autoTable(doc, {
      startY: y,
      head: [['SNo', 'Date', 'A/C Name', 'Description', 'Paid From', 'Amount', 'Balance']],
      body: data.expenses.map(e => [
        e.sno, e.date, e.person || e.category, e.description, e.paid_from || e.account || '',
        fmtPKR(e.amount), fmtPKR(e.running_balance),
      ]),
      foot: [['', '', '', '', 'Grand Total', fmtPKR(data.summary.total_expenses), '']],
      showFoot: 'lastPage', // Grand Total once, after the last row — not on every page
      margin: { left: M, right: M },
      headStyles: { fillColor: NAVY, textColor: WHITE, fontSize: 8, fontStyle: 'bold' },
      bodyStyles: { fontSize: 7.5, textColor: [30, 30, 30] },
      footStyles: { fillColor: NAVY, textColor: ORANGE, fontStyle: 'bold', fontSize: 8 },
      columnStyles: { 0: { cellWidth: 10 }, 5: { halign: 'right' }, 6: { halign: 'right' } },
      styles: { cellPadding: { top: 2.5, bottom: 2.5, left: 3, right: 3 } },
    });
    y = doc.lastAutoTable.finalY + 6;
  }

  // ── RECOVERY SECTION ───────────────────────────────────────────────
  checkPage(20);
  y = pdfSectionHeader(doc, y, 'RECOVERY', PAGE_W, M);

  if (data.recovery.length === 0) {
    doc.setFont('helvetica', 'italic');
    doc.setFontSize(8);
    doc.setTextColor(150, 150, 150);
    doc.text('No recovery recorded for this date.', M + 3, y + 6);
    y += 10;
  } else {
    const byS = {};
    data.recovery.forEach((r) => {
      if (!byS[r.salesman]) byS[r.salesman] = { salesman: r.salesman, customers: 0, amount: 0 };
      byS[r.salesman].customers += 1;
      byS[r.salesman].amount += Number(r.amount);
    });
    const recRows = Object.values(byS).sort((a, b) => b.amount - a.amount);
    autoTable(doc, {
      startY: y,
      head: [['SNo', 'Salesman', 'Customers Collected From', 'Total Amount']],
      body: recRows.map((r, i) => [i + 1, r.salesman, r.customers, fmtPKR(r.amount)]),
      foot: [['', '', 'Grand Total', fmtPKR(data.summary.total_recovery)]],
      showFoot: 'lastPage', // Grand Total once, after the last row — not on every page
      margin: { left: M, right: M },
      headStyles: { fillColor: NAVY, textColor: WHITE, fontSize: 8, fontStyle: 'bold' },
      bodyStyles: { fontSize: 7.5, textColor: [30, 30, 30] },
      footStyles: { fillColor: NAVY, textColor: ORANGE, fontStyle: 'bold', fontSize: 8 },
      columnStyles: { 0: { cellWidth: 10 }, 2: { halign: 'center' }, 3: { halign: 'right' } },
      styles: { cellPadding: { top: 2.5, bottom: 2.5, left: 3, right: 3 } },
    });
    y = doc.lastAutoTable.finalY + 6;

    // ── CUSTOMER RECOVERY: each payment, its salesman and what the customer still owes
    checkPage(20);
    y = pdfSectionHeader(doc, y, 'CUSTOMER RECOVERY', PAGE_W, M);
    autoTable(doc, {
      startY: y,
      head: [['SNo', 'Customer', 'Salesman', 'Method', 'Amount', 'Outstanding']],
      body: data.recovery.map((r, i) => [i + 1, r.customer || '-', r.salesman || '-', recoveryMethodLabel(r), fmtPKR(r.amount), fmtOutstanding(r.outstanding)]),
      foot: [['', '', '', 'Grand Total', fmtPKR(data.summary.total_recovery), '']],
      showFoot: 'lastPage', // Grand Total once, after the last row — not on every page
      margin: { left: M, right: M },
      headStyles: { fillColor: NAVY, textColor: WHITE, fontSize: 8, fontStyle: 'bold' },
      bodyStyles: { fontSize: 7.5, textColor: [30, 30, 30] },
      footStyles: { fillColor: NAVY, textColor: ORANGE, fontStyle: 'bold', fontSize: 8 },
      columnStyles: { 0: { cellWidth: 10 }, 4: { halign: 'right' }, 5: { halign: 'right' } },
      styles: { cellPadding: { top: 2.5, bottom: 2.5, left: 3, right: 3 } },
    });
    y = doc.lastAutoTable.finalY + 6;
  }

  // ── SALES SECTION ──────────────────────────────────────────────────
  checkPage(20);
  y = pdfSectionHeader(doc, y, 'SALES (DELIVERED ORDERS)', PAGE_W, M);

  if (data.sales.length === 0) {
    doc.setFont('helvetica', 'italic');
    doc.setFontSize(8);
    doc.setTextColor(150, 150, 150);
    doc.text('No delivered orders for this date.', M + 3, y + 6);
    y += 10;
  } else {
    autoTable(doc, {
      startY: y,
      head: [['SNo', 'Date', 'Order #', 'Customer', 'Products', 'BAG', 'KG', 'Amount']],
      body: data.sales.map(s => [
        s.sno, s.date, s.order_number, s.customer, s.products,
        fmtN(s.bags), s.kg ? fmtN(s.kg) : '—', fmtPKR(s.total_amount),
      ]),
      foot: [['', '', '', '', 'Grand Total', fmtN(data.summary.total_sale_bags), data.summary.total_sale_kg ? fmtN(data.summary.total_sale_kg) : '—', fmtPKR(data.summary.total_sales)]],
      showFoot: 'lastPage', // Grand Total once, after the last row — not on every page
      margin: { left: M, right: M },
      headStyles: { fillColor: NAVY, textColor: WHITE, fontSize: 8, fontStyle: 'bold' },
      bodyStyles: { fontSize: 7.5, textColor: [30, 30, 30] },
      footStyles: { fillColor: NAVY, textColor: ORANGE, fontStyle: 'bold', fontSize: 8 },
      columnStyles: { 0: { cellWidth: 10 }, 5: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'right' } },
      styles: { cellPadding: { top: 2.5, bottom: 2.5, left: 3, right: 3 } },
    });
    y = doc.lastAutoTable.finalY + 6;
  }

  // ── PRODUCTION SECTION ─────────────────────────────────────────────
  checkPage(20);
  y = pdfSectionHeader(doc, y, 'PRODUCTION', PAGE_W, M);

  if (data.production.length === 0) {
    doc.setFont('helvetica', 'italic');
    doc.setFontSize(8);
    doc.setTextColor(150, 150, 150);
    doc.text('No production recorded for this date.', M + 3, y + 6);
    y += 10;
  } else {
    autoTable(doc, {
      startY: y,
      head: [['SNo', 'Date', 'Product', 'BAG', 'KG', 'Total Cost']],
      body: data.production.map(p => [
        p.sno, p.date, p.product, fmtN(p.bags),
        p.total_kg ? fmtN(p.total_kg) : '—', fmtPKR(p.total_cost),
      ]),
      foot: [['', '', 'Grand Total', fmtN(data.summary.total_production_bags), data.summary.total_production_kg ? fmtN(data.summary.total_production_kg) : '—', '']],
      showFoot: 'lastPage', // Grand Total once, after the last row — not on every page
      margin: { left: M, right: M },
      headStyles: { fillColor: NAVY, textColor: WHITE, fontSize: 8, fontStyle: 'bold' },
      bodyStyles: { fontSize: 7.5, textColor: [30, 30, 30] },
      footStyles: { fillColor: NAVY, textColor: ORANGE, fontStyle: 'bold', fontSize: 8 },
      columnStyles: { 0: { cellWidth: 10 }, 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' } },
      styles: { cellPadding: { top: 2.5, bottom: 2.5, left: 3, right: 3 } },
    });
    y = doc.lastAutoTable.finalY + 8;
  }

  // ── SUMMARY BOX ────────────────────────────────────────────────────
  checkPage(55);
  y = pdfSectionHeader(doc, y, 'SUMMARY', PAGE_W, M);
  y += 3;

  const sumH = 48;
  const colMid = M + (PAGE_W - M * 2) / 2 + 1;
  doc.setDrawColor(...NAVY);
  doc.setLineWidth(0.3);
  doc.rect(M, y, PAGE_W - M * 2, sumH);
  doc.line(colMid, y, colMid, y + sumH);

  const _mdVal = (data.summary.total_recovery || 0) - (data.summary.total_sales || 0);
  const sumLeft = [
    ['Previous Balance', fmtPKR(data.summary.previous_cash_balance)],
    ['+ Total Recovery', fmtPKR(data.summary.total_recovery)],
    ['- Total Expenses', fmtPKR(data.summary.total_expenses)],
    ['+/- Other (cheques cleared, direct transfers)', fmtPKR(data.summary.other_movements || 0)],
    ['Net Balance', fmtPKR(data.summary.net_cash)],
    ['Market Difference', fmtPKR(Math.abs(_mdVal))],
  ];
  const sumRight = [
    ['Total Production BAG', fmtN(data.summary.total_production_bags)],
    ['Total Production KG', data.summary.total_production_kg ? fmtN(data.summary.total_production_kg) : '—'],
    ['Total Sale BAG', fmtN(data.summary.total_sale_bags)],
    ['Total Sale KG', data.summary.total_sale_kg ? fmtN(data.summary.total_sale_kg) : '—'],
    ['Total Sales', fmtPKR(data.summary.total_sales)],
    ['Profit', fmtPKR(data.summary.profit)],
  ];

  let rowY = y + 7;
  sumLeft.forEach(([label, val], i) => {
    const isMarketDiff = label === 'Market Difference';
    doc.setFont('helvetica', isMarketDiff ? 'bold' : 'normal');
    doc.setFontSize(isMarketDiff ? 9 : 8);
    if (isMarketDiff) {
      doc.setTextColor(...(_mdVal >= 0 ? [22, 163, 74] : [220, 38, 38]));
    } else {
      doc.setTextColor(60, 60, 60);
    }
    doc.text(label, M + 4, rowY);
    doc.text(val, colMid - 4, rowY, { align: 'right' });
    rowY += 7;
  });

  rowY = y + 7;
  sumRight.forEach(([label, val], i) => {
    const isProfit = i === sumRight.length - 1;
    doc.setFont('helvetica', isProfit ? 'bold' : 'normal');
    doc.setFontSize(isProfit ? 9 : 8);
    if (isProfit) { doc.setTextColor(...ORANGE); } else { doc.setTextColor(60, 60, 60); }
    doc.text(label, colMid + 4, rowY);
    doc.text(val, PAGE_W - M - 4, rowY, { align: 'right' });
    rowY += 7;
  });

  y += sumH + 8;

  // ── BANK DETAIL ────────────────────────────────────────────────────
  if (data.bank_detail && data.bank_detail.length > 0) {
    checkPage(20);
    y = pdfSectionHeader(doc, y, 'BANK DETAIL', PAGE_W, M);

    autoTable(doc, {
      startY: y,
      head: [['Account Name', 'Bank', 'Account #', 'Debit (In)', 'Credit (Out)', 'Balance']],
      body: [
        ...data.bank_detail.map(b => [
          b.account_name, b.bank_name, b.account_number || '—',
          b.day_debit ? fmtPKR(b.day_debit) : '—',
          b.day_credit ? fmtPKR(b.day_credit) : '—',
          fmtPKR(b.current_balance ?? 0),
        ]),
        [
          { content: 'Total', colSpan: 3, styles: { fontStyle: 'bold' } },
          { content: fmtPKR(data.bank_detail.reduce((s, b) => s + (b.day_debit || 0), 0)), styles: { fontStyle: 'bold', halign: 'right' } },
          { content: fmtPKR(data.bank_detail.reduce((s, b) => s + (b.day_credit || 0), 0)), styles: { fontStyle: 'bold', halign: 'right' } },
          { content: fmtPKR(data.bank_detail.reduce((s, b) => s + (b.current_balance ?? 0), 0)), styles: { fontStyle: 'bold', halign: 'right' } },
        ],
      ],
      margin: { left: M, right: M },
      headStyles: { fillColor: NAVY, textColor: WHITE, fontSize: 8, fontStyle: 'bold' },
      bodyStyles: { fontSize: 8, textColor: [30, 30, 30] },
      columnStyles: { 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' } },
      styles: { cellPadding: { top: 3, bottom: 3, left: 3, right: 3 } },
    });
    y = doc.lastAutoTable.finalY + 6;
  }

  // Page numbers
  const totalPages = doc.internal.pages.length - 1;
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(150, 150, 150);
    doc.text(`Page ${p} of ${totalPages}`, PAGE_W - M, 290, { align: 'right' });
  }

  doc.save(`Daily-Report-${reportDate}.pdf`);
}

// ─── On-screen section component ──────────────────────────────────────
function Section({ title, children, onOpen, openLabel }) {
  return (
    <div className="bg-white rounded-2xl shadow-card border border-gray-100 overflow-hidden mb-5">
      <div className="bg-navy px-5 py-3 flex items-center justify-between gap-3">
        <h3 className="text-white font-bold text-sm tracking-wide uppercase">{title}</h3>
        {onOpen && (
          <button type="button" onClick={onOpen} className="text-[11px] font-semibold text-white/80 hover:text-white underline-offset-2 hover:underline whitespace-nowrap">
            {openLabel || 'Open'} →
          </button>
        )}
      </div>
      {children}
    </div>
  );
}

function NoData({ msg }) {
  return <p className="text-xs text-gray-400 italic px-5 py-4">{msg}</p>;
}

export default function DailyReport({ setPage, onGoToRecovery, onNavigate, onViewLedger }) {
  const user = getCurrentUser();
  const defaultCity = navCityFor(user) || (user?.role === 'super_admin' ? '1e5962c6-33a7-460b-913e-9e08db46973a' : user?.companyId); // a clicked notification can open another city

  const [selectedCity, setSelectedCity] = useState(defaultCity);
  const [reportDate, setReportDate] = useState(todayISO());
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [pdfLoading, setPdfLoading] = useState(false);
  const [previewOrder, setPreviewOrder] = useState(null);

  // Every card / section opens the page its numbers come from, on this report's
  // city and date (super admin may be looking at another city than Karachi).
  const withCity = (fn) => () => { setNavCity(selectedCity); fn(); };
  const openRecovery = (salesmanId) => withCity(() => onGoToRecovery ? onGoToRecovery(salesmanId || '', reportDate) : setPage?.('recovery'));
  const openExpenses = withCity(() => onNavigate ? onNavigate('expenses', { from: reportDate, to: reportDate }) : setPage?.('expenses'));
  const openBank = withCity(() => onNavigate ? onNavigate('bank', { city: selectedCity }) : setPage?.('bank'));
  const openSales = withCity(() => onNavigate ? onNavigate('orders', { tab: 'delivered', date: 'custom', from: reportDate, to: reportDate, city: selectedCity }) : setPage?.('orders'));
  const openProduction = withCity(() => setPage?.('production-log'));
  const openLedger = (customerId) => withCity(() => onViewLedger?.(customerId));

  const loadReport = useCallback(async () => {
    setLoading(true);
    setError('');
    setData(null);
    try {
      const res = await api.get('/daily-report', {
        params: { date: reportDate, company_id: selectedCity },
      });
      setData(res.data.data);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load report.');
    } finally {
      setLoading(false);
    }
  }, [reportDate, selectedCity]);

  useEffect(() => { loadReport(); }, [loadReport]);

  // Auto-refresh when the user switches back to this tab / window
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') loadReport(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [loadReport]);

  const handleDownloadPdf = async () => {
    if (!data) return;
    setPdfLoading(true);
    try {
      await buildDailyReportPdf(reportDate, data, CITY_NAMES[selectedCity] || '');
    } catch (e) {
      setError('PDF generation failed: ' + e.message);
    } finally {
      setPdfLoading(false);
    }
  };

  const s = data?.summary || {};

  return (
    <div className="p-6">
      <PageHeader
        title="Daily Report"
        subtitle="Complete daily operations: expenses, recovery, sales, production"
        icon={FileText}
        action={
          <div className="flex items-center gap-2 flex-wrap">
            <CityFilter selectedCity={selectedCity} onChange={setSelectedCity} />
            <div className="flex items-center gap-1.5 bg-white border border-gray-200 rounded-xl px-3 py-2">
              <Calendar size={14} className="text-gray-400" />
              <input
                type="date"
                value={reportDate}
                onChange={(e) => { if (e.target.value) setReportDate(e.target.value); }}
                className="text-sm text-navy bg-transparent outline-none"
              />
            </div>
            <Button variant="secondary" onClick={loadReport} className="flex items-center gap-1.5">
              <RefreshCw size={14} /> Load
            </Button>
            <Button
              variant="primary"
              onClick={handleDownloadPdf}
              disabled={!data || pdfLoading}
              className="flex items-center gap-1.5"
            >
              <Download size={14} /> {pdfLoading ? 'Generating...' : 'Download PDF'}
            </Button>
          </div>
        }
      />

      {error && (
        <div className="mb-5 bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm">{error}</div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-20">
          <RefreshCw size={24} className="animate-spin text-navy" />
        </div>
      ) : !data ? null : (
        <>
          {/* ── Summary cards — row 1 (4 cards) ── */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-3">
            {[
              { label: 'Previous Balance', value: fmtPKR(s.previous_cash_balance), color: 'text-navy', onClick: openBank, hint: 'View Bank →' },
              { label: 'Total Recovery', value: fmtPKR(s.total_recovery), color: 'text-green-700', onClick: openRecovery(), hint: 'View Recovery History →' },
              { label: 'Total Expenses', value: fmtPKR(s.total_expenses), color: 'text-red-600', onClick: openExpenses, hint: 'View Expenses →' },
              { label: 'Net Balance', value: fmtPKR(s.net_cash), color: 'text-green-700', onClick: openBank, hint: `Accounts ${fmtPKR(s.accounts_balance ?? 0)} + with salesmen ${fmtPKR(s.field_cash ?? 0)}` },
            ].map((c) => (
              <div
                key={c.label}
                onClick={c.onClick}
                className={`bg-white rounded-2xl border border-gray-100 shadow-card px-4 py-3 ${c.onClick ? 'cursor-pointer hover:border-navy/40 hover:shadow-md transition-shadow' : ''}`}
              >
                <p className="text-xs text-gray-400 font-semibold uppercase tracking-wide">{c.label}</p>
                <p className={`text-base font-bold mt-0.5 ${c.color}`}>{c.value}</p>
                {c.onClick && <p className="text-[10px] text-navy/50 mt-0.5">{c.hint}</p>}
              </div>
            ))}
          </div>
          {/* ── Summary cards — row 2 (3 cards centered) ── */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-5 sm:w-3/4 mx-auto">
            {[
              { label: 'Total Sales', value: fmtPKR(s.total_sales), color: 'text-navy', onClick: openSales, hint: 'View delivered orders →' },
              { label: 'Total Prod. Cost', value: fmtPKR(s.total_cogs ?? 0), color: 'text-red-600', onClick: openSales, hint: 'View delivered orders →' },
              { label: 'Profit', value: fmtPKR(s.profit), color: s.profit >= 0 ? 'text-green-700' : 'text-red-600', onClick: openSales, hint: 'View delivered orders →' },
            ].map((c) => (
              <div
                key={c.label}
                onClick={c.onClick}
                className="bg-white rounded-2xl border border-gray-100 shadow-card px-4 py-3 cursor-pointer hover:border-navy/40 hover:shadow-md transition-shadow"
              >
                <p className="text-xs text-gray-400 font-semibold uppercase tracking-wide">{c.label}</p>
                <p className={`text-base font-bold mt-0.5 ${c.color}`}>{c.value}</p>
                <p className="text-[10px] text-navy/50 mt-0.5">{c.hint}</p>
              </div>
            ))}
          </div>

          {/* ── Expenses ── */}
          <Section title={`Expense — ${reportDate}`} onOpen={openExpenses} openLabel="Open Expenses">
            {data.expenses.length === 0 ? <NoData msg="No expenses for this date." /> : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-gray-50 border-b border-gray-100 text-xs text-gray-500 font-semibold">
                      {['SNo', 'Date', 'A/C Name', 'Description', 'Paid From', 'Amount', 'Balance'].map(h => (
                        <th key={h} className="px-4 py-2.5 text-left">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.expenses.map((e) => (
                      <tr key={e.sno} className="border-b border-gray-50 hover:bg-gray-50/60">
                        <td className="px-4 py-2.5 text-gray-400">{e.sno}</td>
                        <td className="px-4 py-2.5">{e.date}</td>
                        <td className="px-4 py-2.5 font-medium text-navy">{e.person || <span className="text-gray-400 font-normal">{e.category}</span>}</td>
                        <td className="px-4 py-2.5 text-gray-600">{e.description}</td>
                        <td className="px-4 py-2.5 text-gray-500 text-xs">{e.paid_from || e.account || '—'}</td>
                        <td className="px-4 py-2.5 text-right font-semibold text-red-600">{fmtPKR(e.amount)}</td>
                        <td className="px-4 py-2.5 text-right font-semibold text-navy">{fmtPKR(e.running_balance)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="bg-navy">
                      <td colSpan={5} className="px-4 py-2.5 text-white font-bold text-xs">GRAND TOTAL</td>
                      <td className="px-4 py-2.5 text-right text-white font-bold">{fmtPKR(s.total_expenses)}</td>
                      <td></td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </Section>

          {/* ── Recovery ── */}
          <Section title={`Recovery — ${reportDate}`} onOpen={openRecovery()} openLabel="Open Recovery History">
            {data.recovery.length === 0 ? <NoData msg="No recovery for this date." /> : (() => {
              const byS = {};
              data.recovery.forEach((r) => {
                if (!byS[r.salesman]) byS[r.salesman] = { salesman: r.salesman, salesman_id: r.salesman_id, customers: 0, amount: 0 };
                byS[r.salesman].customers += 1;
                byS[r.salesman].amount += Number(r.amount);
              });
              const rows = Object.values(byS).sort((a, b) => b.amount - a.amount);
              return (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="bg-gray-50 border-b border-gray-100 text-xs text-gray-500 font-semibold">
                        {['SNo', 'Salesman', 'Customers', 'Total Recovery'].map(h => (
                          <th key={h} className={`px-4 py-2.5 text-left ${h === 'Total Recovery' ? 'text-right' : ''}`}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r, i) => (
                        <tr key={r.salesman} className="border-b border-gray-50 hover:bg-gray-50/60">
                          <td className="px-4 py-2.5 text-gray-400">{i + 1}</td>
                          <td className="px-4 py-2.5">
                            {onGoToRecovery && r.salesman_id ? (
                              <button
                                onClick={openRecovery(r.salesman_id)}
                                className="font-medium text-navy hover:text-orange hover:underline transition-colors cursor-pointer"
                                title={`View ${r.salesman}'s recovery for ${reportDate}`}
                              >
                                {r.salesman}
                              </button>
                            ) : (
                              <span className="font-medium text-navy">{r.salesman}</span>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-gray-500">{r.customers} {r.customers === 1 ? 'customer' : 'customers'}</td>
                          <td className="px-4 py-2.5 text-right font-semibold text-green-700">{fmtPKR(r.amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="bg-navy">
                        <td colSpan={3} className="px-4 py-2.5 text-white font-bold text-xs">GRAND TOTAL</td>
                        <td className="px-4 py-2.5 text-right text-white font-bold">{fmtPKR(s.total_recovery)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              );
            })()}
          </Section>

          {/* ── Customer Recovery: who paid, through which salesman, and what they still owe ── */}
          <Section title={`Customer Recovery — ${reportDate}`} onOpen={openRecovery()} openLabel="Open Recovery History">
            {data.recovery.length === 0 ? <NoData msg="No customer paid on this date." /> : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-gray-50 border-b border-gray-100 text-xs text-gray-500 font-semibold">
                      {['SNo', 'Customer', 'Salesman', 'Method', 'Amount', 'Outstanding Balance'].map(h => (
                        <th key={h} className={`px-4 py-2.5 ${['Amount', 'Outstanding Balance'].includes(h) ? 'text-right' : 'text-left'}`}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.recovery.map((r, i) => (
                      <tr key={`${r.customer_id || r.customer}-${i}`} className="border-b border-gray-50 hover:bg-gray-50/60">
                        <td className="px-4 py-2.5 text-gray-400">{i + 1}</td>
                        <td className="px-4 py-2.5 font-medium text-navy">
                          {onViewLedger && r.customer_id ? (
                            <button type="button" onClick={openLedger(r.customer_id)} className="hover:underline text-left" title={`Open ${r.customer}'s ledger`}>{r.customer || '—'}</button>
                          ) : (r.customer || '—')}
                        </td>
                        <td className="px-4 py-2.5 text-gray-600">{r.salesman || '—'}</td>
                        <td className="px-4 py-2.5 text-gray-500 text-xs">{recoveryMethodLabel(r)}</td>
                        <td className="px-4 py-2.5 text-right font-semibold text-green-700">{fmtPKR(r.amount)}</td>
                        <td className={`px-4 py-2.5 text-right font-semibold ${r.outstanding > 0 ? 'text-red-600' : 'text-gray-500'}`}>
                          {r.outstanding == null ? '—' : r.outstanding < 0 ? `${fmtPKR(Math.abs(r.outstanding))} Adv.` : fmtPKR(r.outstanding)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="bg-navy">
                      <td colSpan={4} className="px-4 py-2.5 text-white font-bold text-xs">GRAND TOTAL — {data.recovery.length} {data.recovery.length === 1 ? 'payment' : 'payments'}</td>
                      <td className="px-4 py-2.5 text-right text-white font-bold">{fmtPKR(s.total_recovery)}</td>
                      <td className="px-4 py-2.5 text-right text-white/70 text-[11px]">as of {reportDate}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </Section>

          {/* ── Sales ── */}
          <Section title={`Sales (Delivered Orders) — ${reportDate}`} onOpen={openSales} openLabel="Open Delivered Orders">
            {data.sales.length === 0 ? <NoData msg="No delivered orders for this date." /> : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-gray-50 border-b border-gray-100 text-xs text-gray-500 font-semibold">
                      {['SNo', 'Date', 'Order #', 'Customer', 'Products', 'BAG', 'KG', 'Amount'].map(h => (
                        <th key={h} className="px-4 py-2.5 text-left">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.sales.map((s) => (
                      <tr key={s.sno} className="border-b border-gray-50 hover:bg-gray-50/60">
                        <td className="px-4 py-2.5 text-gray-400">{s.sno}</td>
                        <td className="px-4 py-2.5 whitespace-nowrap">{s.date}</td>
                        <td className="px-4 py-2.5">
                          <button
                            onClick={() => setPreviewOrder(s)}
                            className="font-medium text-navy hover:text-orange hover:underline transition-colors cursor-pointer whitespace-nowrap"
                            title="Click to preview order"
                          >
                            {s.order_number}
                          </button>
                        </td>
                        <td className="px-4 py-2.5">{s.customer}</td>
                        <td className="px-4 py-2.5 text-gray-600 text-xs">{s.products}</td>
                        <td className="px-4 py-2.5 text-right font-semibold">{s.bags > 0 ? fmtN(s.bags) : '—'}</td>
                        <td className="px-4 py-2.5 text-right">{s.kg ? fmtN(s.kg) : '—'}</td>
                        <td className="px-4 py-2.5 text-right font-semibold text-green-700">{fmtPKR(s.total_amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="bg-navy">
                      <td colSpan={5} className="px-4 py-2.5 text-white font-bold text-xs">GRAND TOTAL</td>
                      <td className="px-4 py-2.5 text-right text-white font-bold">{fmtN(s.total_sale_bags)}</td>
                      <td className="px-4 py-2.5 text-right text-white font-bold">{s.total_sale_kg ? fmtN(s.total_sale_kg) : '—'}</td>
                      <td className="px-4 py-2.5 text-right text-white font-bold">{fmtPKR(s.total_sales)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </Section>

          {/* ── Production ── */}
          <Section title={`Production — ${reportDate}`} onOpen={openProduction} openLabel="Open Production">
            {data.production.length === 0 ? <NoData msg="No production for this date." /> : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-gray-50 border-b border-gray-100 text-xs text-gray-500 font-semibold">
                      {['SNo', 'Date', 'Product'].map(h => (
                        <th key={h} className="px-4 py-2.5 text-left">{h}</th>
                      ))}
                      {['BAG', 'KG', 'Total Cost'].map(h => (
                        <th key={h} className="px-4 py-2.5 text-right">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.production.map((p) => (
                      <tr key={p.sno} className="border-b border-gray-50 hover:bg-gray-50/60">
                        <td className="px-4 py-2.5 text-gray-400">{p.sno}</td>
                        <td className="px-4 py-2.5">{p.date}</td>
                        <td className="px-4 py-2.5 font-medium text-navy">{p.product}</td>
                        <td className="px-4 py-2.5 text-right font-semibold">{fmtN(p.bags)}</td>
                        <td className="px-4 py-2.5 text-right">{p.total_kg ? fmtN(p.total_kg) : '—'}</td>
                        <td className="px-4 py-2.5 text-right font-semibold text-navy">{fmtPKR(p.total_cost)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="bg-navy">
                      <td colSpan={3} className="px-4 py-2.5 text-white font-bold text-xs">GRAND TOTAL</td>
                      <td className="px-4 py-2.5 text-right text-white font-bold">{fmtN(s.total_production_bags)}</td>
                      <td className="px-4 py-2.5 text-right text-white font-bold">{s.total_production_kg ? fmtN(s.total_production_kg) : '—'}</td>
                      <td></td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </Section>

          {/* ── Summary ── */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5 mb-5">
            <div className="bg-white rounded-2xl border border-gray-100 shadow-card overflow-hidden">
              <div className="bg-navy px-5 py-3">
                <h3 className="text-white font-bold text-sm uppercase tracking-wide">Cash Summary</h3>
              </div>
              <div className="p-5 space-y-2">
                {[
                  { label: 'Previous Balance', value: fmtPKR(s.previous_cash_balance), normal: true },
                  { label: '+ Total Recovery', value: fmtPKR(s.total_recovery), color: 'text-green-700' },
                  { label: '- Total Expenses', value: fmtPKR(s.total_expenses), color: 'text-red-600' },
                  ...(s.other_movements ? [{ label: '± Other (cheques cleared, direct transfers)', value: `${s.other_movements > 0 ? '+' : '−'} ${fmtPKR(Math.abs(s.other_movements))}`, color: s.other_movements > 0 ? 'text-green-700' : 'text-red-600' }] : []),
                  { label: 'Net Balance', value: fmtPKR(s.net_cash), bold: true },
                  { label: 'In bank & cash accounts', value: fmtPKR(s.accounts_balance ?? 0), small: true },
                  { label: 'With salesmen / drivers (not deposited)', value: fmtPKR(s.field_cash ?? 0), small: true },
                  (() => { const md = s.total_recovery - s.total_sales; return { label: 'Market Difference', value: fmtPKR(Math.abs(md)), bold: true, color: md >= 0 ? 'text-green-700' : 'text-red-600' }; })(),
                ].map((row) => (
                  row.small ? (
                    <div key={row.label} className="flex justify-between items-center pl-4 -mt-1">
                      <span className="text-xs text-gray-400">{row.label}</span>
                      <span className="text-xs text-gray-500">{row.value}</span>
                    </div>
                  ) : (
                  <div key={row.label} className={`flex justify-between items-center py-1 ${row.bold ? 'border-t border-gray-200 pt-2 mt-1' : ''}`}>
                    <span className={`text-sm ${row.bold ? 'font-bold text-navy' : 'text-gray-600'}`}>{row.label}</span>
                    <span className={`text-sm font-semibold ${row.color || (row.bold ? 'text-navy' : 'text-gray-800')}`}>{row.value}</span>
                  </div>
                  )
                ))}
              </div>
            </div>

            <div className="bg-white rounded-2xl border border-gray-100 shadow-card overflow-hidden">
              <div className="bg-navy px-5 py-3">
                <h3 className="text-white font-bold text-sm uppercase tracking-wide">Production & Sales Summary</h3>
              </div>
              <div className="p-5 space-y-2">
                {[
                  { label: 'Total Production BAG', value: fmtN(s.total_production_bags) },
                  { label: 'Total Production KG', value: s.total_production_kg ? fmtN(s.total_production_kg) : '—' },
                  { label: 'Total Sale BAG', value: fmtN(s.total_sale_bags) },
                  { label: 'Total Sale KG', value: s.total_sale_kg ? fmtN(s.total_sale_kg) : '—' },
                  { label: 'Total Sales', value: fmtPKR(s.total_sales), bold: true, color: 'text-green-700' },
                  { label: 'Profit', value: fmtPKR(s.profit), bold: true, color: s.profit >= 0 ? 'text-green-700' : 'text-red-600' },
                ].map((row) => (
                  <div key={row.label} className={`flex justify-between items-center py-1 ${row.bold ? 'border-t border-gray-200 pt-2 mt-1' : ''}`}>
                    <span className={`text-sm ${row.bold ? 'font-bold text-navy' : 'text-gray-600'}`}>{row.label}</span>
                    <span className={`text-sm font-semibold ${row.color || 'text-gray-800'}`}>{row.value}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* ── Bank Detail ── */}
          {data.bank_detail && data.bank_detail.length > 0 && (
            <Section title="Bank Detail" onOpen={openBank} openLabel="Open Bank">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-gray-50 border-b border-gray-100 text-xs text-gray-500 font-semibold">
                      {['Account Name', 'Bank', 'Account #', 'Debit (In)', 'Credit (Out)', 'Balance'].map(h => (
                        <th key={h} className={`px-4 py-2.5 ${['Debit (In)', 'Credit (Out)', 'Balance'].includes(h) ? 'text-right' : 'text-left'}`}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.bank_detail.map((b) => (
                      <tr key={b.id} className="border-b border-gray-50 hover:bg-gray-50/60">
                        <td className="px-4 py-2.5 font-medium text-navy cursor-pointer hover:underline" onClick={() => setPage && setPage('bank')}>{b.account_name}</td>
                        <td className="px-4 py-2.5">{b.bank_name}</td>
                        <td className="px-4 py-2.5 text-gray-500">{b.account_number || '—'}</td>
                        <td className="px-4 py-2.5 text-right font-semibold text-green-700">
                          {b.day_debit ? fmtPKR(b.day_debit) : '—'}
                        </td>
                        <td className="px-4 py-2.5 text-right font-semibold text-red-600">
                          {b.day_credit ? fmtPKR(b.day_credit) : '—'}
                        </td>
                        <td className={`px-4 py-2.5 text-right font-bold ${(b.current_balance ?? 0) >= 0 ? 'text-navy' : 'text-red-600'}`}>
                          {fmtPKR(b.current_balance ?? 0)}
                        </td>
                      </tr>
                    ))}
                    <tr className="bg-navy/5 border-t-2 border-navy/20 font-bold text-sm">
                      <td className="px-4 py-2.5 text-navy font-bold" colSpan={3}>Total</td>
                      <td className="px-4 py-2.5 text-right text-green-700">
                        {fmtPKR(data.bank_detail.reduce((s, b) => s + (b.day_debit || 0), 0))}
                      </td>
                      <td className="px-4 py-2.5 text-right text-red-600">
                        {fmtPKR(data.bank_detail.reduce((s, b) => s + (b.day_credit || 0), 0))}
                      </td>
                      <td className="px-4 py-2.5 text-right text-navy">
                        {fmtPKR(data.bank_detail.reduce((s, b) => s + (b.current_balance ?? 0), 0))}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </Section>
          )}

        </>
      )}

      {/* ── Order Preview Modal ── */}
      {previewOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" onClick={() => setPreviewOrder(null)}>
          <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" />
          <div
            className="relative bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="flex items-center justify-between px-6 py-4 bg-navy text-white flex-shrink-0">
              <div>
                <p className="text-xs text-white/60 uppercase tracking-wide font-semibold">Order Preview</p>
                <p className="text-lg font-bold">{previewOrder.order_number}</p>
              </div>
              <button onClick={() => setPreviewOrder(null)} className="p-1.5 hover:bg-white/10 rounded-lg transition-colors">
                <X size={18} />
              </button>
            </div>

            {/* Meta */}
            <div className="px-6 py-3 bg-gray-50 border-b border-gray-100 flex gap-6 flex-shrink-0">
              <div>
                <p className="text-[10px] text-gray-400 uppercase tracking-wide">Customer</p>
                <p className="text-sm font-semibold text-navy">{previewOrder.customer}</p>
              </div>
              <div>
                <p className="text-[10px] text-gray-400 uppercase tracking-wide">Date</p>
                <p className="text-sm font-semibold text-navy">{previewOrder.date}</p>
              </div>
              <div>
                <p className="text-[10px] text-gray-400 uppercase tracking-wide">Total</p>
                <p className="text-sm font-bold text-green-700">{fmtPKR((previewOrder.order_items || previewOrder.items) ? chargeRows(previewOrder).total : previewOrder.total_amount)}</p>
              </div>
            </div>

            {/* Items */}
            <div className="overflow-y-auto flex-1">
              {previewOrder.items && previewOrder.items.length > 0 ? (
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
                    {previewOrder.items.map((it, i) => (
                      <tr key={i} className={`border-b border-gray-50 ${i % 2 === 1 ? 'bg-gray-50/40' : ''}`}>
                        <td className="px-5 py-3 text-gray-400">{i + 1}</td>
                        <td className="px-5 py-3 font-medium text-navy">{it.product_name}</td>
                        <td className="px-5 py-3 text-gray-500">{it.unit || '—'}</td>
                        <td className="px-5 py-3 text-right font-semibold">{fmtN(it.quantity)}</td>
                        <td className="px-5 py-3 text-right text-gray-600">{fmtPKR(it.unit_price)}</td>
                        <td className="px-5 py-3 text-right font-bold text-green-700">{fmtPKR(it.subtotal)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    {chargeRows(previewOrder).rows.map(([label, amount]) => (
                      <tr key={label} className="border-t border-gray-100">
                        <td colSpan={5} className="px-5 py-2 text-gray-600 text-xs font-medium">{label}</td>
                        <td className="px-5 py-2 text-right text-gray-700 font-semibold">{fmtPKR(amount)}</td>
                      </tr>
                    ))}
                    <tr className="bg-navy">
                      <td colSpan={5} className="px-5 py-3 text-white font-bold text-xs">TOTAL</td>
                      <td className="px-5 py-3 text-right text-white font-bold">{fmtPKR(chargeRows(previewOrder).total)}</td>
                    </tr>
                  </tfoot>
                </table>
              ) : (
                <p className="text-sm text-gray-400 text-center py-8">No item details available.</p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
