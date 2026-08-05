import { db } from "../firebase.js";
import { FieldValue } from "firebase-admin/firestore";

const VERSION = "processEditSale@v1.2-debug";

/**
 * Process an edit request for an existing sale.
 * - Supports edit payloads that use `updates` (editRequest.updates) or top-level fields.
 * - If items are not being changed, it only updates sale metadata (no inventory changes).
 * - If items are changed, it restores original allocations, reallocates using FIFO, and updates the sale.
 */
export async function processEditSale(editRequest) {
  console.log(`🔍 ${VERSION} start processEditSale`, {
    incoming: {
      shopId: editRequest?.shopId,
      saleId: editRequest?.saleId,
      hasUpdates: !!editRequest?.updates
    }
  });

  const updates = editRequest?.updates || {};
  const shopId = editRequest?.shopId;
  const saleId = editRequest?.saleId;

  if (!shopId || !saleId) throw new Error("Missing shopId or saleId in edit request.");

  // Determine new values from updates (prefer updates.* when present)
  const rawNewItems = ("items" in updates) ? updates.items : (("items" in editRequest) ? editRequest.items : undefined);
  const newPaymentType = ("paymentType" in updates) ? updates.paymentType : (("paymentType" in editRequest) ? editRequest.paymentType : undefined);
  const newCustomer = ("customer" in updates) ? updates.customer : ({
    name: editRequest?.customerName,
    phone: editRequest?.customerPhone,
    address: editRequest?.customerAddress
  });
  const saleNumber = ("saleNumber" in updates) ? updates.saleNumber : editRequest?.saleNumber;
  const updatedBy = editRequest?.createdBy || updates?.updatedBy || editRequest?.updatedBy;

  // Fetch existing sale
  const saleRef = db.collection("shops").doc(shopId).collection("sales").doc(saleId);
  const saleSnapOutside = await saleRef.get();
  if (!saleSnapOutside.exists) throw new Error(`Sale ${saleId} not found.`);
  const originalSale = saleSnapOutside.data();
  const originalItems = originalSale.items || [];

  // Decide whether items are being changed
  const itemsChanged = rawNewItems !== undefined;
  const newItems = itemsChanged ? (Array.isArray(rawNewItems) ? rawNewItems : []) : originalItems;

  console.log("🧾 Edit summary", {
    saleId,
    itemsChanged,
    originalItemsCount: originalItems.length,
    newItemsCount: newItems.length,
    originalAmount: originalSale.amount
  });

  // If items are not changed, only update sale metadata inside a tiny transaction (no inventory touches)
  if (!itemsChanged) {
    console.log("ℹ️ Items not changed — updating sale document only.");

    await db.runTransaction(async (transaction) => {
      // Read sale inside transaction for consistency
      const sSnap = await transaction.get(saleRef);
      if (!sSnap.exists) throw new Error(`Sale ${saleId} not found inside transaction.`);

      // Compute amounts from existing sale
      const totalAmount = originalSale.amount || 0;
      const totalItems = originalSale.totalItems || (originalItems.reduce((acc, it) => acc + (Number(it.quantity) || 0), 0));

      const paymentType = newPaymentType ?? originalSale.paymentType;
      const status = paymentType === "credit" ? "UNPAID" : "PAID";
      const paidAmount = paymentType === "credit" ? 0 : totalAmount;
      const remainingAmount = paymentType === "credit" ? totalAmount : 0;

      const saleUpdate = {
        saleNumber: saleNumber || originalSale.saleNumber || `SL-${Date.now()}`,
        paymentType,
        paymentMethod: paymentType || originalSale.paymentMethod,
        shopId,
        customer: newCustomer ?? originalSale.customer ?? null,
        amount: totalAmount,
        totalItems,
        items: originalItems,
        updatedBy: updatedBy || originalSale.updatedBy || originalSale.createdBy,
        status,
        paidAmount,
        remainingAmount,
        saleDate: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      };

      console.log("📤 Sale update (no-inventory):", saleUpdate);

      transaction.update(saleRef, saleUpdate);
    });

    console.log("✅ Sale metadata updated (no inventory changes).");
    return;
  }

  // If items changed: perform full restore + reallocation (read-first then write)
  // Collect product IDs to touch
  const productIds = new Set();
  for (const it of originalItems) if (it && it.productId) productIds.add(it.productId);
  for (const it of newItems) if (it && it.productId) productIds.add(it.productId);

  console.log("🧾 Products to touch", Array.from(productIds));

  // Build product refs and batch refs outside transaction (refs only)
  const productsByProductId = {};
  const batchRefsByProduct = {};

  for (const productId of productIds) {
    const productRef = db.collection("shops").doc(shopId).collection("products").doc(productId);

    // verify existence early to fail fast
    const pSnap = await productRef.get();
    if (!pSnap.exists) throw new Error(`Product ${productId} not found.`);

    productsByProductId[productId] = { ref: productRef };

    const batchesSnapshot = await db
      .collection(`shops/${shopId}/products/${productId}/batches`)
      .orderBy("createdAt", "asc")
      .get();

    batchRefsByProduct[productId] = batchesSnapshot.docs.map((d) => d.ref);
    console.log(`📦 Prefetched ${batchesSnapshot.docs.length} batch refs for product`, { productId });
  }

  // Transaction: all reads first, then writes
  try {
    await db.runTransaction(async (transaction) => {
      console.log("🔁 Transaction start (read phase)");

      // READ PHASE
      const saleSnap = await transaction.get(saleRef);
      if (!saleSnap.exists) throw new Error(`Sale ${saleId} not found inside transaction.`);

      const productSnapsByProductId = {};
      for (const [productId, entry] of Object.entries(productsByProductId)) {
        const pSnap = await transaction.get(entry.ref);
        if (!pSnap.exists) throw new Error(`Product ${productId} not found during transaction.`);
        productSnapsByProductId[productId] = pSnap;
      }

      const batchSnapsByProduct = {};
      for (const [productId, refs] of Object.entries(batchRefsByProduct)) {
        const snaps = [];
        for (const ref of refs) {
          const s = await transaction.get(ref);
          if (s.exists) snaps.push(s);
        }
        batchSnapsByProduct[productId] = snaps;
      }

      // Build in-memory state
      const productStock = {};
      for (const [pid, pSnap] of Object.entries(productSnapsByProductId)) {
        const pdata = pSnap.data();
        productStock[pid] = typeof pdata.totalStock === "number" ? pdata.totalStock : 0;
      }

      const batchRemaining = {};
      const batchMeta = {};
      for (const [pid, snaps] of Object.entries(batchSnapsByProduct)) {
        for (const snap of snaps) {
          const ref = snap.ref;
          const path = ref.path;
          const d = snap.data();
          batchRemaining[path] = typeof d.remainingQuantity === "number" ? d.remainingQuantity : 0;
          batchMeta[path] = {
            ref,
            id: ref.id,
            buyingPrice: d.buyingPrice,
            sellingPrice: d.sellingPrice,
            initialQuantity: typeof d.initialQuantity === "number" ? d.initialQuantity : null,
            productId: pid
          };
        }
      }

      // Debug read-phase state
      console.log("📥 Read-phase state:");
      for (const pid of Object.keys(productSnapsByProductId)) {
        const pdata = productSnapsByProductId[pid].data();
        console.log("  - product", { productId: pid, name: pdata.name, totalStock: productStock[pid], sellingPrice: pdata.sellingPrice });
        const snaps = batchSnapsByProduct[pid] || [];
        for (const snap of snaps) {
          const ref = snap.ref;
          const path = ref.path;
          const d = snap.data();
          console.log("      batch", {
            batchPath: path,
            batchId: ref.id,
            remainingQuantity: batchRemaining[path],
            initialQuantity: d.initialQuantity,
            buyingPrice: d.buyingPrice,
            sellingPrice: d.sellingPrice,
            createdAt: d.createdAt
          });
        }
      }

      // WRITE PHASE
      console.log("🔁 Transaction write phase starting (restores and allocations)");

      let totalAmount = 0;
      let totalItems = 0;
      const soldItems = [];
      let customer = null;
      if (newCustomer && (newCustomer.name || newCustomer.phone || newCustomer.address)) {
        customer = {
          name: newCustomer.name,
          phone: newCustomer.phone,
          address: newCustomer.address || ""
        };
      } else {
        customer = originalSale.customer || null;
      }

      // 1) Restore original sale's effects (product totals and batches)
      console.log("🔄 Restoring original sale items", { originalItems });
      for (const oldItem of originalItems) {
        if (!oldItem || !oldItem.productId) continue;
        const pid = oldItem.productId;
        const qty = Number(oldItem.quantity || 0);

        if (productStock[pid] !== undefined) {
          const productRef = productsByProductId[pid].ref;
          transaction.update(productRef, {
            totalStock: FieldValue.increment(qty),
            totalSales: FieldValue.increment(-qty),
            updatedAt: FieldValue.serverTimestamp()
          });
          productStock[pid] += qty;
          console.log("  ↩ product restored", { pid, qty, newStock: productStock[pid] });
        } else {
          console.log("  ↩ product not present to restore", { pid });
        }

        if (oldItem.batchId) {
          const batchPath = `shops/${shopId}/products/${pid}/batches/${oldItem.batchId}`;
          const meta = batchMeta[batchPath];
          if (meta && batchRemaining[batchPath] !== undefined) {
            transaction.update(meta.ref, {
              remainingQuantity: FieldValue.increment(qty),
              updatedAt: FieldValue.serverTimestamp()
            });
            batchRemaining[batchPath] += qty;
            console.log("    ↩ batch restored", { batchPath, qty, newRemaining: batchRemaining[batchPath] });
          } else {
            console.log("    ↩ batch not found inside transaction (skipping batch restore)", { batchPath });
          }
        } else {
          let toRestore = qty;
          const snaps = batchSnapsByProduct[pid] || [];
          for (const snap of snaps) {
            if (toRestore <= 0) break;
            const ref = snap.ref;
            const path = ref.path;
            const meta = batchMeta[path];
            if (!meta) continue;

            const remaining = batchRemaining[path] || 0;
            const initial = meta.initialQuantity;
            const space = initial != null ? Math.max(initial - remaining, 0) : toRestore;
            const putBack = Math.min(space, toRestore);
            if (putBack <= 0) continue;

            transaction.update(meta.ref, {
              remainingQuantity: FieldValue.increment(putBack),
              updatedAt: FieldValue.serverTimestamp()
            });
            batchRemaining[path] = (batchRemaining[path] || 0) + putBack;
            toRestore -= putBack;
            console.log("    ↩ best-effort batch restore", { path, putBack, newRemaining: batchRemaining[path] });
          }
          if (toRestore > 0) {
            console.log("    ↩ leftover restored at product-level", { pid, leftover: toRestore });
          }
        }
      }

      // 2) Allocate new items FIFO (use in-memory maps)
      console.log("🔁 Allocating new items (FIFO)", { newItems });
      for (const item of newItems) {
        if (!item || !item.productId) continue;
        const pid = item.productId;
        const qtyNeededTotal = Number(item.quantity || 0);

        console.log("  ➤ Allocating item", { pid, requested: qtyNeededTotal, availableAfterRestore: productStock[pid] });

        if (productStock[pid] === undefined) {
          console.error("  ❌ Product missing during allocation", { pid });
          throw new Error(`Product ${pid} not found during allocation.`);
        }
        if (productStock[pid] < qtyNeededTotal) {
          const pname = (productSnapsByProductId[pid].data() || {}).name || pid;
          console.error("  ❌ Insufficient stock for product", { pid, pname, available: productStock[pid], requested: qtyNeededTotal });
          throw new Error(`${pname} has insufficient stock.`);
        }

        let quantityNeeded = qtyNeededTotal;
        const snaps = batchSnapsByProduct[pid] || [];

        for (const snap of snaps) {
          if (quantityNeeded <= 0) break;
          const ref = snap.ref;
          const path = ref.path;
          const remaining = batchRemaining[path] || 0;
          if (remaining <= 0) continue;

          const sellQty = Math.min(quantityNeeded, remaining);

          transaction.update(ref, {
            remainingQuantity: FieldValue.increment(-sellQty),
            updatedAt: FieldValue.serverTimestamp()
          });
          batchRemaining[path] = remaining - sellQty;

          const meta = batchMeta[path] || {};
          const currentProduct = productSnapsByProductId[pid].data();

          soldItems.push({
            productId: pid,
            batchId: meta.id,
            productName: currentProduct.name,
            quantity: sellQty,
            buyingPrice: meta.buyingPrice,
            unitPrice: meta.sellingPrice,
            unit: currentProduct.unit,
            total: sellQty * (meta.sellingPrice || 0),
            profit: ((meta.sellingPrice || 0) - (meta.buyingPrice || 0)) * sellQty
          });

          console.log("    ➖ allocated from batch", {
            productId: pid,
            batchPath: path,
            allocated: sellQty,
            batchRemainingAfter: batchRemaining[path]
          });

          totalAmount += sellQty * (meta.sellingPrice || 0);
          quantityNeeded -= sellQty;
        }

        if (quantityNeeded > 0) {
          const pname = (productSnapsByProductId[pid].data() || {}).name || pid;
          console.error("  ❌ Allocation incomplete for product", { pid, pname, missing: quantityNeeded });
          throw new Error(`${pname} has insufficient stock.`);
        }

        const productRef = productsByProductId[pid].ref;
        transaction.update(productRef, {
          totalStock: FieldValue.increment(-qtyNeededTotal),
          totalSales: FieldValue.increment(qtyNeededTotal),
          updatedAt: FieldValue.serverTimestamp(),
          lastSoldAt: FieldValue.serverTimestamp(),
          lastSalePrice: (productSnapsByProductId[pid].data() || {}).sellingPrice
        });
        productStock[pid] -= qtyNeededTotal;
        totalItems += qtyNeededTotal;

        console.log("  ✔ item allocated", { pid, qtyAllocated: qtyNeededTotal, remainingStock: productStock[pid] });
      }

      // 3) Update the existing sale document
      console.log("🧾 Finalizing sale update", { totalAmount, totalItems, soldItemsCount: soldItems.length });

      const paymentType = newPaymentType ?? originalSale.paymentType;
      const status = paymentType === "credit" ? "UNPAID" : "PAID";
      const paidAmount = paymentType === "credit" ? 0 : totalAmount;
      const remainingAmount = paymentType === "credit" ? totalAmount : 0;

      const saleUpdate = {
        saleNumber: saleNumber || originalSale.saleNumber || `SL-${Date.now()}`,
        paymentType,
        paymentMethod: paymentType || originalSale.paymentMethod,
        shopId,
        customer,
        amount: totalAmount,
        totalItems,
        items: soldItems,
        updatedBy: updatedBy || originalSale.updatedBy || originalSale.createdBy,
        status,
        paidAmount,
        remainingAmount,
        saleDate: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      };

      console.log("📤 Sale update payload (will be written inside transaction)", saleUpdate);

      transaction.update(saleRef, saleUpdate);
      console.log("✅ Transaction writes scheduled successfully (will commit if no conflict)");
    });

    console.log(`✅ ${VERSION} transaction committed successfully for sale ${saleId}`);
  } catch (err) {
    console.error(`❌ ${VERSION} transaction failed for sale ${saleId}`, { error: err && err.message ? err.message : err, stack: err?.stack });
    throw err;
  }
}
