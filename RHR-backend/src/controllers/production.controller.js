const { supabaseAdmin } = require('../config/supabase');
const { success, error } = require('../utils/response');
const { invalidate } = require('../utils/simpleCache');
const { resolveCompanyId } = require('../utils/companyScope');
const { pgrestGet, pgrestPost, pgrestPatch } = require('../utils/directQuery');
const { convertQuantity } = require('../utils/unitConversion');

// Orders that still need product manufactured/shipped for them. The task
// spec says "pending customer orders" — but literally filtering to
// status='pending' misses orders already accepted (confirmed/preparing)
// that still haven't been dispatched, which is what production actually
// cares about, so this counts anything short of dispatched/delivered/cancelled.
const OUTSTANDING_STATUSES = ['pending', 'confirmed', 'preparing'];

// GET /api/v1/production/demand
const getProductionDemand = async (req, res) => {
  try {
    const companyId = req.user.company_id;

    const { data: orders, error: ordersErr } = await supabaseAdmin
      .from('orders')
      .select('id')
      .eq('company_id', companyId)
      .in('status', OUTSTANDING_STATUSES);
    if (ordersErr) throw new Error(ordersErr.message);

    const orderIds = (orders || []).map((o) => o.id);
    if (orderIds.length === 0) return success(res, [], 'No outstanding production demand');

    const { data: items, error: itemsErr } = await supabaseAdmin
      .from('order_items')
      .select('product_name, quantity, products(unit, categories(name))')
      .in('order_id', orderIds);
    if (itemsErr) throw new Error(itemsErr.message);

    // category name -> product name -> { qty, unit }
    const categoryMap = new Map();
    for (const item of items || []) {
      const categoryName = item.products?.categories?.name || 'Uncategorized';
      const unit = item.products?.unit || 'units';
      if (!categoryMap.has(categoryName)) categoryMap.set(categoryName, new Map());
      const productMap = categoryMap.get(categoryName);
      const existing = productMap.get(item.product_name) || { qty: 0, unit };
      existing.qty += Number(item.quantity);
      productMap.set(item.product_name, existing);
    }

    const demand = Array.from(categoryMap.entries()).map(([category, productMap]) => ({
      category,
      items: Array.from(productMap.entries()).map(([product, { qty, unit }]) => ({ product, qty, unit }))
    }));

    return success(res, demand, 'Production demand');
  } catch (err) { return error(res, err.message); }
};

// GET /api/v1/production/orders
// Routed through the raw-https bypass (see utils/directQuery.js) — same
// class of Railway/supabase-js flakiness already fixed for salesmen/
// drivers/raw_materials reads. This one hadn't been touched yet.
const getProductionOrders = async (req, res) => {
  try {
    const companyId = resolveCompanyId(req);
    const params = { select: '*', order: 'created_at.desc' };
    if (companyId) params.company_id = `eq.${companyId}`;

    const data = await pgrestGet('production_orders', params);
    return success(res, data);
  } catch (err) { return error(res, err.message); }
};

// POST /api/v1/production/orders
// Routed through the raw-https bypass — this insert had been reported
// as failing with what looked like an RLS/permission error. supabaseAdmin
// already uses the service role key (bypasses RLS by definition — see
// config/supabase.js), so a genuine RLS block here would be unusual;
// this matches the exact same "RLS-looking" failure signature documented
// in utils/directQuery.js for supabase-js writes on Railway elsewhere in
// this codebase (raw_materials, salesmen, admins), all fixed the same
// way — via this bypass, not a policy change.
const createProductionOrder = async (req, res) => {
  try {
    const { product_id, qty, batches, priority, notes, start_date } = req.body;
    if (!product_id || !qty) return error(res, 'product_id and qty are required', 400);

    const products = await pgrestGet('products', {
      select: 'name,unit',
      id: `eq.${product_id}`,
      company_id: `eq.${req.user.company_id}`,
    });
    const product = products?.[0];
    if (!product) return error(res, 'Product not found', 404);

    const datePart = new Date().toISOString().split('T')[0].replace(/-/g, '');
    const randPart = Math.floor(1000 + Math.random() * 9000);
    const orderNumber = `PRD-${datePart}-${randPart}`;

    const [data] = await pgrestPost('production_orders', {
      company_id:   req.user.company_id,
      order_number: orderNumber,
      product_id,
      product_name: product.name,
      unit:         product.unit || 'units',
      qty:          Number(qty),
      batches:      Number(batches) || 1,
      priority:     priority === 'urgent' ? 'urgent' : 'normal',
      notes:        notes || null,
      start_date:   start_date || new Date().toISOString().split('T')[0],
      status:       'pending',
      created_by:   req.user.id
    });

    return success(res, data, 'Production order created', 201);
  } catch (err) { return error(res, err.message); }
};

