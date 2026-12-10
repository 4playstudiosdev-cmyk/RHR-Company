const https = require('https');
const { supabaseAdmin } = require('../config/supabase');
const { success, error } = require('../utils/response');
const { getCached, setCached, invalidate } = require('../utils/simpleCache');
const { pgrestGet, pgrestPost, pgrestPatch } = require('../utils/directQuery');
const { resolveCompanyId } = require('../utils/companyScope');
const { convertQuantity } = require('../utils/unitConversion');

const CACHE_TTL_MS = 60000;

// GET /api/v1/production/materials
const getMaterials = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const cacheKey = `materials:${companyId || 'all'}`;
    const cached = getCached(cacheKey);
    if (cached) return success(res, cached);

    // Proved via a raw-https diagnostic that supabase-js's own HTTP client
    // was silently returning an empty body for this exact query on
    // Railway (status 200, correct headers, empty array) while an
    // identical raw https request, at the same moment, always returned
    // the correct 16 rows — see src/utils/directQuery.js for the full
    // writeup. Routed through that instead of supabase-js here.
    const params = { select: '*', order: 'name.asc', is_active: 'eq.true' };
    if (companyId) params.company_id = `eq.${companyId}`;
    let data;
    try {
      data = await pgrestGet('raw_materials', params);
    } catch (e) {
      // is_active is a phase17 migration — if it hasn't been run yet,
      // PostgREST 400s on the unknown filter column. Fall back to the
      // unfiltered query so the list still works (just without
      // soft-delete filtering) instead of breaking outright.
      const { is_active, ...fallbackParams } = params;
      data = await pgrestGet('raw_materials', fallbackParams);
    }

    // Attach each material's purchase/production unit figures (if a
    // conversion rule is configured) directly on the list response —
    // stock itself always stays in raw_materials.unit (the base unit);
    // these are just read-only, computed display conveniences so a
    // consumer doesn't have to separately fetch and merge
    // /production/unit-conversions to show "500 kg (20 bags, 500,000 gm)".
    let enriched = data;
    if (data && data.length > 0) {
      try {
        const ids = data.map((m) => m.id);
        const conversions = await pgrestGet('unit_conversions', {
          select: '*',
          raw_material_id: `in.(${ids.join(',')})`,
        });
        const byMaterial = Object.fromEntries((conversions || []).map((c) => [c.raw_material_id, c]));
        enriched = data.map((m) => {
          const c = byMaterial[m.id];
          if (!c || !c.bag_weight) return m;
          const stockInProductionUnits = convertQuantity(Number(m.stock), m.unit, c.consumption_unit);
          return {
            ...m,
            purchase_unit: c.purchase_unit,
            stock_in_purchase_units: Number((Number(m.stock) / Number(c.bag_weight)).toFixed(3)),
            production_unit: c.consumption_unit,
            stock_in_production_units: stockInProductionUnits === null ? null : Number(stockInProductionUnits.toFixed(3)),
          };
        });
      } catch (e) { /* unit_conversions is a phase35 addition — ignore until it's run */ }
    }

    if (enriched && enriched.length > 0) setCached(cacheKey, enriched, CACHE_TTL_MS);
    return success(res, enriched);
  } catch (err) { return error(res, err.message); }
};

// GET /api/v1/production/materials/deleted — soft-deleted materials
// (is_active: false, set by deleteMaterial below), for the Deleted Items
// audit page. Real history/recipes that reference a deleted material's id
// are kept intact (see deleteMaterial's comment), so this is just
// surfacing what was already happening silently.
const getDeletedMaterials = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const params = { select: '*', order: 'name.asc', is_active: 'eq.false' };
    if (companyId) params.company_id = `eq.${companyId}`;
    const data = await pgrestGet('raw_materials', params);
    return success(res, data);
  } catch (err) { return error(res, err.message); }
};

