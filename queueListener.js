import { rtdb } from "./firebase.js";
import { processSale } from "./processors/saleProcessor.js";
import { processEditSale } from "./processors/processEditSale.js";

export function startQueueListener() {
  console.log("🟢 Sales queue worker started...");

  const INTERVAL_MS = 2000;
  const processing = new Set(); // in-memory lock: `${queueName}/${shopId}/${itemId}`

  const queues = [
    { name: "salesQueue", processor: processSale },
    { name: "editSaleQueue", processor: processEditSale }
  ];

  setInterval(async () => {
    try {
      for (const { name: queueName, processor } of queues) {
        const queueRef = rtdb.ref(queueName);
        const snapshot = await queueRef.once("value");

        if (!snapshot.exists()) {
          continue;
        }

        const shops = snapshot.val();
        if (!shops || typeof shops !== "object") continue;

        for (const shopId of Object.keys(shops)) {
          const items = shops[shopId];
          if (!items || typeof items !== "object") continue;

          for (const itemId of Object.keys(items)) {
            const item = items[itemId];
            if (!item) continue;

            const key = `${queueName}/${shopId}/${itemId}`;

            // Skip if another worker in this process is already handling it
            if (processing.has(key)) continue;

            // Skip already processing or completed entries
            if (item.status === "PROCESSING" || item.status === "COMPLETED") continue;

            const itemRef = rtdb.ref(`${queueName}/${shopId}/${itemId}`);

            // Acquire lock for this item
            processing.add(key);

            console.log("====================================");
            console.log(`📥 Processing Queue: ${queueName}`);
            console.log(`Shop ID : ${shopId}`);
            console.log(`Item ID : ${itemId}`);
            console.log(item);
            console.log("====================================");

            try {
              // Mark as processing
              await itemRef.update({
                status: "PROCESSING",
                startedAt: Date.now()
              });

              console.log(`⚙️ Processing ${itemId} from ${queueName}...`);

              // Call the appropriate processor with item and context
              await processor(item, { shopId, id: itemId, itemRef, queueName });

              // Mark completed
              await itemRef.update({
                status: "COMPLETED",
                completedAt: Date.now()
              });

              console.log(`✅ ${queueName} item ${itemId} completed.`);

              // Remove from queue after a short delay
              setTimeout(async () => {
                try {
                  await itemRef.remove();
                  console.log(`🗑 Removed ${itemId} from ${queueName}.`);
                } catch (removeError) {
                  console.error("❌ Failed removing item:");
                  console.error(removeError);
                }
              }, 10000);
            } catch (error) {
              console.error(`❌ Failed processing ${itemId} from ${queueName}`);
              console.error(error);

              const errorMessage = error instanceof Error ? error.message : String(error);

              try {
                await itemRef.update({
                  status: "FAILED",
                  error: errorMessage,
                  failedAt: Date.now()
                });
              } catch (updateErr) {
                console.error("❌ Failed updating item status to FAILED:");
                console.error(updateErr);
              }
            } finally {
              // Release lock in any case
              processing.delete(key);
            }
          }
        }
      }
    } catch (error) {
      console.error("❌ Queue Worker Error");
      console.error(error);
    }
  }, INTERVAL_MS);
}
