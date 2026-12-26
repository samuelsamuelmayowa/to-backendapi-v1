"use strict";

const { Router } = require("express");
const { Types, isObjectIdOrHexString } = require("mongoose");
const { rateLimit } = require("express-rate-limit");
const StudentMessage = require("../model/StudentMessage");
const StudentGroupMessage = require("../model/StudentGroupMessage");
const StudentChatDevice = require("../model/StudentChatDevice");
const { isPushToken, queueChatPush } = require("../services/studentChatPush");
const User = require("../model/user");
const { requireTrustedOrigin, requireSession } = require("../middleware/sessionCookie");
const { requireDatabase } = require("../services/database");

const router = Router();
const pageSize = 40;
const student = (user) => ({ id: String(user._id), name: user.name });
const message = (row, me) => ({
  id: String(row._id), text: row.text, sentAt: row.sentAt, mine: row.sender.equals(me),
});
const nextMessagePage = (rows) => rows.length > pageSize ? String(rows[pageSize - 1]._id) : null;

const handle = (action) => async (req, res, next) => {
  try {
    await action(req, res, next);
  } catch (error) {
    console.error("Student chat request failed:", error.name);
    res.status(503).json({ message: "Messages are temporarily unavailable. Please try again." });
  }
};

router.use((req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
router.use(requireTrustedOrigin, requireSession, (req, res, next) => {
  const { purpose, email, userId } = req.authClaims;
  if (purpose !== "sign-in" || typeof email !== "string" || !isObjectIdOrHexString(userId)) {
    return res.status(401).json({ message: "Please sign in again to use Messages." });
  }
  next();
}, requireDatabase, handle(async (req, res, next) => {
  const { userId, email } = req.authClaims;
  const account = await User.findOne({ _id: userId, email }).select("name").lean();
  if (!account) return res.status(401).json({ message: "Please sign in again to use Messages." });
  req.studentId = account._id;
  req.studentName = account.name;
  next();
}));

const limitByStudent = (limit) => rateLimit({
  windowMs: 60_000,
  limit,
  keyGenerator: (req) => String(req.studentId),
  message: { message: "Too many requests. Please try again in a minute." },
});

const limitSends = limitByStudent(30);
const limitDevices = limitByStudent(20);
router.put("/push-device", limitDevices, handle(async (req, res) => {
  const { token, group } = req.body || {};
  const expiresAt = new Date(req.authClaims.exp * 1000);
  if (!isPushToken(token) || typeof group !== "boolean" || !(expiresAt > new Date())) {
    return res.status(400).json({ message: "Could not register this iPhone for chat notifications." });
  }
  await StudentChatDevice.init();
  await StudentChatDevice.updateOne({ token }, { $set: { studentId: req.studentId, group, expiresAt } }, { upsert: true });
  res.json({ studentId: String(req.studentId) });
}));

router.delete("/push-device", limitDevices, handle(async (req, res) => {
  const { token } = req.body || {};
  if (!isPushToken(token)) return res.status(400).json({ message: "Invalid notification token." });
  await StudentChatDevice.deleteOne({ token, studentId: req.studentId });
  res.json({ removed: true });
}));

function validateMessage(req, res, next) {
  const { text, clientId } = req.body || {};
  if (typeof text !== "string" || !text.trim() || text.trim().length > 2000 ||
      typeof clientId !== "string" || !/^[a-z0-9-]{10,80}$/.test(clientId)) {
    return res.status(400).json({ message: "Enter a message of up to 2,000 characters." });
  }
  req.chatText = text.trim();
  next();
}

async function saveMessage(Model, req, fields = {}) {
  await Model.init();
  const key = { sender: req.studentId, clientId: req.body.clientId };
  try {
    const result = await Model.findOneAndUpdate(key, {
      $setOnInsert: { ...fields, text: req.chatText },
    }, { upsert: true, new: true, includeResultMetadata: true }).lean();
    return { row: result.value, inserted: Boolean(result.lastErrorObject?.upserted) };
  } catch (error) {
    if (error.code !== 11000) throw error;
    const row = await Model.findOne(key).lean();
    if (!row) throw error;
    return { row, inserted: false };
  }
}

router.get("/group", handle(async (req, res) => {
  const before = req.query.before;
  if (before !== undefined && !isObjectIdOrHexString(before)) {
    return res.status(400).json({ message: "Invalid message cursor." });
  }
  const rows = await StudentGroupMessage.find(before ? { _id: { $lt: before } } : {})
    .sort({ _id: -1 }).limit(pageSize + 1).lean();
  const page = rows.slice(0, pageSize);
  const senders = await User.find({ _id: { $in: page.map((row) => row.sender) } }).select("name").lean();
  const names = new Map(senders.map((sender) => [String(sender._id), sender.name]));
  res.json({
    canSend: true,
    messages: page.map((row) => ({
      ...message(row, req.studentId),
      senderName: names.get(String(row.sender)) || "Former student",
    })),
    next: nextMessagePage(rows),
  });
}));

router.post("/group", limitSends, validateMessage, handle(async (req, res) => {
  const { row, inserted } = await saveMessage(StudentGroupMessage, req);
  if (row.text !== req.chatText) {
    return res.status(409).json({ message: "This message ID has already been used." });
  }
  res.json({ message: { ...message(row, req.studentId), senderName: req.studentName } });
  if (inserted) void queueChatPush(req.studentId);
}));

router.get("/students", limitByStudent(30), handle(async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (q.length < 2 || q.length > 80) return res.json({ students: [] });
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matches = await User.find({ _id: { $ne: req.studentId }, name: { $regex: `^${escaped}`, $options: "i" } })
    .select("name").sort({ name: 1, _id: 1 }).limit(25).lean();
  res.json({ students: matches.map(student) });
}));

router.get("/threads", handle(async (req, res) => {
  const me = req.studentId;
  const before = req.query.before;
  if (before !== undefined && !isObjectIdOrHexString(before)) {
    return res.status(400).json({ message: "Invalid conversation cursor." });
  }
  const latest = await StudentMessage.aggregate([
    { $match: { $or: [{ sender: me }, { recipient: me }] } },
    { $sort: { _id: -1 } },
    { $group: {
      _id: { $cond: [{ $eq: ["$sender", me] }, "$recipient", "$sender"] },
      latest: { $first: "$$ROOT" },
    } },
    ...(before ? [{ $match: { "latest._id": { $lt: new Types.ObjectId(before) } } }] : []),
    { $sort: { "latest._id": -1 } },
    { $limit: pageSize + 1 },
  ]);
  const peers = await User.find({ _id: { $in: latest.slice(0, pageSize).map((row) => row._id) } }).select("name").lean();
  const names = new Map(peers.map((peer) => [String(peer._id), peer.name]));
  res.json({
    threads: latest.slice(0, pageSize).map(({ _id, latest: row }) => ({
      peer: { id: String(_id), name: names.get(String(_id)) || "Unavailable student" },
      lastMessage: message(row, me),
    })),
    next: latest.length > pageSize ? String(latest[pageSize - 1].latest._id) : null,
  });
}));

router.param("peerId", (req, res, next, peerId) => {
  if (!isObjectIdOrHexString(peerId) || req.studentId.equals(peerId)) {
    return res.status(404).json({ message: "Student not found." });
  }
  req.peerId = new Types.ObjectId(peerId);
  next();
});

router.get("/threads/:peerId", handle(async (req, res) => {
  const { studentId: me, peerId } = req;
  const before = req.query.before;
  if (before !== undefined && !isObjectIdOrHexString(before)) {
    return res.status(400).json({ message: "Invalid message cursor." });
  }
  const [peer, rows] = await Promise.all([
    User.findById(peerId).select("name").lean(),
    StudentMessage.find({
      $or: [{ sender: me, recipient: peerId }, { sender: peerId, recipient: me }],
      ...(before ? { _id: { $lt: before } } : {}),
    }).sort({ _id: -1 }).limit(pageSize + 1).lean(),
  ]);
  if (!peer && !rows.length && !before) return res.status(404).json({ message: "Student not found." });
  res.json({
    peer: peer ? student(peer) : { id: String(peerId), name: "Unavailable student" },
    canSend: Boolean(peer),
    messages: rows.slice(0, pageSize).map((row) => message(row, me)),
    next: nextMessagePage(rows),
  });
}));

router.post("/threads/:peerId", limitSends, validateMessage, handle(async (req, res) => {
  const { studentId: sender, peerId: recipient } = req;
  if (!await User.exists({ _id: recipient })) return res.status(404).json({ message: "Student not found." });

  const { row, inserted } = await saveMessage(StudentMessage, req, { recipient });
  if (!row.recipient.equals(recipient) || row.text !== req.chatText) {
    return res.status(409).json({ message: "This message ID has already been used." });
  }
  res.json({ message: message(row, sender) });
  if (inserted) void queueChatPush(sender, recipient);
}));

module.exports = router;