// POST /api/v1/production/materials
// Routed through the raw-https bypass (see utils/directQuery.js) — this
// write path was still on plain supabase-js, the exact pattern that's
// intermittently thrown a spurious empty-result/RLS error on Railway for
// this same table's reads (already fixed in getMaterials above) and
// writes elsewhere in the codebase.
const pkToday = () => new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);
// Stock-history line for a raw material whose stock was already changed. Never fails the caller.
async function logRawStock({ materialId, companyId, quantity, note, date = null, userId = null }) {
  if (!Number(quantity)) return;
  try {
    await pgrestPost('raw_material_stock_logs', { material_id: materialId, company_id: companyId, quantity: Number(quantity), note, logged_date: date || pkToday(), created_by: userId });
  } catch (e) { console.error('raw_material_stock_logs write failed:', e.message); }
}

const createMaterial = async (req, res) => {
  try {
    const { name, category, unit, stock, min_level, cost_per_unit } = req.body;
    if (!name || !category || !unit)
      return error(res, 'name, category, unit are required', 400);

    // super_admin adding a material from a branch-scoped screen (e.g. the
    // Recipes city picker) targets that branch; everyone else: their own.
    const row = {
      company_id: req.user.role === 'super_admin' && req.body.company_id ? req.body.company_id : req.user.company_id,
      name,
      category,
      unit,
      stock:     Number(stock) || 0,
      min_level: Number(min_level) || 0
    };

    let data;
    try {
      // cost_per_unit is a phase36 addition — fall back to the plain
      // insert if that migration hasn't run yet on this environment.
      [data] = await pgrestPost('raw_materials', { ...row, cost_per_unit: Number(cost_per_unit) || 0 });
    } catch (e) {
      [data] = await pgrestPost('raw_materials', row);
    }

    if (row.stock && data?.id) await logRawStock({ materialId: data.id, companyId: row.company_id, quantity: row.stock, note: 'Opening stock (material created)', userId: req.user.id });

    invalidate('materials:');
    return success(res, data, 'Material added', 201);
  } catch (err) { return error(res, err.message); }
};

// PATCH /api/v1/production/materials/:id — edit name/category/unit/stock/min_level
const updateMaterial = async (req, res) => {
  try {
    const { name, category, unit, stock, min_level, cost_per_unit } = req.body;
    const filter = { id: `eq.${req.params.id}` };
    if (req.user.role !== 'super_admin') filter.company_id = `eq.${req.user.company_id}`;

    const body = {
      name,
      category,
      unit,
      stock:     stock !== undefined ? Number(stock) : undefined,
      min_level: min_level !== undefined ? Number(min_level) : undefined
    };

    // stock typed in the edit form is recorded as the difference, so the stock history still adds up
    const before = stock !== undefined ? (await pgrestGet('raw_materials', { select: 'id,stock,company_id', ...filter }))?.[0] : null;

    let data;
    try {
      // cost_per_unit is a phase36 addition — fall back to the plain
      // patch if that migration hasn't run yet on this environment.
      data = await pgrestPatch('raw_materials', filter, {
        ...body,
        cost_per_unit: cost_per_unit !== undefined ? Number(cost_per_unit) : undefined,
      });
    } catch (e) {
      data = await pgrestPatch('raw_materials', filter, body);
    }
    if (!data?.[0]) return error(res, 'Material not found or access denied', 404);
    if (before && Number(stock) !== Number(before.stock)) {
      await logRawStock({ materialId: before.id, companyId: before.company_id, quantity: Number(stock) - Number(before.stock), note: `Stock changed from material edit (${Number(before.stock).toLocaleString()} → ${Number(stock).toLocaleString()})`, userId: req.user.id });
    }

    invalidate('materials:');
    return success(res, data[0], 'Material updated');
  } catch (err) { return error(res, err.message); }
};

// DELETE /api/v1/production/materials/:id — soft delete (is_active:
// false), not a hard DELETE FROM. Real recipes (production_bom_items)
// and stock history (raw_material_stock_logs) reference this row by id
// — a hard delete would either violate those FKs or, if cascaded,
// silently destroy that history. Needs sql/phase17 run first.
const deleteMaterial = async (req, res) => {
  try {
    const filter = { id: `eq.${req.params.id}` };
    if (req.user.role !== 'super_admin') filter.company_id = `eq.${req.user.company_id}`;

    const data = await pgrestPatch('raw_materials', filter, { is_active: false });
    if (!data?.[0]) return error(res, 'Material not found or access denied', 404);

    invalidate('materials:');
    return success(res, { deleted: true }, 'Material deleted');
  } catch (err) { return error(res, err.message); }
};

