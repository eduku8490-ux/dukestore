require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');
const admin = require('firebase-admin');
const requireAdmin = require('./middleware/requireAdmin');

const app = express();
const PORT = process.env.PORT || 3000;

let db = null;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
      });
    }
    db = admin.firestore();
    console.log('Firestore connected');
  } else {
    console.warn('FIREBASE_SERVICE_ACCOUNT not set');
  }
} catch (err) {
  console.error('Firebase init error:', err.message);
}

const CAMPUSES = [
  { id: 'UG', name: 'University of Ghana (Legon)', region: 'Greater Accra', type: 'public' },
  { id: 'KNUST', name: 'KNUST (Kumasi)', region: 'Ashanti', type: 'public' },
  { id: 'UCC', name: 'University of Cape Coast (UCC)', region: 'Central', type: 'public' },
  { id: 'UENR', name: 'UENR (Sunyani)', region: 'Bono', type: 'public' },
  { id: 'UDS_TAMALE', name: 'UDS - Tamale / Nyankpala', region: 'Northern', type: 'public' },
  { id: 'SDD_UBIDS', name: 'SDD-UBIDS (Wa)', region: 'Upper West', type: 'public' },
  { id: 'PU', name: 'Pentecost University (Sowutuom)', region: 'Greater Accra', type: 'private' },
  { id: 'KAAF', name: 'KAAF University College', region: 'Central', type: 'private' },
  { id: 'WUCA', name: 'Wisconsin International University', region: 'Greater Accra', type: 'private' },
  { id: 'NTC', name: 'Nursing & Midwifery Training Colleges', region: 'Nationwide', type: 'health' },
  { id: 'ALL_GHANA', name: 'Sell on Dukes / Public Vendor', region: 'Nationwide', type: 'business' }
];

const CATEGORIES = [
  'Phones & Tablets',
  'Laptops & Electronics',
  'Fashion & Thrift',
  'Beauty & Hair',
  'Food & Snacks',
  'Books & Stationery',
  'Hostel & Room Essentials',
  'Services & Repairs'
];

// Verify Firebase ID token for seller routes
async function requireSeller(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    if (!token) {
      return res.status(401).json({ error: 'Seller sign-in required.' });
    }
    const decoded = await admin.auth().verifyIdToken(token, true);
    req.user = decoded;
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired session.' });
  }
}

// --------------------------------------------------
// 1. PAYSTACK WEBHOOK (Must come BEFORE express.json)
// --------------------------------------------------
app.post('/api/webhooks/paystack', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const secret = process.env.PAYSTACK_SECRET_KEY || '';
    const hash = crypto
      .createHmac('sha512', secret)
      .update(req.body)
      .digest('hex');

    if (hash !== req.headers['x-paystack-signature']) {
      return res.status(401).send('Invalid signature');
    }

    const event = JSON.parse(req.body.toString('utf8'));
    if (event.event === 'charge.success' && db) {
      const ref = event.data.reference;
      const amountPaidGhs = event.data.amount / 100;

      const groupRef = db.collection('paymentGroups').doc(ref);
      await db.runTransaction(async (t) => {
        const groupSnap = await t.get(groupRef);
        if (!groupSnap.exists) return;
        const groupData = groupSnap.data();
        if (groupData.status === 'PAID') return;

        t.update(groupRef, {
          status: 'PAID',
          paidAmount: amountPaidGhs,
          paidAt: admin.firestore.FieldValue.serverTimestamp()
        });

        const orderIds = groupData.orderIds || [];
        for (const orderId of orderIds) {
          const orderRef = db.collection('orders').doc(orderId);
          t.update(orderRef, {
            status: 'PAID_ESCROW',
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
          });
        }
      });
    }

    return res.sendStatus(200);
  } catch (err) {
    console.error('Webhook error:', err);
    return res.sendStatus(500);
  }
});

app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// --------------------------------------------------
// 2. PROTECTED ADMIN ROUTES (Outside public/)
// --------------------------------------------------
app.get('/dukes-ops', requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, 'private_admin', 'dashboard.html'));
});

