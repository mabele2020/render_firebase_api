import express from "express";

const router = express.Router();

router.get("/", (req, res) => {
    res.status(200).json({
        success: true,
        status: "healthy",
        service: "StockFlow API",
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
    });
});

export default router;
