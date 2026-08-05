import { db } from "../firebase.js";
import { FieldValue } from "firebase-admin/firestore";

export async function processSale(sale) {
    // Fetch all batches and products BEFORE starting the transaction
    const batchesByProduct = {};
    const productsByProductId = {};
    
    for (const item of sale.items) {
        const batchesSnapshot = await db
            .collection(`shops/${sale.shopId}/products/${item.productId}/batches`)
            .orderBy("createdAt", "asc")
            .get();
        
        batchesByProduct[item.productId] = batchesSnapshot.docs;

        // Also fetch the product data outside the transaction
        const productRef = db
            .collection("shops")
            .doc(sale.shopId)
            .collection("products")
            .doc(item.productId);
        
        const productSnap = await productRef.get();
        
        if (!productSnap.exists) {
            throw new Error(`Product ${item.productId} not found.`);
        }
        
        productsByProductId[item.productId] = {
            ref: productRef,
            data: productSnap.data()
        };
    }

    // Now run the transaction with all reads completed
    await db.runTransaction(async (transaction) => {
        let totalAmount = 0;
        let totalItems = 0;
        const soldItems = [];
        let customer = null;

        if (sale.paymentType === "credit") {
            customer = {
                name: sale.customerName,
                phone: sale.customerPhone,
                address: sale.customerAddress || ""
            };
        }

        for (const item of sale.items) {
            const { ref: productRef, data: product } = productsByProductId[item.productId];

            if (product.totalStock < item.quantity) {
                throw new Error(`${product.name} has insufficient stock.`);
            }

            let quantityNeeded = item.quantity;
            const batchDocs = batchesByProduct[item.productId];

            for (const batchDoc of batchDocs) {
                if (quantityNeeded <= 0) break;

                const batch = batchDoc.data();

                if (batch.remainingQuantity <= 0) continue;

                const sellQty = Math.min(
                    quantityNeeded,
                    batch.remainingQuantity
                );

                transaction.update(batchDoc.ref, {
                    remainingQuantity:
                        FieldValue.increment(-sellQty),
                    updatedAt:
                        FieldValue.serverTimestamp()
                });

                soldItems.push({
                    productId: item.productId,
                    batchId: batchDoc.id,
                    productName: product.name,
                    quantity: sellQty,
                    buyingPrice: batch.buyingPrice,
                    unitPrice: batch.sellingPrice,
                    unit: product.unit,
                    total:
                        sellQty *
                        batch.sellingPrice,
                    profit:
                        (
                            batch.sellingPrice -
                            batch.buyingPrice
                        ) * sellQty
                });

                totalAmount +=
                    sellQty *
                    batch.sellingPrice;
                quantityNeeded -= sellQty;
            }

            if (quantityNeeded > 0) {
                throw new Error(
                    `${product.name} has insufficient stock.`
                );
            }

            totalItems += item.quantity;

            transaction.update(productRef, {
                totalStock:
                    FieldValue.increment(-item.quantity),
                totalSales:
                    FieldValue.increment(item.quantity),
                updatedAt:
                    FieldValue.serverTimestamp(),
                lastSoldAt:
                    FieldValue.serverTimestamp(),
                lastSalePrice:
                    product.sellingPrice
            });
        }

        const saleRef = db
            .collection("shops")
            .doc(sale.shopId)
            .collection("sales")
            .doc();

        transaction.set(saleRef, {
            saleNumber:
                sale.saleNumber || `SL-${Date.now()}`,
            paymentType:
                sale.paymentType,
            paymentMethod:
                sale.paymentType,
            shopId:
                sale.shopId,
            customer,
            amount:
                totalAmount,
            totalItems,
            items:
                soldItems,
            createdBy:
                sale.createdBy,
            status:
                sale.paymentType === "credit"
                    ? "UNPAID"
                    : "PAID",
            paidAmount:
                sale.paymentType === "credit"
                    ? 0
                    : totalAmount,
            remainingAmount:
                sale.paymentType === "credit"
                    ? totalAmount
                    : 0,
            saleDate:
                FieldValue.serverTimestamp(),
            createdAt:
                FieldValue.serverTimestamp(),
            updatedAt:
                FieldValue.serverTimestamp()
        });
    });
}