// Shared by POST /produce and the production-order "Start Production" step
// below — logs one production run: deducts raw materials per the matched
// recipe (production_bom), credits the finished product, records the run.
// Throws Error with .statusCode set for expected failures (no recipe,
// insufficient stock) so callers can map them to the right HTTP status.
const runProduction = async ({ companyId, userId, recipeId, qtyProduced, date, remarks, wastageQty, wastageUnit }) => {
  // Routed through the pgrestGet raw-https bypass (see
  // utils/directQuery.js) — this lookup was still on plain supabase-js's
  // .maybeSingle(), the exact pattern that's intermittently returned a
  // spurious null on Railway elsewhere in this codebase. GET
  // /production/bom-recipes (the Daily Production Entry preview this
  // recipe_id was picked from) already reads through the same bypass,
  // which is why the preview could find and price out a recipe that
  // then 404'd as "No recipe configured" the moment the admin actually
  // submitted it — this read a moment later, same id, same company,
  // just came back empty.
  // cost_per_unit is a phase36 addition — fall back to the plain embed
  // (and effectively $0 cost, same as before this feature existed) if
  // that migration hasn't run yet on this environment.
  let bomRows;
  try {
    bomRows = await pgrestGet('production_bom', {
      select: '*,production_bom_items(id,qty_required,unit,raw_material_id,raw_materials(id,name,stock,unit,cost_per_unit))',
      id: `eq.${recipeId}`,
      company_id: `eq.${companyId}`,
    });
  } catch (e) {
    bomRows = await pgrestGet('production_bom', {
      select: '*,production_bom_items(id,qty_required,unit,raw_material_id,raw_materials(id,name,stock,unit))',
      id: `eq.${recipeId}`,
      company_id: `eq.${companyId}`,
    });
  }
  const bomRecipe = bomRows?.[0];

  if (!bomRecipe) {
    throw Object.assign(new Error(
      'No recipe configured for this product. Create a recipe first under Production → Recipes before logging production.'
    ), { statusCode: 404 });
  }

  const matchedProductRows = await pgrestGet('products', {
    select: 'id,unit',
    company_id: `eq.${companyId}`,
    name: `ilike.${bomRecipe.product_name}`,
  });
  const matchedProduct = matchedProductRows?.[0];

  if (!matchedProduct) {
    throw Object.assign(new Error(
      `No product named "${bomRecipe.product_name}" found in the catalog — add it under Products first (name must match exactly) so production can credit its stock.`
    ), { statusCode: 400 });
  }

  const allIngredients = (bomRecipe.production_bom_items || []).map(i => ({
    quantity: i.qty_required,
    unit: i.unit,
    raw_material_id: i.raw_material_id,
    rate_per_unit: Number(i.raw_materials?.cost_per_unit || 0),
    raw_materials: i.raw_materials,
  }));
  const finishedProductId = matchedProduct.id;
  const recipeLabel = bomRecipe.product_name;
  // Counted in the product's own unit (pcs / bag / pouch ...); the recipe's
  // saved batch_unit is only a fallback.
  const batchUnit = matchedProduct.unit || bomRecipe.batch_unit;

  // A recipe's BOM line can be written in a different unit than the raw
  // material's own stock unit (e.g. recipe calls for 500 gm of a chemical
  // tracked in kg) — convert what's "needed" into the stock's unit before
  // comparing against/deducting from it. needed/unit stay in the recipe's
  // own unit for user-facing display (shortage messages, the
  // materials_used summary below); neededForStock/stockUnit are what
  // actually gets subtracted from raw_materials.stock and logged to
  // production_lines, so a later quantity correction (see
  // updateProductionOrderQty) can diff against it directly without a
  // second conversion.
  const materialNeeds = allIngredients.map(ing => {
    const needed = Number(ing.quantity) * Number(qtyProduced);
    const stockUnit = ing.raw_materials?.unit;
    const converted = convertQuantity(needed, ing.unit, stockUnit);
    const neededForStock = converted === null ? needed : converted;
    const available = Number(ing.raw_materials?.stock || 0);
    return {
      raw_material_id: ing.raw_material_id,
      name:            ing.raw_materials?.name,
      unit:            ing.unit,
      stockUnit,
      needed,
      neededForStock,
      available,
      shortage:        Math.max(0, neededForStock - available),
      canProduce:      available >= neededForStock,
    };
  });

  const insufficient = materialNeeds.filter(m => !m.canProduce);
  if (insufficient.length > 0) {
    throw Object.assign(new Error('Insufficient raw materials: ' +
      insufficient.map(m => `${m.name} (need ${m.needed} ${m.unit}, have ${m.available})`).join(', ')
    ), { statusCode: 400 });
  }

  // cost_per_unit is priced per the material's own stock unit (e.g. PKR
  // per kg) — multiplying it by the raw recipe-unit quantity (e.g. 1000
  // gm) instead of the already-converted stock-unit amount overstated
  // cost by whatever the unit ratio was (1000x for kg/gm). neededForStock
  // (materialNeeds, computed above) is the correct, already-converted
  // figure to price against.
  const totalCost = materialNeeds.reduce((sum, mat) => {
    const ing = allIngredients.find((i) => i.raw_material_id === mat.raw_material_id);
    return sum + Number(ing?.rate_per_unit || 0) * mat.neededForStock;
  }, 0);

  const productionRow = {
    company_id:       companyId,
    recipe_id:        recipeId,
    finished_item_id: finishedProductId,
    date:             date || new Date().toISOString().split('T')[0],
    qty_produced:     Number(qtyProduced),
    remarks:          remarks || null,
    created_by:       userId,
    total_cost:       Number(totalCost.toFixed(2)),
  };

  // wastage_qty/wastage_unit are a phase37 addition — fall back to the
  // plain insert if that migration hasn't run yet on this environment.
  let newProduction;
  if (wastageQty && Number(wastageQty) > 0) {
    const withWastage = await supabaseAdmin.from('productions')
      .insert({ ...productionRow, wastage_qty: Number(wastageQty), wastage_unit: wastageUnit || 'kg' })
      .select().single();
    if (withWastage.error) {
      const plain = await supabaseAdmin.from('productions').insert(productionRow).select().single();
      if (plain.error) throw new Error(plain.error.message);
      newProduction = plain.data;
    } else {
      newProduction = withWastage.data;
    }
  } else {
    const { data, error: pErr } = await supabaseAdmin.from('productions').insert(productionRow).select().single();
    if (pErr) throw new Error(pErr.message);
    newProduction = data;
  }

  // Per-material bag-equivalent (see sql/phase35_unit_conversions.sql) —
  // best-effort: a material with no conversion rule just gets a null
  // bags_used, same as before this feature existed.
  let conversionByMaterial = {};
  try {
    const materialIds = materialNeeds.map((m) => m.raw_material_id);
    if (materialIds.length) {
      const conversions = await pgrestGet('unit_conversions', {
        select: 'raw_material_id,bag_weight',
        raw_material_id: `in.(${materialIds.join(',')})`,
      });
      conversionByMaterial = Object.fromEntries((conversions || []).map((c) => [c.raw_material_id, c]));
    }
  } catch (e) { /* unit_conversions is a phase35 addition — ignore until it's run */ }

  for (const mat of materialNeeds) {
    const conversion = conversionByMaterial[mat.raw_material_id];
    // bag_weight is denominated in the stock's own unit (bag_weight_unit,
    // normally == consumption/stock unit) — bags-used has to divide the
    // stock-unit figure, not the recipe-unit one, or this silently drifts
    // whenever a recipe's BOM unit differs from the material's stock unit.
    const bagsUsed = conversion?.bag_weight ? Number((mat.neededForStock / Number(conversion.bag_weight)).toFixed(3)) : null;

    const lineRow = {
      production_id:   newProduction.id,
      raw_material_id: mat.raw_material_id,
      // Stored in the material's own stock unit (not the recipe's BOM
      // unit) — matches what's actually deducted below, so a later
      // quantity correction can diff against this directly.
      qty_used:        mat.neededForStock,
      unit:            mat.stockUnit || mat.unit,
    };
    try {
      // bags_used is a separately-run ALTER (see the "sql is already run"
      // note on this feature) — fall back to the plain row if it hasn't
      // landed on this environment yet.
      await pgrestPost('production_lines', { ...lineRow, bags_used: bagsUsed });
    } catch (e) {
      await supabaseAdmin.from('production_lines').insert(lineRow);
    }

    const { data: current } = await supabaseAdmin
      .from('raw_materials')
      .select('stock')
      .eq('id', mat.raw_material_id)
      .single();

    await supabaseAdmin
      .from('raw_materials')
      .update({ stock: Number(current.stock) - mat.neededForStock })
      .eq('id', mat.raw_material_id);

    await supabaseAdmin
      .from('raw_material_stock_logs')
      .insert({
        material_id: mat.raw_material_id,
        company_id:  companyId,
        quantity:    -mat.neededForStock,
        logged_date: date || new Date().toISOString().split('T')[0],
        created_by:  userId,
        note: `Used in production: ${recipeLabel} — ${qtyProduced} ${batchUnit} (production ${newProduction.id})` +
              (mat.needed !== mat.neededForStock ? ` [${mat.needed} ${mat.unit} converted to ${mat.neededForStock.toLocaleString()} stock units]` : ''),
      });
  }

  // finished bags go INTO product stock (recorded in the stock history)
  await require('../services/productStock.service').moveProductStock({
    productId: finishedProductId, delta: Number(qtyProduced), type: 'production', refType: 'production', refId: newProduction?.id || null,
    note: `Produced — ${recipeLabel}`, date: date || null, userId,
  });

  invalidate(`materials:${companyId}`);

  return {
    production_id:  newProduction.id,
    recipe_name:    recipeLabel,
    qty_produced:   Number(qtyProduced),
    batch_unit:     batchUnit,
    total_cost:     Number(totalCost.toFixed(2)),
    wastage_qty:    newProduction.wastage_qty ?? null,
    wastage_unit:   newProduction.wastage_unit ?? null,
    materials_used: materialNeeds.map(m => ({ name: m.name, qty_used: m.needed, unit: m.unit })),
  };
};

