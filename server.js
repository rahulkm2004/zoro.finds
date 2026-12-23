require('dotenv').config();
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db.js');

let Razorpay;
try {
  Razorpay = require('razorpay');
} catch (e) {
  console.warn('Razorpay package not found, please run npm install razorpay');
}

const PORT = process.env.PORT || 3000;
const MIME_TYPES = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf'
};

// Helper to parse JSON request body
function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk.toString();
      if (body.length > 1e6) {
        req.connection.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

// Helper to send JSON responses
function sendJSON(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, 'http://' + req.headers.host);
  const pathname = parsedUrl.pathname;

    // Handle /favicon.ico cleanly
    if (req.method === 'GET' && pathname === '/favicon.ico') {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="10" fill="#080808"/><text x="32" y="45" text-anchor="middle" font-family="Arial Black,sans-serif" font-weight="900" font-size="36" fill="#ffffff">Z</text></svg>';
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=604800' });
      return res.end(svg);
    }

    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Key'
      });
      return res.end();
    }

  // Helper: Verify Admin Authorization
  function verifyAdminAuth(request) {
    const authHeader = request.headers['authorization'] || '';
    const adminKey = request.headers['x-admin-key'] || (authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '');
    const expectedKey = process.env.ADMIN_API_KEY || 'zoro-admin-secret-2026';
    return !!(adminKey && adminKey === expectedKey);
  }

  // -------------------------------------------------------------------------
  // API ROUTE: POST /api/admin/auth/verify
  // -------------------------------------------------------------------------
  if (req.method === 'POST' && pathname === '/api/admin/auth/verify') {
    if (!verifyAdminAuth(req)) {
      return sendJSON(res, 401, { success: false, error: 'Unauthorized: Invalid admin key' });
    }
    return sendJSON(res, 200, { success: true, message: 'Admin authenticated successfully' });
  }

  // -------------------------------------------------------------------------
  // API ROUTE: GET /api/admin/products
  // Fetches full inventory with status, sale source, and linked order ID
  // -------------------------------------------------------------------------
  if (req.method === 'GET' && pathname === '/api/admin/products') {
    if (!verifyAdminAuth(req)) {
      return sendJSON(res, 401, { success: false, error: 'Unauthorized: Invalid admin key' });
    }
    try {
      const products = db.getAllProductsForAdmin();
      return sendJSON(res, 200, {
        success: true,
        count: products.length,
        products
      });
    } catch (err) {
      return sendJSON(res, 500, { success: false, error: err.message });
    }
  }

  // -------------------------------------------------------------------------
  // API ROUTE: POST /api/admin/products
  // Manually add a new Jacket or Hoodie to catalogue
  // -------------------------------------------------------------------------
  if (req.method === 'POST' && pathname === '/api/admin/products') {
    if (!verifyAdminAuth(req)) {
      return sendJSON(res, 401, { success: false, error: 'Unauthorized: Invalid admin key' });
    }
    try {
      const data = await parseBody(req);
      const newProduct = db.addProduct(data);
      return sendJSON(res, 201, {
        success: true,
        message: 'Product added successfully',
        product: newProduct
      });
    } catch (err) {
      const isDuplicate = err.message.includes('already exists');
      return sendJSON(res, isDuplicate ? 409 : 400, {
        success: false,
        error: err.message
      });
    }
  }

  // -------------------------------------------------------------------------
  // API ROUTE: POST /api/admin/products/status or PATCH
  // Update product status (e.g. mark SOLD_OUT for INSTAGRAM_DM sale, or restore AVAILABLE)
  // -------------------------------------------------------------------------
  if ((req.method === 'POST' || req.method === 'PATCH') && pathname === '/api/admin/products/status') {
    if (!verifyAdminAuth(req)) {
      return sendJSON(res, 401, { success: false, error: 'Unauthorized: Invalid admin key' });
    }
    try {
      const data = await parseBody(req);
      const { id, status, sale_source } = data;
      if (!id || !status) {
        return sendJSON(res, 400, { success: false, error: 'Missing product id or status' });
      }
      const updated = db.updateProductStatus(id, status, sale_source);
      return sendJSON(res, 200, {
        success: true,
        message: `Product status updated to ${status}`,
        product: updated
      });
    } catch (err) {
      return sendJSON(res, 400, { success: false, error: err.message });
    }
  }

  // -------------------------------------------------------------------------
  // API ROUTE: DELETE /api/admin/products
  // -------------------------------------------------------------------------
  if (req.method === 'DELETE' && (pathname === '/api/admin/products' || pathname.startsWith('/api/admin/products/'))) {
    if (!verifyAdminAuth(req)) {
      return sendJSON(res, 401, { success: false, error: 'Unauthorized: Invalid admin key' });
    }
    try {
      const id = pathname.startsWith('/api/admin/products/') 
        ? pathname.replace('/api/admin/products/', '')
        : (await parseBody(req)).id;
      const success = db.deleteProduct(id);
      return sendJSON(res, 200, { success, message: 'Product deleted' });
    } catch (err) {
      return sendJSON(res, 400, { success: false, error: err.message });
    }
  }

  // -------------------------------------------------------------------------
  // API ROUTE: GET /api/config
  // Returns public Razorpay Key ID (never secret)
  // -------------------------------------------------------------------------
  if (req.method === 'GET' && pathname === '/api/config') {
    return sendJSON(res, 200, {
      razorpay_key_id: process.env.RAZORPAY_KEY_ID || ''
    });
  }

  // -------------------------------------------------------------------------
  // API ROUTE: GET /api/products
  // Fetches live product catalogue from D1 / SQLite database
  // -------------------------------------------------------------------------
  if (req.method === 'GET' && pathname === '/api/products') {
    try {
      const category = parsedUrl.searchParams.get('category');
      const status = parsedUrl.searchParams.get('status');
      const products = db.getAllProducts({ category, status });
      return sendJSON(res, 200, {
        success: true,
        count: products.length,
        products
      });
    } catch (err) {
      console.error('Error fetching products from database:', err.message);
      return sendJSON(res, 500, { error: 'Failed to fetch products: ' + err.message });
    }
  }

  // -------------------------------------------------------------------------
  // API ROUTE: GET /api/orders (ADMIN PROTECTED)
  // Fetches confirmed orders from database
  // -------------------------------------------------------------------------
  if (req.method === 'GET' && pathname === '/api/orders') {
    if (!verifyAdminAuth(req)) {
      return sendJSON(res, 401, { success: false, error: 'Unauthorized: Invalid admin key' });
    }
    try {
      const orders = db.getAllOrders();
      return sendJSON(res, 200, {
        success: true,
        count: orders.length,
        orders
      });
    } catch (err) {
      console.error('Error fetching orders:', err.message);
      return sendJSON(res, 500, { error: 'Failed to fetch orders: ' + err.message });
    }
  }

  // -------------------------------------------------------------------------
  // API ROUTE: POST /api/reserve
  // Compatibility route
  // -------------------------------------------------------------------------
  if (req.method === 'POST' && pathname === '/api/reserve') {
    return sendJSON(res, 200, { success: true, expires_at: null });
  }

  // -------------------------------------------------------------------------
  // API ROUTE: POST /api/release-reservation
  // Compatibility route
  // -------------------------------------------------------------------------
  if (req.method === 'POST' && pathname === '/api/release-reservation') {
    return sendJSON(res, 200, { success: true });
  }

  // -------------------------------------------------------------------------
  // API ROUTE: POST /api/validate-cart
  // Validates cart items against real-time availability (AVAILABLE vs SOLD_OUT)
  // -------------------------------------------------------------------------
  if (req.method === 'POST' && pathname === '/api/validate-cart') {
    try {
      const data = await parseBody(req);
      const items = data.items || [];
      const validatedItems = [];
      const soldItems = [];

      const itemObjs = items.map(i => (typeof i === 'string' ? { id: i } : i)).filter(i => i && i.id);
      const check = db.checkProductsAvailability(itemObjs);

      for (const item of itemObjs) {
        const itemId = item.id;
        const prod = db.getProductById(itemId);
        const failMatch = check.soldItems.find(s =>
          String(s.id).toUpperCase() === String(itemId).toUpperCase() &&
          (!s.size || !item.size || String(s.size).toUpperCase() === String(item.size).toUpperCase())
        );

        if (failMatch) {
          soldItems.push(itemId);
          validatedItems.push({
            id: itemId,
            size: item.size || '',
            name: prod?.product_name || item.name || itemId,
            status: failMatch.status || prod?.status || 'SOLD_OUT',
            numeric_price: prod?.numeric_price || item.numericPrice || 0,
            size_stock: prod?.size_stock || null,
            available_stock: failMatch.available_stock,
            available: false,
            reason: failMatch.reason || 'SOLD_OUT',
            message: failMatch.message || 'Sorry, this item has just sold out.'
          });
        } else {
          const reqSize = item.size ? String(item.size).trim() : '';
          const availStock = (prod?.size_stock && reqSize) ? (prod.size_stock[reqSize] ?? 0) : undefined;
          validatedItems.push({
            id: prod ? prod.id : itemId,
            size: reqSize,
            quantity: Math.max(1, parseInt(item.quantity, 10) || 1),
            available_stock: availStock,
            size_stock: prod?.size_stock || null,
            name: prod ? prod.product_name : (item.name || itemId),
            status: 'AVAILABLE',
            numeric_price: prod ? prod.numeric_price : (item.numericPrice || 0),
            price: prod ? prod.price : (item.price || '₹0'),
            available: true
          });
        }
      }

      return sendJSON(res, 200, {
        valid: (soldItems.length === 0),
        items: validatedItems,
        sold_items: soldItems,
        sold_line_items: check.soldLineItems || [],
        reserved_items: []
      });
    } catch (err) {
      console.error('Error in /api/validate-cart:', err.message);
      return sendJSON(res, 500, { error: 'Validation failed: ' + err.message });
    }
  }

  // -------------------------------------------------------------------------
  // API ROUTE: POST /api/create-order
  // Checks product availability / reservation and creates a secure Razorpay order
  // -------------------------------------------------------------------------
  if (req.method === 'POST' && pathname === '/api/create-order') {
    try {
      const data = await parseBody(req);
      const items = data.items || [];
      const customer = data.customer || {};
      const sessionId = data.session_id || data.sessionId;
      const customerEmail = (customer.email || '').trim();
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

      if (!customerEmail) {
        return sendJSON(res, 400, { error: 'Email address is required to place your order.' });
      }
      if (!emailRegex.test(customerEmail)) {
        return sendJSON(res, 400, { error: 'Please enter a valid email address.' });
      }

      if (!Array.isArray(items) || items.length === 0) {
        return sendJSON(res, 400, { error: 'Invalid or empty items list' });
      }

      const itemObjs = items.map(i => (typeof i === 'string' ? { id: i } : i)).filter(i => i && i.id);

      const availCheck = db.checkProductsAvailability(itemObjs);
      if (!availCheck.available) {
        const firstFail = availCheck.soldItems[0];
        return sendJSON(res, 400, {
          error: firstFail?.message || 'Sorry, this item has just sold out.',
          sold_items: availCheck.soldItems,
          sold_line_items: availCheck.soldLineItems || [],
          reserved_items: availCheck.reservedItems
        });
      }

      // Calculate subtotal securely from database catalog
      let calculatedSubtotalRupees = 0;
      for (const item of itemObjs) {
        const prod = db.getProductById(item.id);
        let price = 0;
        if (prod && typeof prod.numeric_price === 'number') {
          price = prod.numeric_price;
        } else if (typeof item.price === 'number' && item.price > 0) {
          price = item.price;
        } else if (typeof item.price === 'string') {
          const parsed = parseFloat(item.price.replace(/[^0-9.]/g, ''));
          if (!isNaN(parsed) && parsed > 0) price = parsed;
        }

        if (price <= 0) {
          return sendJSON(res, 400, {
            error: 'Invalid price for item: ' + (item.id || item.title || 'Unknown')
          });
        }

        const qty = (prod && prod.size_stock) ? Math.max(1, parseInt(item.quantity, 10) || 1) : 1;
        calculatedSubtotalRupees += price * qty;
      }

      const paymentMethod = data.payment_method === 'cod' ? 'cod' : 'online';
      const shippingChargeRupees = (paymentMethod === 'cod') ? 100 : 0;
      const calculatedTotalRupees = calculatedSubtotalRupees + shippingChargeRupees;

      let chargeRupees = calculatedTotalRupees;
      let advanceAmountRupees = calculatedTotalRupees;
      let remainingAmountRupees = 0;

      if (paymentMethod === 'cod') {
        if (calculatedSubtotalRupees < 199) {
          return sendJSON(res, 400, {
            error: 'Minimum order subtotal for Cash on Delivery is ₹199'
          });
        }
        chargeRupees = 199; // Mandatory ₹199 advance payment
        advanceAmountRupees = 199;
        remainingAmountRupees = calculatedTotalRupees - 199;
      }

      const amountInPaise = chargeRupees * 100;

      if (amountInPaise < 100) {
        return sendJSON(res, 400, {
          error: 'Order amount must be at least 100 paise (₹1)'
        });
      }

      const key_id = process.env.RAZORPAY_KEY_ID;
      const key_secret = process.env.RAZORPAY_KEY_SECRET;

      if (!key_id || !key_secret || key_id.includes('your_razorpay') || key_secret.includes('your_razorpay')) {
        return sendJSON(res, 401, {
          error: 'Razorpay API credentials not configured in .env file. Please add your RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to .env'
        });
      }

      if (!Razorpay) {
        return sendJSON(res, 500, {
          error: 'Razorpay SDK is not initialized on server'
        });
      }

      const instance = new Razorpay({
        key_id: key_id,
        key_secret: key_secret
      });

      const receiptId = 'rcpt_' + Date.now().toString().slice(-8) + '_' + Math.floor(Math.random() * 1000);
      const orderOptions = {
        amount: amountInPaise,
        currency: 'INR',
        receipt: receiptId,
        notes: {
          session_id: sessionId || '',
          payment_method: paymentMethod,
          product_subtotal: '₹' + calculatedSubtotalRupees,
          shipping_charge: '₹' + shippingChargeRupees + (paymentMethod === 'cod' ? ' (COD Fee)' : ' (FREE)'),
          total_order_amount: '₹' + calculatedTotalRupees,
          advance_paid_amount: '₹' + advanceAmountRupees,
          remaining_cod_amount: '₹' + remainingAmountRupees,
          customer_name: (customer.name || '').slice(0, 40),
          customer_phone: (customer.phone || '').slice(0, 15),
          items_count: items.length.toString()
        }
      };

      const order = await instance.orders.create(orderOptions);

      return sendJSON(res, 200, {
        order_id: order.id,
        amount: order.amount,
        currency: order.currency || 'INR',
        key_id: key_id,
        receipt: order.receipt,
        payment_method: paymentMethod,
        subtotal_amount: calculatedSubtotalRupees,
        shipping_charge: shippingChargeRupees,
        total_amount: calculatedTotalRupees,
        advance_amount: advanceAmountRupees,
        remaining_amount: remainingAmountRupees
      });
    } catch (err) {
      console.error('Error in /api/create-order:', err.message || err);
      const statusCode = err.statusCode || 500;
      return sendJSON(res, statusCode, {
        error: err.error?.description || err.message || 'Failed to create Razorpay order'
      });
    }
  }

  // -------------------------------------------------------------------------
  // API ROUTE: POST /api/verify-payment
  // Secure signature verification + Atomic D1 Order, Sold Out & Completed Reservation Update
  // -------------------------------------------------------------------------
  if (req.method === 'POST' && pathname === '/api/verify-payment') {
    try {
      const data = await parseBody(req);
      const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = data;

      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return sendJSON(res, 400, {
          success: false,
          error: 'Missing required signature verification parameters'
        });
      }

      const key_secret = process.env.RAZORPAY_KEY_SECRET;
      if (!key_secret) {
        return sendJSON(res, 500, {
          success: false,
          error: 'Razorpay secret key not configured on server'
        });
      }

      const text = razorpay_order_id + '|' + razorpay_payment_id;
      const expectedSignature = crypto
        .createHmac('sha256', key_secret)
        .update(text)
        .digest('hex');

      const isMatch = (expectedSignature === razorpay_signature);

      if (!isMatch) {
        return sendJSON(res, 400, {
          success: false,
          error: 'Invalid payment signature. Verification failed.'
        });
      }

      const items = data.items || [];
      const customer = data.customer || {};
      const sessionId = data.session_id || data.sessionId || null;
      const customerEmail = (customer.email || '').trim();
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

      if (!customerEmail) {
        return sendJSON(res, 400, { success: false, error: 'Email address is required to place your order.' });
      }
      if (!emailRegex.test(customerEmail)) {
        return sendJSON(res, 400, { success: false, error: 'Please enter a valid email address.' });
      }

      const paymentMethod = data.payment_method === 'cod' ? 'COD' : 'ONLINE';
      const paymentStatus = paymentMethod === 'COD' ? 'ADVANCE_PAID' : 'PAID';

      // Secure subtotal & shipping calculation on backend
      let subtotalAmount = 0;
      for (const item of items) {
        const prod = db.getProductById(item.id);
        let price = (prod && typeof prod.numeric_price === 'number') ? prod.numeric_price : item.numericPrice || item.price || 0;
        if (typeof price === 'string') price = parseFloat(price.replace(/[^0-9.]/g, '')) || 0;
        const qty = (prod && prod.size_stock) ? Math.max(1, parseInt(item.quantity, 10) || 1) : 1;
        subtotalAmount += price * qty;
      }
      const shippingCharge = paymentMethod === 'COD' ? 100 : 0;
      const totalAmount = subtotalAmount + shippingCharge;
      const advanceAmount = paymentMethod === 'COD' ? 199 : totalAmount;
      const remainingAmount = paymentMethod === 'COD' ? Math.max(0, totalAmount - 199) : 0;

      // ATOMIC TRANSACTION: Confirm order in D1 database and mark products SOLD_OUT
      let dbResult;
      try {
        dbResult = db.confirmOrderAndMarkSoldOut({
          products: items,
          session_id: sessionId,
          customer_name: customer.name || '',
          customer_phone: customer.phone || '',
          customer_email: customer.email || '',
          shipping_address: customer.address || '',
          city: customer.city || '',
          state: customer.state || '',
          pincode: customer.pincode || '',
          shipping_charge: shippingCharge,
          total_amount: totalAmount,
          payment_method: paymentMethod,
          payment_status: paymentStatus,
          order_status: 'CONFIRMED',
          razorpay_order_id: razorpay_order_id,
          razorpay_payment_id: razorpay_payment_id,
          advance_amount: advanceAmount,
          remaining_amount: remainingAmount
        });
      } catch (dbErr) {
        console.error('Database transaction error:', dbErr.message);
        return sendJSON(res, 400, {
          success: false,
          error: dbErr.message || 'Failed to record order in database'
        });
      }

      // Send Admin Notification Email via Mailjet (Guarded & Duplicate Protected)
      if (dbResult && dbResult.success) {
        const orderPayload = {
          id: dbResult.order_id,
          order_number: dbResult.order_number,
          customer_name: customer.name || '',
          customer_phone: customer.phone || '',
          customer_email: customer.email || '',
          shipping_address: customer.address || '',
          city: customer.city || '',
          state: customer.state || '',
          pincode: customer.pincode || '',
          products: items,
          subtotal_amount: subtotalAmount,
          shipping_charge: shippingCharge,
          total_amount: totalAmount,
          payment_method: paymentMethod,
          payment_status: paymentStatus,
          order_status: 'CONFIRMED',
          razorpay_order_id: razorpay_order_id,
          razorpay_payment_id: razorpay_payment_id,
          advance_amount: advanceAmount,
          remaining_amount: remainingAmount,
          created_at: new Date().toISOString()
        };

        try {
          import('./email-service.js').then(({ sendAdminOrderNotification, sendCustomerOrderConfirmation }) => {
            // 1. Send Admin packing notification
            sendAdminOrderNotification(orderPayload, process.env).then(emailRes => {
              if (emailRes && emailRes.success) {
                db.markOrderEmailSent(dbResult.order_id);
              }
            }).catch(err => {
              console.error('[Mailjet] Background admin email error:', err.message);
            });

            // 2. Send Customer confirmation email
            if (customer.email && customer.email.includes('@')) {
              sendCustomerOrderConfirmation(orderPayload, process.env).then(custRes => {
                if (custRes && custRes.success) {
                  db.markCustomerEmailSent(dbResult.order_id);
                }
              }).catch(err => {
                console.error('[Mailjet] Background customer email error:', err.message);
              });
            }
          }).catch(err => {
            console.error('[Mailjet] Service load error:', err.message);
          });
        } catch (e) {
          console.error('[Mailjet] Email send invocation error:', e.message);
        }
      }

      return sendJSON(res, 200, {
        success: true,
        message: 'Payment verified and order confirmed in D1 database',
        order_id: dbResult.order_id,
        order_number: dbResult.order_number,
        payment_id: razorpay_payment_id,
        payment_method: paymentMethod,
        payment_status: paymentStatus,
        subtotal_amount: subtotalAmount,
        shipping_charge: shippingCharge,
        total_amount: totalAmount,
        advance_amount: advanceAmount,
        remaining_amount: remainingAmount
      });
    } catch (err) {
      console.error('Error in /api/verify-payment:', err.message || err);
      return sendJSON(res, 500, {
        success: false,
        error: 'Server error during payment verification'
      });
    }
  }

  // -------------------------------------------------------------------------
  // STATIC FILE HANDLER
  // Serves HTML, CSS, JS, Images, Videos from workspace
  // -------------------------------------------------------------------------
  let decodedPath = pathname;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch (e) {}

  let filePath = path.join(__dirname, decodedPath === '/' ? 'index.html' : decodedPath);

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      filePath = path.join(__dirname, 'index.html');
      stats = fs.statSync(filePath);
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    // Handle range request for video/audio streaming
    const range = req.headers.range;
    if (range && (ext === '.mp4' || ext === '.webm' || ext === '.mov' || ext === '.mp3')) {
      const parts = range.replace(/bytes=/, "").split("-");
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : stats.size - 1;
      const chunksize = (end - start) + 1;
      const file = fs.createReadStream(filePath, { start, end });
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${stats.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunksize,
        'Content-Type': contentType,
      });
      return file.pipe(res);
    }

    fs.readFile(filePath, (readErr, content) => {
      if (readErr) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        return res.end('500 Internal Server Error');
      }
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': stats.size,
        'Accept-Ranges': 'bytes',
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
      });
      res.end(content);
    });
  });
});

server.listen(PORT, () => {
  console.log(`\n====================================================`);
  console.log(`🚀 ZORO.FINDS Local Server running at http://localhost:${PORT}`);
  console.log(`💳 Razorpay Key ID: ${process.env.RAZORPAY_KEY_ID ? 'Configured (' + process.env.RAZORPAY_KEY_ID + ')' : 'NOT CONFIGURED'}`);
  console.log(`🗄️  D1 / SQLite DB: Connected (${path.join(__dirname, 'zoro_d1.sqlite')})`);
  console.log(`====================================================\n`);
});
