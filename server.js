const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const BTC_WALLET = (process.env.BTC_WALLET || 'bc1q60u99t83tl62t2nh95v5x7kfqvvhw66zne5nlrwpdwync999gypq728akh').trim();
const XMR_WALLET = (process.env.XMR_WALLET || '46A8EMim9xoWvx38vvKDqncMAMD88CmY9HH2wFKzqRtXcVaViQP7AgQZyrGKtNAt4MFPpTk7B86LuchyPkFnSYEx2EQY9yP').trim();
const BTC_TO_USD = Number(process.env.BTC_TO_USD || 95000);
const XMR_TO_USD = Number(process.env.XMR_TO_USD || 180);
const MIN_BTC_CONFIRMATIONS = Number(process.env.MIN_BTC_CONFIRMATIONS || 1);
const XMR_RPC_URL = process.env.XMR_RPC_URL || 'http://127.0.0.1:18083/json_rpc';

const PRICES = { chicken: 18, sheep: 325 };
const DAILY_PROFIT = { chicken: 0.08, sheep: 1.40 };
const WAIT_DURATION_MS = 30 * 60 * 1000; // 30 دقيقة

const DB_FILE = path.join(__dirname, 'db.json');

function loadDB() {
  if (!fs.existsSync(DB_FILE)) {
    const initial = { users: {} };
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2), 'utf8');
    return initial;
  }
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (e) {
    return { users: {} };
  }
}

function saveDB(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
}

function isTxidUsedAnywhere(db, txid) {
  const target = txid.trim().toLowerCase();
  for (const email of Object.keys(db.users)) {
    const u = db.users[email];
    for (const o of (u.pendingOrders || [])) {
      if ((o.txid || '').toLowerCase() === target) {
        return true;
      }
    }
  }
  return false;
}

// التحقق الفعلي من معاملة BTC عبر واجهة Mempool.space أو Blockstream
async function verifyBtcTransaction(txid, expectedUsd) {
  const cleanTx = txid.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanTx)) {
    return { valid: false, reason: 'صيغة معرف معاملة BTC غير صحيحة' };
  }

  let txData = null;
  let tipHeight = null;

  try {
    const txRes = await fetch(`https://mempool.space/api/tx/${cleanTx}`);
    if (txRes.ok) {
      txData = await txRes.json();
      const tipRes = await fetch('https://mempool.space/api/blocks/tip/height');
      if (tipRes.ok) tipHeight = Number(await tipRes.text());
    }
  } catch (e) {}

  if (!txData) {
    try {
      const txRes2 = await fetch(`https://blockstream.info/api/tx/${cleanTx}`);
      if (txRes2.ok) {
        txData = await txRes2.json();
        const tipRes2 = await fetch('https://blockstream.info/api/blocks/tip/height');
        if (tipRes2.ok) tipHeight = Number(await tipRes2.text());
      }
    } catch (e) {}
  }

  if (!txData || !Array.isArray(txData.vout)) {
    return { valid: false, reason: 'لم يتم العثور على معاملة BTC على البلوكشين' };
  }

  let confirmations = 0;
  if (txData.status && txData.status.confirmed && typeof txData.status.block_height === 'number' && typeof tipHeight === 'number') {
    confirmations = Math.max(1, tipHeight - txData.status.block_height + 1);
  }

  if (confirmations < MIN_BTC_CONFIRMATIONS) {
    return { valid: false, reason: `عدد تأكيدات BTC (${confirmations}) أقل من المطلوب (${MIN_BTC_CONFIRMATIONS})` };
  }

  let receivedSats = 0;
  for (const out of txData.vout) {
    if (out.scriptpubkey_address === BTC_WALLET) {
      receivedSats += Number(out.value || 0);
    }
  }

  const receivedBtc = receivedSats / 1e8;
  const receivedUsd = receivedBtc * BTC_TO_USD;

  if (receivedUsd + 0.01 < expectedUsd * 0.95) {
    return {
      valid: false,
      reason: `المبلغ الواصل ($${receivedUsd.toFixed(2)}) أقل من المطلوب ($${expectedUsd.toFixed(2)})`
    };
  }

  return { valid: true, reason: `تم تأكيد معاملة BTC (${confirmations} تأكيد)` };
}