// PATCH /api/v1/production/materials/:id/stock
// Routed through the pgrestGet/pgrestPatch/pgrestPost raw-https bypass
// (see utils/directQuery.js) — this was still on plain supabase-js, the
// same documented Railway flakiness that's hit every other write in this
// file; the find step silently returning no row is exactly what produces
// a "Material not found" error for a material that genuinely exists.
const addStock = async (req, res) => {
  try {
    const { quantity, date, note } = req.body;
    if (!quantity || Number(quantity) <= 0)
      return error(res, 'quantity must be a positive number', 400);

    const materials = await pgrestGet('raw_materials', {
      select: '*',
      id: `eq.${req.params.id}`,
      company_id: `eq.${req.user.company_id}`,
    });
    const material = materials?.[0];
    if (!material) return error(res, 'Material not found', 404);

    // If this material has a purchase-vs-stock unit rule configured (Unit
    // Conversion tab — e.g. "1 bag = 25 kg", stock tracked in gm), the
    // quantity entered here is a count of purchase_unit (bags), not
    // material.unit directly — convert it to the stock's own unit before
    // adding, instead of adding the raw bag count onto a gram figure.
    const { delta, note: convertedNote } = await resolveStockDelta(material, Number(quantity));

    const updated = await pgrestPatch('raw_materials', { id: `eq.${req.params.id}` }, {
      stock: Number(material.stock) + delta,
    });
    if (!updated?.[0]) return error(res, 'Material not found', 404);

    await pgrestPost('raw_material_stock_logs', {
      material_id: req.params.id,
      company_id:  req.user.company_id,
      quantity:    delta,
      note:        [note, convertedNote].filter(Boolean).join(' — ') || null,
      logged_date: date || pkToday(),
      created_by:  req.user.id
    });

    invalidate(`materials:${req.user.company_id}`);
    return success(res, updated[0], 'Stock updated');
  } catch (err) { return error(res, err.message); }
};

// Shared by addStock and purchaseMaterials below — looks up this
// material's unit_conversions row (if any) and converts a purchase_unit
// count (e.g. "20" meaning 20 bags) into the material's own stock unit
// (e.g. gm). Materials with no conversion rule configured are unaffected
// — the quantity is assumed to already be in the material's unit, exactly
// as before this feature existed.
async function resolveStockDelta(material, enteredQty) {
  let conversion;
  try {
    const rows = await pgrestGet('unit_conversions', {
      select: '*',
      raw_material_id: `eq.${material.id}`,
    });
    conversion = rows?.[0];
  } catch (e) { /* unit_conversions is a phase35 addition — ignore until it's run */ }

  if (!conversion || !conversion.bag_weight) {
    return { delta: enteredQty, note: null, purchaseUnit: material.unit };
  }

  const weightInBagUnit = enteredQty * Number(conversion.bag_weight);
  const converted = convertQuantity(weightInBagUnit, conversion.bag_weight_unit, material.unit);

  if (converted === null) {
    // bag_weight_unit and material.unit aren't a known matching family
    // (e.g. "piece" vs "kg") — can't safely convert, so fall back to
    // treating bag_weight_unit's number as already being in material.unit
    // rather than silently applying a wrong ratio.
    return {
      delta: weightInBagUnit,
      note: `${enteredQty} ${conversion.purchase_unit} × ${conversion.bag_weight} ${conversion.bag_weight_unit}/${conversion.purchase_unit}`,
      purchaseUnit: conversion.purchase_unit,
    };
  }

  return {
    delta: converted,
    note: `${enteredQty} ${conversion.purchase_unit} × ${conversion.bag_weight} ${conversion.bag_weight_unit}/${conversion.purchase_unit} = ${converted.toLocaleString()} ${material.unit}`,
    purchaseUnit: conversion.purchase_unit,
  };
}

