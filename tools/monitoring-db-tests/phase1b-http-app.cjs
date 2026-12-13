'use strict';
// Controlled loopback application only. No .env, business app, or customer data.
const express = require('express');
const app = express();
app.get('/ok', (req, res) => res.json({ controlledTest: true }));
app.get('/failure', (req, res) => res.status(500).json({ controlledTest: true }));
app.get('/slow', (req, res) => setTimeout(() => res.json({ controlledTest: true }), 250));
const server = app.listen(0, '127.0.0.1', () => console.log(`Phase1B port=${server.address().port}`));
process.on('SIGTERM', () => server.close());