// التحقق الفعلي من معاملة XMR عبر monero-wallet-rpc
async function verifyXmrTransaction(txid, expectedUsd) {
  const cleanTx = txid.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanTx)) {
    return { valid: false, reason: 'صيغة معرف معاملة XMR غير صحيحة' };
  }

  try {
    const resp = await fetch(XMR_RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: '0',
        method: 'get_transfer_by_txid',
        params: { txid: cleanTx }
      })
    });

    if (!resp.ok) {
      return { valid: false, reason: 'تعذر الاتصال بخدمة Monero Wallet RPC' };
    }

    const data = await resp.json();
    const transfer = data.result && (data.result.transfer || (data.result.transfers && data.result.transfers[0]));

    if (!transfer) {
      return { valid: false, reason: 'لم يتم العثور على تحويل XMR وارد إلى المحفظة' };
    }

    const confirmations = Number(transfer.confirmations || 0);
    if (confirmations < 1) {
      return { valid: false, reason: 'معاملة XMR لم تحصل على تأكيد بعد' };
    }

    const receivedXmr = Number(transfer.amount || 0) / 1e12;
    const receivedUsd = receivedXmr * XMR_TO_USD;

    if (receivedUsd + 0.01 < expectedUsd * 0.95) {
      return {
        valid: false,
        reason: `قيمة XMR الواصلة ($${receivedUsd.toFixed(2)}) أقل من المطلوب ($${expectedUsd.toFixed(2)})`
      };
    }

    return { valid: true, reason: `تم تأكيد تحويل XMR (${confirmations} تأكيد)` };
  } catch (err) {
    return { valid: false, reason: 'عقدة/محفظة Monero RPC غير متصلة حالياً' };
  }
}

async function processPendingOrders(db) {
  let changed = false;
  const now = Date.now();

  for (const email of Object.keys(db.users)) {
    const user = db.users[email];
    user.pendingOrders = user.pendingOrders || [];
    user.transactions = user.transactions || [];

    for (const order of user.pendingOrders) {
      if (order.status === 'pending' && now >= order.expiresAt) {
        changed = true;
        const timeStr = new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });

        let checkResult = { valid: false, reason: 'عملة غير مدعومة' };
        if (order.coin === 'BTC') {
          checkResult = await verifyBtcTransaction(order.txid, order.amount);
        } else if (order.coin === 'XMR') {
          checkResult = await verifyXmrTransaction(order.txid, order.amount);
        }

        if (checkResult.valid) {
          order.status = 'approved';
          order.decisionReason = checkResult.reason;

          if (order.mode === 'buy_chicken') {
            user.chickens = Number(user.chickens || 0) + Number(order.qty || 1);
            user.transactions.unshift({
              label: `✅ مقبول تلقائياً (${order.coin}) - إضافة ${order.qty} دجاجة`,
              amount: `$${Number(order.amount).toFixed(2)}`,
              positive: true,
              time: timeStr
            });
          } else if (order.mode === 'buy_sheep') {
            user.sheep = Number(user.sheep || 0) + Number(order.qty || 1);
            user.transactions.unshift({
              label: `✅ مقبول تلقائياً (${order.coin}) - إضافة ${order.qty} رأس غنم`,
              amount: `$${Number(order.amount).toFixed(2)}`,
              positive: true,
              time: timeStr
            });
          } else {
            user.balance = Number((Number(user.balance || 0) + Number(order.amount)).toFixed(2));
            user.transactions.unshift({
              label: `✅ إيداع مقبول تلقائياً عبر ${order.coin}`,
              amount: `+$${Number(order.amount).toFixed(2)}`,
              positive: true,
              time: timeStr
            });
          }
        } else {
          order.status = 'rejected';
          order.decisionReason = checkResult.reason;
          user.transactions.unshift({
            label: `❌ مرفوض تلقائياً (${order.coin}) - ${checkResult.reason}`,
            amount: `$${Number(order.amount).toFixed(2)}`,
            positive: false,
            time: timeStr
          });
        }
      }
    }
  }

  if (changed) {
    saveDB(db);
  }
}

