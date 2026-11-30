const PDFDocument = require('pdfkit');
const path        = require('path');

const LOGO_PATH = path.join(__dirname, '../assets/rhr-logo.jpeg'); // src/assets — the old '../../assets' path did not exist, so PDFs had no logo

// "SUK-2026-00039" -> "SUK-39" (city prefix + order number, no year, no leading zeros)
const ORDER_NUMBER_RE = /([A-Z]{2,5})-\d{4}-(\d+)/;
function shortOrderNo(text) {
  const m = String(text || '').match(ORDER_NUMBER_RE);
  return m ? `${m[1]}-${Number(m[2])}` : '';
}

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const fmtNum = (n) => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
const fmtBal = (n) => `${fmtNum(Math.abs(n))} ${n < 0 ? 'Cr' : 'Dr'}`;
const fmtDate = (ts) => {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const k = new Date(d.getTime() + 5 * 3600e3); // Pakistan date
  return `${String(k.getUTCDate()).padStart(2, '0')}-${String(k.getUTCMonth() + 1).padStart(2, '0')}-${k.getUTCFullYear()}`;
};

// Turns ledger entries into statement rows, Excel style:
//   # | Date | V-No | Narration | Rate | Bag | Kg | Debit | Credit | Balance
// An order becomes one row PER PRODUCT (V-No "SUK-39", narration = product,
// its rate, bags or kg, and that product's amount as debit), plus a row for
// sales tax / conveyance when the order has them, so the rows add up to exactly
// what the ledger billed. Payments stay one row each with "-" in Rate/Bag/Kg.
// `itemsByOrderId[orderId] = [{ product_name, quantity, unit_price, subtotal, unit }]`
// `orderInfo[orderId] = { order_number, invoice_with_tax, invoice_conveyance }`
// V-No for a payment line: CP = cash received, VP = vendor transfer (customer paid
// our vendor). Uses the payment's own type; old unlinked lines go by their text.
// `paymentTypes[recoveryId] = payment_type` ('cash' | 'vendor_transfer' | 'bank' | ...)
function paymentVno(e, paymentTypes = {}) {
  if (e.entry_type !== 'credit') return '-';
  if (/ — paid to /i.test(e.description || '')) return 'VP'; // customer's cheque passed on to a vendor
  const t = e.reference_id ? paymentTypes[e.reference_id] : null;
  if (t === 'vendor_transfer') return 'VP';
  if (t === 'cash') return 'CP';
  if (t === 'bank' || t === 'online') return 'BP';
  if (t) return '-';
  const d = String(e.description || '');
  if (/vendor transfer/i.test(d)) return 'VP';
  if (/bank transfer|easypaisa|jazzcash|online payment/i.test(d)) return 'BP';
  if (/^cash\b|cash payment|cash received|cash collected/i.test(d)) return 'CP';
  return '-';
}

function buildStatementRows(entries, { itemsByOrderId = {}, orderInfo = {}, broughtForward = null, paymentTypes = {} } = {}) {
  const rows = [];
  if (broughtForward != null) {
    rows.push({ date: '', vno: 'B/F', narration: 'Opening Balance (brought forward)', rate: '-', bag: '-', kg: '-', debit: broughtForward > 0 ? broughtForward : 0, credit: broughtForward < 0 ? -broughtForward : 0, balance: broughtForward });
  }
  for (const e of entries) {
    const amt = r2(e.amount);
    const before = r2(Number(e.running_balance) - (e.entry_type === 'debit' ? amt : -amt));
    const date = fmtDate(e.created_at);

    if (e.reference_type === 'opening_balance') {
      rows.push({ date, vno: 'OP', narration: 'Opening Balance', rate: '-', bag: '-', kg: '-', debit: e.entry_type === 'debit' ? amt : 0, credit: e.entry_type === 'credit' ? amt : 0, balance: r2(e.running_balance) });
      continue;
    }

    const items = e.reference_type === 'order' ? (itemsByOrderId[e.reference_id] || []) : [];
    if (e.reference_type === 'order' && e.entry_type === 'debit' && items.length) {
      const info = orderInfo[e.reference_id] || {};
      const vno = shortOrderNo(info.order_number || e.description) || '-';
      let bal = before, used = 0;
      for (const it of items) {
        const sub = r2(it.subtotal != null ? it.subtotal : Number(it.quantity) * Number(it.unit_price));
        const unit = String(it.unit || '').toLowerCase();
        const isKg = unit === 'kg';
        const qty = fmtNum(it.quantity);
        bal = r2(bal + sub); used = r2(used + sub);
        rows.push({
          date, vno, narration: it.product_name || 'Product',
          rate: fmtNum(it.unit_price),
          bag: isKg ? '-' : (unit && unit !== 'bag' ? `${qty} ${unit}` : qty),
          kg: isKg ? qty : '-',
          debit: sub, credit: 0, balance: bal,
        });
      }
      // tax / conveyance / anything else the order line billed on top of the products
      let rest = r2(amt - used);
      const extras = [];
      const conv = r2(info.invoice_conveyance);
      if (conv > 0 && rest >= conv - 0.01) { extras.push(['Conveyance Charge', conv]); rest = r2(rest - conv); }
      if (Math.abs(rest) > 0.009) extras.push([info.invoice_with_tax ? 'Sales Tax (18%)' : 'Adjustment', rest]);
      for (const [label, v] of extras) {
        bal = r2(bal + v);
        rows.push({ date, vno, narration: label, rate: '-', bag: '-', kg: '-', debit: v > 0 ? v : 0, credit: v < 0 ? -v : 0, balance: bal });
      }
      continue;
    }

    rows.push({
      date,
      vno: e.reference_type === 'order' ? (shortOrderNo(e.description) || '-') : paymentVno(e, paymentTypes),
      narration: e.description || '-',
      rate: '-', bag: '-', kg: '-',
      debit: e.entry_type === 'debit' ? amt : 0,
      credit: e.entry_type === 'credit' ? amt : 0,
      balance: r2(e.running_balance),
    });
  }
  return rows.map((r, i) => ({ sno: i + 1, ...r }));
}

