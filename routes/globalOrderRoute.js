// routes/globalOrderRoute.js — SmileBaba Global checkout (mounted at /smilebaba/global)
import express from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import authMiddleware from "../middleware/authMiddleWare.js";
import { resolveClientIP } from "../lib/resolveIP.js";
import { quote, createOrder, verifyOrder, myOrders, getOrder } from "../controllers/globalOrderController.js";

const router = express.Router();
const limiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 40,
  keyGenerator: (req) => req.user?.userId ?? ipKeyGenerator(resolveClientIP(req) || "0.0.0.0"),
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many attempts. Please wait a few minutes." },
});

router.post("/quote", authMiddleware, limiter, quote);
router.post("/orders", authMiddleware, limiter, createOrder);
router.post("/orders/verify", authMiddleware, limiter, verifyOrder);
router.get("/orders/my", authMiddleware, myOrders);
router.get("/orders/:id", authMiddleware, getOrder);

export default router;
