"use strict";

const HOSTED_ORIGIN = "https://to-ml-engine.onrender.com";
const PATHS = new Set(["/ready", "/status", "/predict"]);

async function productionMLRequest(path, body, fetchImpl = fetch, env = process.env) {
  if (env.NODE_ENV !== "production" || env.LEARNING_ML_FIXTURES === "1"
      || env.LEARNING_ML_BASE_URL?.replace(/\/$/, "") !== HOSTED_ORIGIN || !PATHS.has(path)) return null;
  if (path === "/predict" && (env.LEARNING_ML_INFERENCE !== "1" || !body)) return null;
  const token = path === "/status" ? env.LEARNING_ML_OPERATOR_TOKEN : env.LEARNING_ML_TOKEN;
  if (!token || token.length < 32) return null;
  try {
    const response = await fetchImpl(HOSTED_ORIGIN + path, {
      method: path === "/predict" ? "POST" : "GET", redirect: "error",
      signal: AbortSignal.timeout(path === "/predict" ? 12000 : 4000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(path === "/predict" ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok && !(path === "/ready" && response.status === 503)) return null;
    return await response.json();
  } catch {
    return null;
  }
}

module.exports = { productionMLRequest };