// POST /api/v1/production/materials/purchase — bulk stock-in from a
// supplier purchase: adds to stock and writes one raw_material_stock_logs
// row per material (same audit trail as addStock above), all in one call
// so the frontend can turn the result into a single purchase invoice PDF.
// Written against the raw-https bypass from the start rather than plain
// supabaseAdmin — see addStock above and utils/directQuery.js for why.
const purchaseMaterials = async (req, res) => {
  try {
    const { items, supplier_name, purchase_date } = req.body;
    if (!Array.isArray(items) || !items.length)
      return error(res, 'No items provided', 400);

    for (const item of items) {
      if (!item.raw_material_id || !item.qty || Number(item.qty) <= 0 ||
          item.price_per_unit === undefined || item.price_per_unit === '' || Number(item.price_per_unit) < 0)
        return error(res, 'Each item needs a material, a positive quantity, and a price per unit', 400);
    }

    const purchaseDate = purchase_date || new Date().toISOString().split('T')[0];
    const purchaseId = require('crypto').randomUUID();
    const results = [];
    let purchaseCompanyId = null;

    for (const item of items) {
      const matRows = await pgrestGet('raw_materials', {
        select: 'id,name,unit,stock,company_id',
        id: `eq.${item.raw_material_id}`,
      });
      const mat = matRows?.[0];
      if (!mat) continue;
      if (req.user.role !== 'super_admin' && mat.company_id !== req.user.company_id) continue;
      purchaseCompanyId = purchaseCompanyId || mat.company_id;

      const qty = Number(item.qty);
      const pricePerUnit = Number(item.price_per_unit);

      // Same purchase-unit → stock-unit conversion as addStock above —
      // qty here is a bag count when this material has a conversion rule
      // configured, not a direct amount in mat.unit.
      const { delta, note: convertedNote, purchaseUnit } = await resolveStockDelta(mat, qty);

      await pgrestPatch('raw_materials', { id: `eq.${item.raw_material_id}` }, { stock: Number(mat.stock) + delta });
      mat.stock = Number(mat.stock) + delta; // keep running total correct if this material repeats in the same purchase

      const noteParts = [
        `Purchased${supplier_name ? ' from ' + supplier_name : ''} @ PKR ${pricePerUnit}/unit`,
        convertedNote,
      ].filter(Boolean);
      const logRow = {
        material_id: item.raw_material_id,
        company_id:  mat.company_id,
        quantity:    delta,
        note:        noteParts.join(' — '),
        logged_date: purchaseDate,
        created_by:  req.user.id,
      };
      try {
        // purchase_id/supplier_name/price_per_unit are a phase18 addition
        // (needed for the Purchase Report to group items back into one
        // purchase and total them) — fall back to the plain log row if
        // that migration hasn't run yet, so purchasing still works.
        await pgrestPost('raw_material_stock_logs', {
          ...logRow,
          purchase_id: purchaseId,
          supplier_name: supplier_name || null,
          price_per_unit: pricePerUnit,
        });
      } catch (e) {
        await pgrestPost('raw_material_stock_logs', logRow);
      }

      results.push({
        raw_material_id: item.raw_material_id,
        name: mat.name,
        unit: purchaseUnit,
        qty,
        stock_added: delta,
        stock_unit: mat.unit,
        price_per_unit: pricePerUnit,
        total: qty * pricePerUnit,
      });
    }

    if (!results.length) return error(res, 'No valid materials found for this purchase', 400);

    // A freely-typed supplier name lands in the suppliers list
    // automatically — non-fatal if suppliers isn't migrated yet or the
    // lookup fails, since the purchase itself already succeeded.
    if (supplier_name && purchaseCompanyId) {
      try {
        const supplier = await require('./suppliers.controller').findOrCreateSupplier(purchaseCompanyId, supplier_name);
        // Auto-post a debit to the supplier ledger for this purchase total
        if (supplier?.id) {
          const grandTotal = results.reduce((sum, r) => sum + r.total, 0);
          try {
            const last = await pgrestGet('supplier_ledger_entries', {
              select: 'running_balance',
              supplier_id: `eq.${supplier.id}`,
              order: 'created_at.desc',
              limit: '1',
            });
            const prevBalance = Number(last?.[0]?.running_balance) || 0;
            const itemsDesc = results.map((r) => `${r.name} ×${r.qty} ${r.unit}`).join(', ');
            await pgrestPost('supplier_ledger_entries', {
              company_id:      purchaseCompanyId,
              supplier_id:     supplier.id,
              entry_type:      'debit',
              amount:          grandTotal,
              running_balance: prevBalance + grandTotal,
              description:     `Purchase ${purchaseDate} — ${itemsDesc}`,
              reference_type:  'purchase',
              created_by:      req.user.id,
              created_at:      new Date(purchaseDate + 'T00:00:00').toISOString(),
            });
            // Recalc so backdated entries don't break the running_balance chain
            try {
              const { recalcSupplierLedger } = require('../services/orderLedger.service');
              await recalcSupplierLedger(supplier.id);
            } catch (_) {}
          } catch (ledgerErr) { /* phase77_supplier_ledger.sql not run yet — ignore */ }
        }
      } catch (e) { /* suppliers is a phase21 addition — ignore until it's run */ }
    }

    invalidate('materials:');

    return success(res, {
      purchase_id: purchaseId,
      items: results,
      grand_total: results.reduce((sum, r) => sum + r.total, 0),
      supplier_name: supplier_name || null,
      purchase_date: purchaseDate,
    }, 'Purchase recorded — stock updated', 201);
  } catch (err) { return error(res, err.message); }
};

