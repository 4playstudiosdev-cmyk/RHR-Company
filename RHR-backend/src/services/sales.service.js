// SALES = DELIVERED orders, counted on their order date (falling back to the
// day the order was last updated when no order date is set) — the exact rule
// of the Daily Report's "Sales (Delivered Orders)". The Dashboard cards use this
// too, so the two always show the same number for the same day / period.
const { pgrestGetRaw } = require('../utils/directQuery');

async function deliveredSales({ companyId, from, to }) {
  const cq = companyId ? `&company_id=eq.${companyId}` : '';
  const range = `or=(and(order_date.gte.${from},order_date.lte.${to}),and(order_date.is.null,updated_at.gte.${from}T00:00:00,updated_at.lte.${to}T23:59:59))`;
  const rows = [];
  const PAGE = 1000;
  for (let offset = 0; ; offset += PAGE) {
    const page = await pgrestGetRaw(
      `orders?select=id,order_number,total_amount,order_date,updated_at,customer_id&status=eq.delivered&invoice_deleted_at=is.null${cq}&${range}&order=id.asc&limit=${PAGE}&offset=${offset}`
    );
    rows.push(...(page || []));
    if (!page || page.length < PAGE) break;
  }
  const total = rows.reduce((s, o) => s + (Number(o.total_amount) || 0), 0);
  return { total, count: rows.length, orders: rows };
}

module.exports = { deliveredSales };