setInterval(async () => {
  const db = loadDB();
  await processPendingOrders(db);
}, 15000);

app.post('/api/register', (req, res) => {
  const { fullName, email, password } = req.body || {};
  if (!fullName || !email || !password || String(password).length < 6) {
    return res.status(400).json({ error: 'يرجى إدخال جميع البيانات بشكل صحيح (كلمة المرور 6 أحرف فأكثر).' });
  }

  const cleanEmail = String(email).trim().toLowerCase();
  const db = loadDB();

  if (db.users[cleanEmail]) {
    return res.status(409).json({ error: 'هذا البريد الإلكتروني مسجل مسبقاً.' });
  }

  db.users[cleanEmail] = {
    fullName: String(fullName).trim(),
    email: cleanEmail,
    password: String(password),
    balance: 0,
    chickens: 0,
    sheep: 0,
    profits: 0,
    transactions: [],
    pendingOrders: []
  };
  saveDB(db);

  return res.json({ message: 'تم إنشاء الحساب بنجاح', email: cleanEmail });
});

app.post('/api/login', (req, res) => {
  const { email, password } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();
  const db = loadDB();
  const user = db.users[cleanEmail];

  if (!user || user.password !== String(password || '')) {
    return res.status(401).json({ error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة.' });
  }

  return res.json({ message: 'تم تسجيل الدخول بنجاح', email: cleanEmail });
});

app.get('/api/user', async (req, res) => {
  const cleanEmail = String(req.query.email || '').trim().toLowerCase();
  if (!cleanEmail) {
    return res.status(400).json({ error: 'البريد الإلكتروني مطلوب.' });
  }

  const db = loadDB();
  const user = db.users[cleanEmail];
  if (!user) {
    return res.status(404).json({ error: 'المستخدم غير موجود.' });
  }

  await processPendingOrders(db);
  const freshUser = db.users[cleanEmail];

  return res.json({
    fullName: freshUser.fullName,
    email: freshUser.email,
    balance: Number(freshUser.balance || 0),
    chickens: Number(freshUser.chickens || 0),
    sheep: Number(freshUser.sheep || 0),
    profits: Number(freshUser.profits || 0),
    transactions: freshUser.transactions || [],
    pendingOrders: freshUser.pendingOrders || [],
    wallets: { btc: BTC_WALLET, xmr: XMR_WALLET },
    serverNow: Date.now()
  });
});

app.post('/api/crypto-order', (req, res) => {
  const { email, mode, coin, amount, qty, txid } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanTx = String(txid || '').trim();
  const cleanCoin = String(coin || '').toUpperCase();

  if (!cleanEmail || !cleanTx || !['BTC', 'XMR'].includes(cleanCoin)) {
    return res.status(400).json({ error: 'بيانات الطلب غير مكتملة.' });
  }

  const db = loadDB();
  const user = db.users[cleanEmail];
  if (!user) {
    return res.status(404).json({ error: 'يرجى تسجيل الدخول أولاً.' });
  }

  if (isTxidUsedAnywhere(db, cleanTx)) {
    return res.status(400).json({ error: 'معرف المعاملة (TXID) هذا مستخدم مسبقاً.' });
  }

  let finalAmount = 0;
  let finalQty = 0;
  let title = '';

  if (mode === 'buy_chicken') {
    finalQty = Math.max(1, parseInt(qty || 1, 10));
    finalAmount = finalQty * PRICES.chicken;
    title = `شراء ${finalQty} دجاجة`;
  } else if (mode === 'buy_sheep') {
    finalQty = Math.max(1, parseInt(qty || 1, 10));
    finalAmount = finalQty * PRICES.sheep;
    title = `شراء ${finalQty} رأس غنم`;
  } else {
    finalAmount = Number(amount);
    if (isNaN(finalAmount) || finalAmount <= 0) {
      return res.status(400).json({ error: 'يرجى إدخال مبلغ صحيح بالدولار.' });
    }
    title = 'إيداع رصيد في المحفظة';
  }

  const now = Date.now();
  const expiresAt = now + WAIT_DURATION_MS;
  const timeStr = new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });

  const order = {
    id: 'ORD-' + Math.floor(100000 + Math.random() * 900000),
    mode: mode || 'deposit',
    title,
    qty: finalQty,
    amount: Number(finalAmount.toFixed(2)),
    coin: cleanCoin,
    txid: cleanTx,
    status: 'pending',
    decisionReason: 'قيد التحقق على الشبكة لمدة 30 دقيقة',
    createdAt: now,
    expiresAt,
    timeStr
  };

  user.pendingOrders = user.pendingOrders || [];
  user.transactions = user.transactions || [];
  user.pendingOrders.unshift(order);
  user.transactions.unshift({
    label: `⏳ قيد الانتظار (30 دقيقة): ${title} عبر ${cleanCoin}`,
    amount: `$${order.amount.toFixed(2)}`,
    positive: true,
    time: timeStr
  });

  saveDB(db);
  return res.json({ message: 'تم إرسال الطلب إلى قائمة الانتظار لمدة 30 دقيقة', order });
});