// Calls Claude directly over raw https (same style as the PostgREST
// bypass in utils/directQuery.js) rather than pulling in an SDK for one
// endpoint. Requires ANTHROPIC_API_KEY in the environment — get one from
// console.anthropic.com and set it on the Railway service; until then
// this endpoint returns a clear error instead of a stack trace.
const EXTRACTION_PROMPT = `Extract every line item from this purchase invoice image. Return ONLY a JSON array, no other text and no markdown code fences, in this exact shape:
[{"name": "Gray Cement", "quantity": 50, "unit": "Kg", "price_per_unit": 28}]
If a quantity, unit or price isn't legible, make a reasonable estimate rather than omitting the item. Do not include a "total" field.`;

function callAnthropicVision(base64, mediaType) {
  return new Promise((resolve, reject) => {
    if (!process.env.ANTHROPIC_API_KEY) {
      return reject(new Error('ANTHROPIC_API_KEY is not configured on the server — invoice scanning is unavailable until it is set'));
    }
    const payload = JSON.stringify({
      model: 'claude-sonnet-5',
      max_tokens: 1024,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
          { type: 'text', text: EXTRACTION_PROMPT }
        ]
      }]
    });
    const req = https.request('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`Anthropic API ${res.statusCode}: ${body.slice(0, 300)}`));
        }
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error('Anthropic API returned a non-JSON body')); }
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => { req.destroy(); reject(new Error('Anthropic API request timed out')); });
    req.write(payload);
    req.end();
  });
}

// POST /api/v1/production/materials/ocr-extract — Feature 2's invoice
// upload step. Takes a base64 invoice image, asks Claude to read its line
// items, then matches each extracted name against this branch's real raw
// materials (substring match, case-insensitive) so the frontend's
// editable table can pre-fill a dropdown instead of the admin matching
// every row by hand.
const extractInvoiceItems = async (req, res) => {
  try {
    const { image_base64, media_type } = req.body;
    if (!image_base64) return error(res, 'image_base64 is required', 400);

    const apiRes = await callAnthropicVision(image_base64, media_type || 'image/jpeg');
    const rawText = apiRes.content?.[0]?.text || '';
    const jsonMatch = rawText.match(/\[[\s\S]*\]/);
    if (!jsonMatch) return error(res, 'Could not find item data in the invoice image — try adding items manually', 422);

    let items;
    try {
      items = JSON.parse(jsonMatch[0]);
    } catch (e) {
      return error(res, 'Could not parse the extracted invoice data — try adding items manually', 422);
    }

    const materials = await pgrestGet('raw_materials', {
      select: 'id,name,unit',
      company_id: `eq.${req.user.company_id}`,
      is_active: 'eq.true',
    }).catch(() => []);

    const matched = items.map((item) => {
      const nameLower = String(item.name || '').toLowerCase();
      const match = materials.find((m) =>
        nameLower && (m.name.toLowerCase().includes(nameLower) || nameLower.includes(m.name.toLowerCase()))
      );
      return {
        name: item.name || 'Unknown',
        quantity: Number(item.quantity) || 0,
        unit: item.unit || match?.unit || '',
        price_per_unit: Number(item.price_per_unit) || 0,
        raw_material_id: match?.id || '',
      };
    });

    return success(res, { items: matched });
  } catch (err) { return error(res, err.message, 502); }
};