// PATCH /api/v1/production/orders/:id/status
const updateProductionOrderStatus = async (req, res) => {
  try {
    const { status } = req.body;
    const valid = ['pending', 'in_production', 'ready', 'dispatched'];
    if (!valid.includes(status))
      return error(res, `status must be one of: ${valid.join(', ')}`, 400);

    const orders = await pgrestGet('production_orders', {
      select: '*',
      id: `eq.${req.params.id}`,
      company_id: `eq.${req.user.company_id}`,
    });
    const order = orders?.[0];
    if (!order) return error(res, 'Production order not found', 404);

    let productionResult = null;

    // Starting production is the point materials actually get consumed —
    // match the order's product to a Production → Recipes entry and run
    // the same stock-deduction logic /produce uses, scaled to order.qty.
    if (status === 'in_production' && order.status === 'pending') {
      const { data: recipe } = await supabaseAdmin
        .from('production_bom')
        .select('id')
        .eq('company_id', req.user.company_id)
        .eq('is_active', true)
        .ilike('product_name', order.product_name)
        .maybeSingle();

      if (!recipe) {
        return error(res,
          `No recipe configured for "${order.product_name}" — create one under Production → Recipes before starting this order.`,
          400
        );
      }

      try {
        productionResult = await runProduction({
          companyId:   req.user.company_id,
          userId:      req.user.id,
          recipeId:    recipe.id,
          qtyProduced: order.qty,
          date:        new Date().toISOString().split('T')[0],
          remarks:     `Auto-logged from production order ${order.order_number}`,
        });
      } catch (prodErr) {
        return error(res, prodErr.message, prodErr.statusCode || 500);
      }
    }

    const patchFilter = { id: `eq.${req.params.id}`, company_id: `eq.${req.user.company_id}` };
    const patchBody = { status, updated_at: new Date().toISOString() };

    // production_id is a phase26 addition — fall back to patching status
    // alone if that migration hasn't run yet (the qty-correction endpoint
    // below just won't be able to adjust materials for orders started
    // before then).
    let updated;
    if (productionResult) {
      try {
        updated = await pgrestPatch('production_orders', patchFilter, { ...patchBody, production_id: productionResult.production_id });
      } catch (e) {
        updated = await pgrestPatch('production_orders', patchFilter, patchBody);
      }
    } else {
      updated = await pgrestPatch('production_orders', patchFilter, patchBody);
    }
    if (!updated?.[0]) return error(res, 'Production order not found', 404);

    return success(res, { ...updated[0], production: productionResult }, `Order marked ${status}`);
  } catch (err) { return error(res, err.message); }
};