// Same rows as an Excel sheet (numbers stay numbers so the sheet can add them).
function statementRowsForExcel(rows) {
  return rows.map((r) => ({
    '#': r.sno,
    Date: r.date,
    'V-No': r.vno,
    Narration: r.narration,
    Rate: r.rate === '-' ? '-' : Number(String(r.rate).replace(/,/g, '')),
    Bag: r.bag,
    Kg: r.kg,
    Debit: r.debit || 0,
    Credit: r.credit || 0,
    Balance: fmtBal(r.balance),
  }));
}

async function buildStatementPDF({ customer, company, rows, fromDate, toDate, currentBalance }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks = [];
    doc.on('data',  chunk => chunks.push(chunk));
    doc.on('end',   ()    => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const W         = 595;
    const M         = 40;
    const DARK_BLUE = '#1B2E6B';
    const ORANGE    = '#E8841A';
    const GRAY      = '#666666';
    const BLACK     = '#000000';
    const GRID      = '#555555';
    const HEAD_BG   = '#D9D9D9';

    // ── HEADER — same branded layout as the order invoice
    try { doc.image(LOGO_PATH, M, 8, { width: 46, height: 46 }); } catch (e) {}
    const textX = M + 56;
    doc.fillColor(BLACK).font('Helvetica-Bold').fontSize(18).text('RHR & COMPANY', textX, 10);
    doc.fillColor(ORANGE).font('Helvetica-Bold').fontSize(8).text('THE SIGN OF QUALITY', textX, 29);
    doc.fillColor(GRAY).font('Helvetica').fontSize(6.5)
       .text('Manufacturer of: Tile Bond, Tile Grout, Readymix Plaster, Dry Wall Putty & Water Proofing Patlo', textX, 39, { width: 300 });

    doc.fillColor(BLACK).font('Helvetica-Bold').fontSize(16).text('LEDGER STATEMENT', 370, 12, { width: 185, align: 'right' });
    doc.fillColor(GRAY).font('Helvetica').fontSize(8).text('Print Date: ' + fmtDate(new Date()), 370, 32, { width: 185, align: 'right' });
    doc.text('Print Time: ' + new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Karachi' }), 370, 43, { width: 185, align: 'right' });

    doc.moveTo(M, 58).lineTo(W - M, 58).strokeColor(ORANGE).lineWidth(1.5).stroke();

    // ── CUSTOMER INFO ──
    let y = 68;
    doc.fillColor(BLACK).font('Helvetica-Bold').fontSize(12).text(customer?.shop_name || customer?.full_name || 'Customer', M, y);
    y += 16;
    if (customer?.shop_name && customer?.full_name) {
      doc.fillColor(GRAY).font('Helvetica').fontSize(8.5).text('Contact: ' + customer.full_name, M, y); y += 13;
    }
    if (customer?.shop_address) {
      doc.fillColor(GRAY).font('Helvetica').fontSize(8.5).text(customer.shop_address, M, y, { width: 280 }); y += 13;
    }
    doc.fillColor(BLACK).font('Helvetica-Bold').fontSize(9).text('Phone : ' + (customer?.phone || '—'), M, y);

    const periodLabel = (fromDate || toDate) ? `${fromDate || 'Start'} to ${toDate || 'Today'}` : 'All Time';
    doc.fillColor(GRAY).font('Helvetica').fontSize(8).text('Period:', W - M - 200, 68, { width: 200, align: 'right' });
    doc.fillColor(BLACK).font('Helvetica-Bold').fontSize(9).text(periodLabel, W - M - 200, 80, { width: 200, align: 'right' });
    if (company?.name) doc.fillColor(GRAY).font('Helvetica').fontSize(8).text(company.name, W - M - 200, 94, { width: 200, align: 'right' });

    // ── TABLE (Excel-style grid) ──
    const cols = [
      { key: 'sno',       label: '#',         w: 18,  align: 'center' },
      { key: 'date',      label: 'Date',      w: 50,  align: 'center' },
      { key: 'vno',       label: 'V-No',      w: 44,  align: 'left' },
      { key: 'narration', label: 'Narration', w: 134, align: 'left' },
      { key: 'rate',      label: 'Rate',      w: 38,  align: 'right' },
      { key: 'bag',       label: 'Bag',       w: 38,  align: 'right' },
      { key: 'kg',        label: 'Kg',        w: 36,  align: 'right' },
      { key: 'debit',     label: 'Debit',     w: 52,  align: 'right' },
      { key: 'credit',    label: 'Credit',    w: 48,  align: 'right' },
      { key: 'balance',   label: 'Balance',   w: 57,  align: 'right' },
    ];
    let x = M; cols.forEach((c) => { c.x = x; x += c.w; });
    const tableW = x - M;
    const PAD = 3;
    const FONT = 7.5;

    const cellText = (r, c) => {
      if (c.key === 'debit' || c.key === 'credit') return fmtNum(r[c.key]);
      if (c.key === 'balance') return fmtBal(r.balance);
      return String(r[c.key] ?? '');
    };
    const drawGridRow = (atY, h, fill) => {
      if (fill) doc.rect(M, atY, tableW, h).fill(fill);
      doc.lineWidth(0.5).strokeColor(GRID);
      doc.rect(M, atY, tableW, h).stroke();
      cols.forEach((c, i) => { if (i) doc.moveTo(c.x, atY).lineTo(c.x, atY + h).stroke(); });
    };
    const drawHead = (atY) => {
      drawGridRow(atY, 18, HEAD_BG);
      doc.fillColor(BLACK).font('Helvetica-Bold').fontSize(8);
      cols.forEach((c) => doc.text(c.label, c.x + PAD, atY + 5, { width: c.w - PAD * 2, align: 'center' }));
      return atY + 18;
    };

    let rowY = drawHead(y + 22);
    const pageBottom = 790;
    for (const r of rows) {
      doc.font('Helvetica').fontSize(FONT);
      const narrH = doc.heightOfString(r.narration || '', { width: cols[3].w - PAD * 2 });
      const vnoH = doc.heightOfString(r.vno || '', { width: cols[2].w - PAD * 2 });
      const h = Math.max(16, Math.ceil(Math.max(narrH, vnoH) + 8));
      if (rowY + h > pageBottom) { doc.addPage(); rowY = drawHead(40); }
      drawGridRow(rowY, h, null);
      cols.forEach((c) => {
        const bold = c.key === 'balance';
        const color = c.key === 'debit' && r.debit ? '#000000' : c.key === 'credit' && r.credit ? '#000000' : BLACK;
        doc.fillColor(color).font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(FONT)
           .text(cellText(r, c), c.x + PAD, rowY + 4, { width: c.w - PAD * 2, align: c.align });
      });
      rowY += h;
    }

    // ── TOTALS row + closing balance ──
    const totDebit = rows.reduce((s, r) => s + Number(r.debit || 0), 0);
    const totCredit = rows.reduce((s, r) => s + Number(r.credit || 0), 0);
    if (rowY + 18 > pageBottom) { doc.addPage(); rowY = 40; }
    drawGridRow(rowY, 18, HEAD_BG);
    doc.fillColor(BLACK).font('Helvetica-Bold').fontSize(FONT);
    doc.text('TOTAL', cols[3].x + PAD, rowY + 5, { width: cols[3].w - PAD * 2 });
    doc.text(fmtNum(totDebit), cols[7].x + PAD, rowY + 5, { width: cols[7].w - PAD * 2, align: 'right' });
    doc.text(fmtNum(totCredit), cols[8].x + PAD, rowY + 5, { width: cols[8].w - PAD * 2, align: 'right' });
    doc.text(fmtBal(currentBalance), cols[9].x + PAD, rowY + 5, { width: cols[9].w - PAD * 2, align: 'right' });
    rowY += 28;

    if (rowY + 26 > pageBottom) { doc.addPage(); rowY = 45; }
    const boxX = cols[4].x, boxW = tableW - (cols[4].x - M); // wide enough that the label and amount never overlap
    doc.rect(boxX, rowY, boxW, 24).fill(DARK_BLUE);
    doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(8.5).text('CLOSING BALANCE', boxX + 6, rowY + 8);
    doc.fillColor(ORANGE).font('Helvetica-Bold').fontSize(10)
       .text(`PKR ${fmtBal(currentBalance)}`, boxX, rowY + 7, { width: boxW - 6, align: 'right' });

    // ── SIGNATURES ──
    let signY = rowY + 55;
    if (signY > pageBottom) { doc.addPage(); signY = 80; }
    doc.moveTo(M, signY).lineTo(M + 150, signY).strokeColor('#AAAAAA').lineWidth(0.5).stroke();
    doc.fillColor(GRAY).font('Helvetica').fontSize(8.5).text('Manager Signature', M, signY + 5);
    doc.moveTo(W - M - 150, signY).lineTo(W - M, signY).strokeColor('#AAAAAA').lineWidth(0.5).stroke();
    doc.fillColor(GRAY).font('Helvetica').fontSize(8.5).text('Customer Signature', W - M - 150, signY + 5);

    doc.end();
  });
}

module.exports = { buildStatementPDF, buildStatementRows, statementRowsForExcel, shortOrderNo };