// GET /api/v1/production/materials/stock-report — from the stock history
// (raw_material_stock_logs): Opening (before `from`) + In − Out = Closing.
// In  = purchases (supplier), stock added / opening / edits, returns.
// Out = used in production, removals.
const rawLogKind = (l) => {
  const q = Number(l.quantity); const n = String(l.note || '');
  if (q < 0) return /Used in production|production order|correction/i.test(n) ? 'out_production' : 'out_other';
  if (l.supplier_name || /^Purchased/i.test(n)) return 'in_purchase';
  if (/^Returned/i.test(n) || /Reverted production/i.test(n)) return 'in_returned';
  return 'in_added';
};
async function fetchRawLogs(filter) {
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await pgrestGet('raw_material_stock_logs', { select: 'id,material_id,quantity,note,supplier_name,price_per_unit,logged_date,created_at', ...filter, order: 'logged_date.asc,created_at.asc', limit: '1000', offset: String(offset) });
    rows.push(...(page || []));
    if (!page || page.length < 1000) break;
  }
  return rows;
}

const getStockReport = async (req, res) => {
  try {
    const { from, to } = req.query;
    const companyId = resolveCompanyId(req);
    if (!companyId) return error(res, 'company_id is required', 400);
    const [materials, logs] = await Promise.all([
      pgrestGet('raw_materials', { select: 'id,name,category,unit,stock,min_level,is_active', company_id: `eq.${companyId}`, order: 'name.asc' }),
      fetchRawLogs({ company_id: `eq.${companyId}`, ...(to ? { logged_date: `lte.${to}` } : {}) }),
    ]);
    const by = {};
    for (const l of logs) {
      const r = (by[l.material_id] = by[l.material_id] || { opening: 0, in_purchase: 0, in_added: 0, in_returned: 0, out_production: 0, out_other: 0 });
      const q = Number(l.quantity);
      if (from && l.logged_date < from) { r.opening += q; continue; }
      const k = rawLogKind(l);
      r[k] += k.startsWith('out') ? -q : q;
    }
    const r3 = (n) => Math.round(n * 1000) / 1000;
    const data = (materials || []).filter((m) => m.is_active !== false || by[m.id]).map((m) => {
      const r = by[m.id] || { opening: 0, in_purchase: 0, in_added: 0, in_returned: 0, out_production: 0, out_other: 0 };
      const stockIn = r.in_purchase + r.in_added + r.in_returned;
      const stockOut = r.out_production + r.out_other;
      return {
        id: m.id, name: m.name, category: m.category, unit: m.unit, minLevel: Number(m.min_level) || 0,
        opening: r3(r.opening), stockIn: r3(stockIn), stockOut: r3(stockOut),
        in_purchase: r3(r.in_purchase), in_added: r3(r.in_added), in_returned: r3(r.in_returned),
        out_production: r3(r.out_production), out_other: r3(r.out_other),
        closingBalance: r3(r.opening + stockIn - stockOut), current_stock: Number(m.stock) || 0,
      };
    });
    return success(res, data);
  } catch (err) { return error(res, err.message); }
};

// GET /api/v1/production/materials/:id/stock-history?from=&to= — every movement with a running balance.
const getStockHistory = async (req, res) => {
  try {
    const { from, to } = req.query;
    const logs = await fetchRawLogs({ material_id: `eq.${req.params.id}`, ...(to ? { logged_date: `lte.${to}` } : {}) });
    let bal = 0; let opening = 0; const rows = [];
    for (const l of logs) {
      const q = Number(l.quantity); bal = Math.round((bal + q) * 1000) / 1000;
      if (from && l.logged_date < from) { opening = bal; continue; }
      const k = rawLogKind(l);
      rows.push({ id: l.id, date: l.logged_date, type: k, note: l.note, in: q > 0 ? q : 0, out: q < 0 ? -q : 0, balance: bal });
    }
    return success(res, { opening, rows, closing: bal });
  } catch (err) { return error(res, err.message); }
};

module.exports = { getMaterials, getDeletedMaterials, createMaterial, updateMaterial, deleteMaterial, addStock, purchaseMaterials, extractInvoiceItems, getStockReport, getStockHistory };