// PATCH /api/v1/production/orders/:id/qty — corrects the actual quantity
// produced (e.g. planned 50 in the morning, only 40 actually came out by
// evening). If the order hasn't started production yet, this is just a
// plan change. If it has (production_id is set — "Start Production"
// already ran runProduction and deducted materials), this re-derives
// what each raw material line SHOULD have used for the corrected qty
// (qty_required from the recipe × new qty) and adjusts stock by the
// delta against what was actually deducted, rather than re-running the
// whole deduction — so a correction never double-counts.
const updateProductionOrderQty = async (req, res) => {
  try {
    const { qty } = req.body;
    if (!qty || Number(qty) <= 0) return error(res, 'A positive qty is required', 400);
    const newQty = Number(qty);

    const orders = await pgrestGet('production_orders', {
      select: '*',
      id: `eq.${req.params.id}`,
      company_id: `eq.${req.user.company_id}`,
    });
    const order = orders?.[0];
    if (!order) return error(res, 'Production order not found', 404);

    // Not started yet — nothing was deducted, so this is just a plan edit.
    if (!order.production_id) {
      const updated = await pgrestPatch(
        'production_orders',
        { id: `eq.${req.params.id}`, company_id: `eq.${req.user.company_id}` },
        { qty: newQty, updated_at: new Date().toISOString() }
      );
      return success(res, updated[0], 'Production order quantity updated');
    }

    const { data: run } = await supabaseAdmin
      .from('productions')
      .select('*, production_lines(id, qty_used, raw_material_id, unit)')
      .eq('id', order.production_id)
      .maybeSingle();
    if (!run) return error(res, 'Linked production run not found', 404);

    const { data: bomRecipe } = await supabaseAdmin
      .from('production_bom')
      .select('production_bom_items(raw_material_id, qty_required, unit)')
      .eq('id', run.recipe_id)
      .maybeSingle();
    if (!bomRecipe) return error(res, 'Recipe for this production run no longer exists', 404);

    const oldQty = Number(run.qty_produced);
    const bomMaterialIds = (bomRecipe.production_bom_items || []).map((i) => i.raw_material_id);
    const bomMaterials = bomMaterialIds.length
      ? await pgrestGet('raw_materials', { select: 'id,unit', id: `in.(${bomMaterialIds.join(',')})` })
      : [];
    const stockUnitById = Object.fromEntries((bomMaterials || []).map((m) => [m.id, m.unit]));

    const deltas = []; // { raw_material_id, line_id, delta, neededNew } — delta/neededNew are in the material's own stock unit
    for (const bomItem of bomRecipe.production_bom_items || []) {
      const line = (run.production_lines || []).find((l) => l.raw_material_id === bomItem.raw_material_id);
      // qty_required/qty_used are both in the recipe's BOM unit, which can
      // differ from the raw material's stock unit — convert the new
      // target the same way runProduction does, so this correction
      // doesn't subtract a recipe-unit number straight off a stock-unit
      // figure (e.g. grams off a kg stock).
      const stockUnit = stockUnitById[bomItem.raw_material_id];
      const rawNeededNew = Number(bomItem.qty_required) * newQty;
      const converted = convertQuantity(rawNeededNew, bomItem.unit, stockUnit);
      const neededNew = converted === null ? rawNeededNew : converted;
      const oldUsed = line ? Number(line.qty_used) : 0; // already in stock unit — written that way by runProduction above
      deltas.push({ raw_material_id: bomItem.raw_material_id, line_id: line?.id, neededNew, delta: neededNew - oldUsed });
    }

    // A positive delta means the correction needs MORE of that material
    // than was already deducted — confirm there's enough left before
    // touching anything.
    const materialIds = deltas.map((d) => d.raw_material_id);
    const materials = materialIds.length
      ? await pgrestGet('raw_materials', { select: 'id,name,unit,stock', id: `in.(${materialIds.join(',')})` })
      : [];
    const materialById = Object.fromEntries((materials || []).map((m) => [m.id, m]));

    const shortfalls = deltas
      .filter((d) => d.delta > 0)
      .map((d) => ({ ...d, material: materialById[d.raw_material_id] }))
      .filter((d) => d.material && Number(d.material.stock) < d.delta);
    if (shortfalls.length > 0) {
      return error(res, 'Insufficient raw materials for this correction: ' +
        shortfalls.map((s) => `${s.material.name} (need ${s.delta.toFixed(2)} more ${s.material.unit})`).join(', '),
        400);
    }

    for (const d of deltas) {
      const material = materialById[d.raw_material_id];
      if (!material) continue;

      await supabaseAdmin
        .from('raw_materials')
        .update({ stock: Number(material.stock) - d.delta })
        .eq('id', d.raw_material_id);

      if (d.line_id) {
        await supabaseAdmin.from('production_lines').update({ qty_used: d.neededNew }).eq('id', d.line_id);
      }

      if (d.delta !== 0) {
        await supabaseAdmin.from('raw_material_stock_logs').insert({
          material_id: d.raw_material_id,
          company_id: req.user.company_id,
          quantity: -d.delta,
          logged_date: new Date().toISOString().split('T')[0],
          created_by: req.user.id,
          note: `Quantity correction on production order ${order.order_number} (${oldQty} → ${newQty} ${order.unit})`,
        });
      }
    }

    // Finished product stock moves by the same delta as the order qty.
    const { data: finishedProduct } = await supabaseAdmin
      .from('products')
      .select('stock_quantity')
      .eq('id', run.finished_item_id)
      .maybeSingle();
    if (finishedProduct && newQty !== oldQty) {
      await require('../services/productStock.service').moveProductStock({
        productId: run.finished_item_id, delta: newQty - oldQty, type: 'production_edit', refType: 'production', refId: run.id,
        note: `Production order ${order.order_number} qty corrected (${oldQty} → ${newQty})`, userId: req.user.id,
      });
    }

    await supabaseAdmin.from('productions').update({ qty_produced: newQty }).eq('id', run.id);

    const updated = await pgrestPatch(
      'production_orders',
      { id: `eq.${req.params.id}`, company_id: `eq.${req.user.company_id}` },
      { qty: newQty, updated_at: new Date().toISOString() }
    );

    invalidate(`materials:${req.user.company_id}`);

    return success(res, updated[0],
      `Production order updated — ${oldQty} → ${newQty} ${order.unit}, raw materials and finished stock adjusted`);
  } catch (err) { return error(res, err.message); }
};

module.exports = { getProductionDemand, getProductionOrders, createProductionOrder, updateProductionOrderStatus, updateProductionOrderQty, runProduction };
