// Keeps a copy of hard-deleted expenses and deposits in deleted_records (phase86) so
// they show in Deleted Items. Archiving never blocks or fails a delete: if the table
// doesn't exist yet, the delete still goes through.
const { pgrestPost, pgrestDelete } = require('../utils/directQuery');

const dayOf = (v) => (v ? String(v).split('T')[0] : null);

function describe(type, row) {
  if (type === 'expense') return [row.category, row.description].filter(Boolean).join(' — ') || 'Expense';
  return ['Deposit', row.deposit_to && `to ${row.deposit_to}`, row.notes].filter(Boolean).join(' · ');
}

async function archiveDeleted(type, rows, { userId = null, reason = null } = {}) {
  const list = (Array.isArray(rows) ? rows : [rows]).filter((r) => r && r.id);
  if (!list.length) return;
  try {
    await pgrestPost('deleted_records', list.map((row) => ({
      company_id: row.company_id || null,
      record_type: type,
      original_id: row.id,
      amount: row.amount != null ? Number(row.amount) : null,
      record_date: dayOf(type === 'expense' ? row.expense_date : (row.closing_date || row.created_at)),
      description: describe(type, row),
      original_data: row,
      reason: reason ? String(reason).slice(0, 300) : null,
      deleted_by: userId || null,
    })));
  } catch (e) {
    console.warn('[deletedRecords] archive skipped:', e.message);
  }
}

// Delete expenses matching `filter` and archive whatever was removed. Returns the deleted rows.
async function deleteExpenses(filter, opts = {}) {
  const deleted = await pgrestDelete('expenses', filter);
  if (deleted?.length) await archiveDeleted('expense', deleted, opts);
  return deleted;
}

module.exports = { archiveDeleted, deleteExpenses };
