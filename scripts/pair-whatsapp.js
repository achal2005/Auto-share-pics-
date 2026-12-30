#!/usr/bin/env node
// Connects WhatsApp: shows the QR code here and waits until you have scanned it.
//
//   node scripts/pair-whatsapp.js

const axios = require('axios');
const qrcode = require('qrcode-terminal');
const { readEnv } = require('./env');

const env = readEnv();
const API = env.EVOLUTION_SERVER_URL || 'http://localhost:8080';
const KEY = env.EVOLUTION_API_KEY;
const NAME = env.EVOLUTION_INSTANCE_NAME || 'autoshare';

if (!KEY) {
  console.error('EVOLUTION_API_KEY is empty in .env');
  process.exit(1);
}

const client = axios.create({
  baseURL: API,
  headers: { apikey: KEY, 'Content-Type': 'application/json' },
  timeout: 15000,
  validateStatus: () => true,
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ensureInstance() {
  const list = await client.get('/instance/fetchInstances');
  if (list.data.some((i) => i.name === NAME)) {
    console.log(`Instance "${NAME}" already exists.`);
    return;
  }
  console.log(`Creating instance "${NAME}"...`);
  const created = await client.post('/instance/create', {
    instanceName: NAME,
    integration: 'WHATSAPP-BAILEYS',
    qrcode: true,
  });
  if (created.status >= 400) {
    console.error('Create failed:', created.status, created.data);
    process.exit(1);
  }
}

async function getStatus() {
  const r = await client.get(`/instance/connectionState/${NAME}`);
  return r.data?.instance?.state || r.data?.state || 'unknown';
}

async function fetchQr() {
  const r = await client.get(`/instance/connect/${NAME}`);
  const body = r.data || {};
  // `code` is the raw text to encode; `base64` is a PNG a terminal can't show.
  const qr = body.code || body.qrcode?.code;
  return { state: body.state || body.instance?.state, qr };
}

async function main() {
  console.log(`Talking to Evolution API at ${API}`);
  await ensureInstance();

  const start = Date.now();
  const TIMEOUT_MS = 5 * 60 * 1000;
  let lastState = '';
  let lastQr = '';

  while (Date.now() - start < TIMEOUT_MS) {
    const state = await getStatus();
    if (state !== lastState) {
      console.log(`state: ${state}`);
      lastState = state;
    }
    if (state === 'open') {
      console.log('Paired successfully.');
      return;
    }
    const { qr } = await fetchQr();
    if (qr && qr !== lastQr) { // WhatsApp replaces the code every ~20-60 s
      console.log('\nScan this QR with WhatsApp -> Linked Devices -> Link a Device:\n');
      qrcode.generate(qr, { small: true });
      lastQr = qr;
    }
    await sleep(2000);
  }
  console.error('Timed out waiting for pairing. Check evolution-api logs.');
  process.exit(1);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
