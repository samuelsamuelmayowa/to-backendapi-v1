"use strict";

const Device = require("../model/StudentChatDevice");
const pushUrl = "https://exp.host/--/api/v2/push/send";

const isPushToken = (token) =>
  typeof token === "string" && /^(ExponentPushToken|ExpoPushToken)\[[a-zA-Z0-9_-]{1,128}\]$/.test(token);

async function deliver(devices, peerId) {
  const expoAccessToken = process.env.EXPO_CHAT_PUSH_ACCESS_TOKEN;
  const result = await fetch(pushUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(expoAccessToken ? { Authorization: `Bearer ${expoAccessToken}` } : {}),
    },
    body: JSON.stringify(devices.map(({ token, studentId }) => ({
      to: token,
      title: "T.O Analytics",
      body: peerId === "group" ? "New student group message" : "New private message",
      data: { kind: "student-chat", peerId, studentId: String(studentId) },
      sound: "default",
      ttl: 300,
    }))),
    signal: AbortSignal.timeout(7000),
  });
  if (!result.ok) throw new Error(`Expo push returned HTTP ${result.status}`);
  const { data } = await result.json();
  const invalid = devices.filter((_, index) => data?.[index]?.details?.error === "DeviceNotRegistered");
  if (invalid.length) await Device.deleteMany({
    $or: invalid.map(({ _id, studentId, expiresAt }) => ({ _id, studentId, expiresAt })),
  });
  if (!Array.isArray(data) || data.some(ticket => ticket.status !== "ok" && ticket.details?.error !== "DeviceNotRegistered")) {
    throw new Error("Expo declined one or more chat notifications");
  }
}

async function sendChatPush(sender, recipient) {
  const filter = {
    expiresAt: { $gt: new Date() },
    ...(recipient ? { studentId: recipient } : { studentId: { $ne: sender }, group: true }),
  };
  const peerId = recipient ? String(sender) : "group";
  let batch = [];
  for await (const device of Device.find(filter).select("token studentId expiresAt").lean().cursor()) {
    batch.push(device);
    if (batch.length === 100) {
      await deliver(batch, peerId);
      batch = [];
    }
  }
  if (batch.length) await deliver(batch, peerId);
}

function queueChatPush(sender, recipient) {
  return sendChatPush(sender, recipient).catch(error => {
    console.warn("Chat push delivery failed:", error.name);
  });
}

module.exports = { isPushToken, queueChatPush };
