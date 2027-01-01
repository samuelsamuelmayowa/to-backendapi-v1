"use strict";

const express = require("express");
const { requireTrustedOrigin, requireSession, requireAdminSession } = require("../middleware/sessionCookie");
const { constantEqual, createStore, storageBucket } = require("../services/productionModels");
const { productionMLRequest } = require("../services/productionMLClient");

function createRouter(store = () => createStore(storageBucket()), request = productionMLRequest) {
  const router = express.Router();
  function noStore(_req, res, next) {
    res.set("Cache-Control", "private, no-store");
    next();
  }
  function production(_req, res, next) {
    if (process.env.NODE_ENV !== "production" || process.env.LEARNING_ML_FIXTURES === "1"
        || process.env.LEARNING_ML_DISTRIBUTION !== "1") return res.sendStatus(404);
    next();
  }
  router.get("/internal/ml/model", noStore, production, async (req, res) => {
    const token = process.env.LEARNING_ML_DISTRIBUTION_TOKEN;
    if (!token || token.length < 32 || [process.env.LEARNING_ML_TOKEN, process.env.LEARNING_ML_OPERATOR_TOKEN].includes(token)
        || !constantEqual(req.get("Authorization"), `Bearer ${token}`)) {
      return res.sendStatus(401);
    }
    // Model selection is owned exclusively by the signed active document.
    if (Object.keys(req.query).length) return res.sendStatus(400);
    try { return res.json(await store().distribution()); }
    catch { return res.status(503).json({ status: "unavailable" }); }
  });
  router.get("/admin/learning-insights/production-status", noStore, requireTrustedOrigin, requireSession, requireAdminSession, production,
    async (_req, res) => {
      const [storage, python] = await Promise.allSettled([
        Promise.resolve().then(() => store().inventory()), request("/status"),
      ]);
      const service = python.status === "fulfilled" ? python.value : null;
      const version = service?.active?.version;
      const ready = service?.active?.status === "ready" && typeof version === "string" && /^candidate-[a-f0-9]{24}$/.test(version);
      const retrievedAt = service?.lastRetrievedAt;
      return res.json({
        mode: "production", connection: service ? "reachable" : "unavailable",
        inferenceEnabled: process.env.LEARNING_ML_INFERENCE === "1",
        collectionRequested: process.env.LEARNING_ML_COLLECT === "1",
        collectionEnabled: false,
        storage: storage.status === "fulfilled" ? storage.value : { storage: "unavailable" },
        model: ready ? { status: "ready", version } : { status: "unavailable" },
        lastRetrievedAt: typeof retrievedAt === "string" && Number.isFinite(Date.parse(retrievedAt)) ? retrievedAt : null,
        // The approved production attempt/forecast pipeline is not provisioned.
        prospective: null,
      });
    });
  return router;
}

module.exports = createRouter;