app.get('/api/admin/overview', requireAdmin, async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'Database not ready' });
    const [pendingSellers, payouts, orders] = await Promise.all([
      db.collection('users').where('verified', '==', false).limit(50).get(),
      db.collection('payouts').where('status', '==', 'pending').limit(50).get(),
      db.collection('orders').where('status', '==', 'PAID_ESCROW').limit(50).get()
    ]);
    res.json({
      pendingVerifications: pendingSellers.size,
      pendingPayouts: payouts.size,
      escrowOrders: orders.size
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --------------------------------------------------
// 3. CONFIG & CATALOG ROUTES
// --------------------------------------------------
app.get('/api/config', (req, res) => {
  res.json({
    paystackPublicKey: (process.env.PAYSTACK_PUBLIC_KEY || '').trim(),
    firebaseReady: !!db,
    firebaseWebConfig: {
      apiKey: process.env.FIREBASE_WEB_API_KEY || '',
      authDomain: process.env.FIREBASE_AUTH_DOMAIN || '',
      projectId: process.env.FIREBASE_PROJECT_ID || '',
      storageBucket: process.env.FIREBASE_STORAGE_BUCKET || ''
    },
    campuses: CAMPUSES,
    categories: CATEGORIES
  });
});

app.get('/api/products', async (req, res) => {
  try {
    if (!db) return res.json({ products: [] });
    const { campus, category, q, flash } = req.query;

    let query = db.collection('products').where('status', '==', 'active');
    if (category && category !== 'ALL') {
      query = query.where('category', '==', category);
    }
    if (flash === 'true') {
      query = query.where('isFlashSale', '==', true);
    }

    const snap = await query.limit(120).get();
    let products = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));

    if (campus && campus !== 'ALL') {
      products = products.filter(p => p.campus === campus || p.campus === 'ALL_GHANA');
    }

    if (q) {
      const term = q.toLowerCase();
      products = products.filter(p =>
        (p.title || '').toLowerCase().includes(term) ||
        (p.description || '').toLowerCase().includes(term)
      );
    }

    res.json({ products });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --------------------------------------------------
// 4. SELLER ONBOARDING, PRODUCTS & ORDERS
// --------------------------------------------------
app.post('/api/seller/profile', requireSeller, async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'Database not ready' });
    const { sellerType, storeName, campus, momoNumber } = req.body;
    if (!storeName || !momoNumber) {
      return res.status(400).json({ error: 'Store name and MoMo number are required.' });
    }
    const uid = req.user.uid;
    await db.collection('users').doc(uid).set({
      uid,
      email: req.user.email || '',
      role: 'seller',
      sellerType: sellerType === 'BUSINESS' ? 'BUSINESS' : 'STUDENT',
      storeName: String(storeName).trim(),
      campus: campus || 'ALL_GHANA',
      momoNumber: String(momoNumber).trim(),
      verified: false,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/products', requireSeller, async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'Database not ready' });
    const { title, description, price, oldPrice, stock, campus, category, condition, image } = req.body;
    const numericPrice = Number(price);
    if (!title || !Number.isFinite(numericPrice) || numericPrice <= 0) {
      return res.status(400).json({ error: 'Valid title and price are required.' });
    }

    const uid = req.user.uid;
    const userSnap = await db.collection('users').doc(uid).get();
    const userData = userSnap.exists ? userSnap.data() : {};

    const docRef = await db.collection('products').add({
      sellerId: uid,
      sellerName: userData.storeName || req.user.email || 'Dukes Vendor',
      sellerType: userData.sellerType || 'STUDENT',
      title: String(title).trim(),
      description: String(description || '').trim(),
      price: numericPrice,
      oldPrice: oldPrice ? Number(oldPrice) : null,
      stock: Math.max(1, parseInt(stock || 1, 10)),
      campus: campus || userData.campus || 'ALL_GHANA',
      category: category || 'Fashion & Thrift',
      condition: condition || 'Brand New',
      image: typeof image === 'string' && image.startsWith('http') ? image : '',
      status: 'active',
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    res.json({ success: true, id: docRef.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/seller/orders', requireSeller, async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'Database not ready' });
    const snap = await db.collection('orders')
      .where('sellerId', '==', req.user.uid)
      .limit(50)
      .get();
    const orders = snap.docs.map(d => {
      const data = d.data();
      // Never expose buyer deliveryPin to seller before handover
      const { deliveryPin, ...safe } = data;
      return { id: d.id, ...safe };
    });
    res.json({ orders });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --------------------------------------------------
// 5. BUYER ORDER LOOKUP (Shows 4-digit Delivery PIN)
// --------------------------------------------------
app.get('/api/orders/lookup', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'Database not ready' });
    const email = String(req.query.email || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ error: 'Email is required.' });

    const snap = await db.collection('orders')
      .where('buyerEmail', '==', email)
      .limit(30)
      .get();

    const orders = snap.docs.map(d => {
      const data = d.data();
      return {
        id: d.id,
        paymentRef: data.paymentRef,
        sellerName: data.sellerName,
        items: data.items,
        subtotal: data.subtotal,
        status: data.status,
        pickupPoint: data.pickupPoint,
        deliveryPin: data.status === 'COMPLETED' ? undefined : data.deliveryPin
      };
    });
    res.json({ orders });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --------------------------------------------------
// 6. MULTI-VENDOR CHECKOUT (Atomic Stock Check + Split)
// --------------------------------------------------
app.post('/api/orders/checkout', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'Database not ready' });
    const { buyerEmail, buyerPhone, buyerCampus, pickupPoint, items } = req.body;
    const normalizedEmail = String(buyerEmail || '').trim().toLowerCase();
    if (!normalizedEmail || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Email and cart items are required.' });
    }

    const paymentRef = 'DCS-' + Date.now() + '-' + Math.floor(Math.random() * 10000);
    const result = await db.runTransaction(async (t) => {
      const bySeller = {};
      let grandSubtotal = 0;

      for (const item of items) {
        const qty = Math.max(1, parseInt(item.qty || 1, 10));
        const pRef = db.collection('products').doc(item.productId);
        const pSnap = await t.get(pRef);
        if (!pSnap.exists) continue;

        const product = pSnap.data();
        const currentStock = Number(product.stock ?? 1);
        if (currentStock < qty) {
          throw new Error(`Insufficient stock for ${product.title}`);
        }

        const lineTotal = Number(product.price) * qty;
        grandSubtotal += lineTotal;

        const sId = product.sellerId || 'unknown';
        if (!bySeller[sId]) {
          bySeller[sId] = { sellerId: sId, sellerName: product.sellerName || 'Dukes Vendor', items: [], subtotal: 0 };
        }
        bySeller[sId].items.push({
          productId: item.productId,
          title: product.title,
          price: Number(product.price),
          qty
        });
        bySeller[sId].subtotal += lineTotal;

        const remaining = currentStock - qty;
        t.update(pRef, {
          stock: remaining,
          status: remaining <= 0 ? 'sold_out' : product.status
        });
      }

      if (grandSubtotal <= 0) {
        throw new Error('No valid products found in cart.');
      }

      const buyerFee = 3;
      const totalAmount = grandSubtotal + buyerFee;
      const orderIds = [];

      for (const sId of Object.keys(bySeller)) {
        const group = bySeller[sId];
        const orderRef = db.collection('orders').doc();
        const deliveryPin = String(Math.floor(1000 + Math.random() * 9000));
        const commission = Number((group.subtotal * 0.06).toFixed(2));

        t.set(orderRef, {
          paymentRef,
          buyerEmail: normalizedEmail,
          buyerPhone: buyerPhone || '',
          buyerCampus: buyerCampus || 'ALL_GHANA',
          pickupPoint: pickupPoint || '',
          sellerId: sId,
          sellerName: group.sellerName,
          items: group.items,
          subtotal: group.subtotal,
          commission,
          sellerNet: Number((group.subtotal - commission).toFixed(2)),
          deliveryPin,
          status: 'PENDING_PAYMENT',
          createdAt: admin.firestore.FieldValue.serverTimestamp()
        });
        orderIds.push(orderRef.id);
      }

      t.set(db.collection('paymentGroups').doc(paymentRef), {
        buyerEmail: normalizedEmail,
        totalAmount,
        buyerFee,
        orderIds,
        status: 'PENDING',
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      return { paymentRef, totalAmount, buyerFee, orderIds };
    });

    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --------------------------------------------------
// 7. CONFIRM DELIVERY WITH 4-DIGIT PIN (Escrow Release)
// --------------------------------------------------
app.post('/api/orders/confirm-delivery', requireSeller, async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'Database not ready' });
    const { orderId, deliveryPin } = req.body;
    if (!orderId || !deliveryPin) {
      return res.status(400).json({ error: 'Order ID and 4-digit PIN are required.' });
    }

    const orderRef = db.collection('orders').doc(orderId);
    const result = await db.runTransaction(async (t) => {
      const orderSnap = await t.get(orderRef);
      if (!orderSnap.exists) throw new Error('Order not found');
      const order = orderSnap.data();

      if (order.sellerId !== req.user.uid) {
        throw new Error('You are not authorized to release this order.');
      }
      if (order.status !== 'PAID_ESCROW') {
        throw new Error('Order is not in escrow or already completed.');
      }
      if (String(order.deliveryPin) !== String(deliveryPin).trim()) {
        throw new Error('Invalid 4-digit Delivery PIN.');
      }

      t.update(orderRef, {
        status: 'COMPLETED',
        completedAt: admin.firestore.FieldValue.serverTimestamp()
      });

      const sellerRef = db.collection('users').doc(order.sellerId);
      t.set(sellerRef, {
        walletBalance: admin.firestore.FieldValue.increment(order.sellerNet)
      }, { merge: true });

      const ledgerRef = db.collection('ledgerEntries').doc();
      t.set(ledgerRef, {
        type: 'ESCROW_RELEASE',
        orderId,
        sellerId: order.sellerId,
        amount: order.sellerNet,
        commission: order.commission,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      return { released: order.sellerNet };
    });

    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`DUKESCAMPUSSTORE running on port ${PORT}`);
});
