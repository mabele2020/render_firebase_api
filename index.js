import express from "express";
import cors from "cors";

import { startQueueListener } from "./queueListener.js";

import staffRoutes from "./routes/staff.js";
import healthRoutes from "./routes/health.js";

const app = express();

/* ---------------- Middleware ---------------- */

app.use(cors());

app.use(express.json({
    limit: "10mb"
}));

app.use(express.urlencoded({
    extended: true,
    limit: "10mb"
}));

/* ---------------- Routes ---------------- */

app.get("/", (req, res) => {

    res.json({

        success: true,

        service: "StockFlow API",

        version: "1.0.0",

        message: "Server is running."

    });

});

app.use("/health", healthRoutes);

app.use("/api", staffRoutes);

/* ---------------- 404 ---------------- */

app.use((req, res) => {

    res.status(404).json({

        success: false,

        error: "Endpoint not found."

    });

});

/* ---------------- Error Handler ---------------- */

app.use((err, req, res, next) => {

    console.error(err);

    res.status(500).json({

        success: false,

        error: err.message || "Internal Server Error"

    });

});

/* ---------------- Start Server ---------------- */

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {

    console.log("====================================");
    console.log("✅ StockFlow Server Started");
    console.log(`🚀 Listening on port ${PORT}`);
    console.log("====================================");

    // Start background sales processor
    startQueueListener();

});