app.post('/api/purchase-balance', (req, res) => {
  const { email, type, qty } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();
  const count = Math.max(1, parseInt(qty || 1, 10));

  if (!['chicken', 'sheep'].includes(type)) {
    return res.status(400).json({ error: 'نوع الأصل غير صالح.' });
  }

  const db = loadDB();
  const user = db.users[cleanEmail];
  if (!user) {
    return res.status(404).json({ error: 'المستخدم غير موجود.' });
  }

  const cost = count * PRICES[type];
  if (Number(user.balance || 0) < cost) {
    return res.status(400).json({ error: 'رصيدك المتاح غير كافٍ لإتمام الشراء.' });
  }

  const timeStr = new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
  user.balance = Number((Number(user.balance) - cost).toFixed(2));
  if (type === 'chicken') user.chickens = Number(user.chickens || 0) + count;
  else user.sheep = Number(user.sheep || 0) + count;

  const labelName = type === 'chicken' ? `${count} دجاجة` : `${count} رأس غنم`;
  user.transactions.unshift({
    label: `شراء ${labelName} من رصيد المحفظة`,
    amount: `-$${cost.toFixed(2)}`,
    positive: false,
    time: timeStr
  });

  saveDB(db);
  return res.json({ message: 'تم الشراء بنجاح' });
});

app.post('/api/simulate-day', (req, res) => {
  const { email } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();
  const db = loadDB();
  const user = db.users[cleanEmail];
  if (!user) return res.status(404).json({ error: 'المستخدم غير موجود.' });

  const daily = Number(((Number(user.chickens || 0) * DAILY_PROFIT.chicken) + (Number(user.sheep || 0) * DAILY_PROFIT.sheep)).toFixed(2));
  if (daily <= 0) {
    return res.status(400).json({ error: 'لا توجد مواشٍ نشطة في حظيرتك حالياً.' });
  }

  const timeStr = new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
  user.profits = Number((Number(user.profits || 0) + daily).toFixed(2));
  user.transactions.unshift({
    label: 'أرباح إنتاج يومي (24 ساعة)',
    amount: `+$${daily.toFixed(2)}`,
    positive: true,
    time: timeStr
  });

  saveDB(db);
  return res.json({ message: 'تمت إضافة الأرباح اليومية', daily });
});

app.post('/api/collect-profits', (req, res) => {
  const { email } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();
  const db = loadDB();
  const user = db.users[cleanEmail];
  if (!user) return res.status(404).json({ error: 'المستخدم غير موجود.' });

  const profits = Number(user.profits || 0);
  if (profits <= 0) {
    return res.status(400).json({ error: 'لا توجد أرباح متراكمة للسحب.' });
  }

  const timeStr = new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
  user.balance = Number((Number(user.balance || 0) + profits).toFixed(2));
  user.profits = 0;
  user.transactions.unshift({
    label: 'تحويل الأرباح إلى الرصيد المتاح',
    amount: `+$${profits.toFixed(2)}`,
    positive: true,
    time: timeStr
  });

  saveDB(db);
  return res.json({ message: 'تم تحويل الأرباح بنجاح' });
});

app.listen(PORT, () => {
  console.log(`Digital Wealth Farm Server running on http://localhost:${PORT}`);
});
