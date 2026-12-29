/**
 * Cloudflare Worker Handler for ZORO.FINDS
 * Integrates Cloudflare D1 Database (binding: env.DB)
 * Permanent database for Products, 1-of-1 Availability, 10-Minute Temporary Reservations, Orders, and Razorpay Payments.
 */

import { sendAdminOrderNotification, sendCustomerOrderConfirmation } from './email-service.js';

// Scheduled 8 Rare Hoodies Drop (Friday, 16 October 2026 at 5:40 PM IST)
const RARE_HOODIES_RELEASE_MS = 1792152600000; // 2026-10-16T12:10:00.000Z (Asia/Kolkata UTC+05:30)
const RARE_HOODIES_PRODUCT_IDS = new Set([
  'ZH-075', 'ZH-076', 'ZH-077', 'ZH-078', 'ZH-079', 'ZH-080', 'ZH-081'
]);

function isRareHoodiesLocked() {
  return Date.now() < RARE_HOODIES_RELEASE_MS;
}

// Scheduled 9 Limited Jackets Drop (Wednesday, 28 October 2026 at 5:45 PM IST)
const JACKETS_DROP_RELEASE_MS = 1793189700000; // 2026-10-28T12:15:00.000Z (Asia/Kolkata UTC+05:30)
const JACKETS_DROP_PRODUCT_IDS = new Set([
  'ZF-062', 'ZF-063', 'ZF-064', 'ZF-065', 'ZF-066', 'ZF-067', 'ZF-068', 'ZF-069', 'ZF-070'
]);

function isJacketsDropLocked() {
  return Date.now() < JACKETS_DROP_RELEASE_MS;
}


// Helper: JSON response with CORS headers
function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Key',
      ...extraHeaders
    }
  });
}

// Helper: Verify Razorpay HMAC-SHA256 signature (generic payload string)
async function verifyHmacSha256Hex(payloadStr, expectedHex, secret) {
  if (!payloadStr || !expectedHex || !secret) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signatureBytes = await crypto.subtle.sign('HMAC', key, enc.encode(payloadStr));
  const generatedHex = Array.from(new Uint8Array(signatureBytes))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
  return generatedHex.toLowerCase() === expectedHex.toLowerCase();
}

// Helper: Verify Razorpay payment directly against Razorpay REST API
async function verifyPaymentWithRazorpayApi(orderId, paymentId, env) {
  const key_id = env.RAZORPAY_KEY_ID;
  const key_secret = env.RAZORPAY_KEY_SECRET;
  if (!key_id || !key_secret || !paymentId) return false;
  try {
    const rzpCheck = await fetch(`https://api.razorpay.com/v1/payments/${paymentId}`, {
      headers: { 'Authorization': 'Basic ' + btoa(key_id + ':' + key_secret) }
    });
    if (!rzpCheck.ok) return false;
    const paymentObj = await rzpCheck.json();
    return Boolean(
      paymentObj &&
      (!orderId || paymentObj.order_id === orderId) &&
      (paymentObj.status === 'captured' || paymentObj.status === 'authorized')
    );
  } catch (err) {
    console.error('[Razorpay Direct Verification Error]:', err.message || err);
    return false;
  }
}

// Helper: Parse JSON size_stock column safely into { [size]: count } or null
function parseSizeStock(raw) {
  if (!raw) return null;
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch (e) { return null; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const entries = Object.entries(obj);
  if (entries.length === 0) return null;
  const cleaned = {};
  for (const [k, v] of entries) {
    const num = Number(v);
    cleaned[String(k).trim()] = Number.isFinite(num) && num >= 0 ? Math.floor(num) : 0;
  }
  return cleaned;
}

// Helper: Match requested size key against size_stock keys (case-insensitive)
function resolveSizeStockKey(sizeStockObj, requestedSize) {
  if (!sizeStockObj || requestedSize === undefined || requestedSize === null) return null;
  const target = String(requestedSize).trim().toUpperCase();
  if (!target) return null;
  for (const k of Object.keys(sizeStockObj)) {
    if (String(k).trim().toUpperCase() === target) return k;
  }
  return null;
}

// Helper: Merge cart line items by product ID (1-of-1) or ID+size (multi-size stock)
function mergeCartLineItems(items, dbProducts = null) {
  const seen = new Map();
  const merged = [];
  for (const rawItem of (items || [])) {
    const rawId = typeof rawItem === 'string' ? rawItem : rawItem?.id;
    const id = String(rawId || '').trim();
    if (!id) continue;
    const upperId = id.toUpperCase();
    const product = dbProducts ? dbProducts.get(upperId) : null;
    const hasSizeStock = Boolean(product && product.parsed_size_stock);
    const rawSize = typeof rawItem === 'object' && rawItem?.size ? String(rawItem.size).trim() : '';
    const qtyRaw = typeof rawItem === 'object' ? parseInt(rawItem?.quantity, 10) : 1;
    const quantity = Number.isFinite(qtyRaw) && qtyRaw > 0 ? qtyRaw : 1;

    if (hasSizeStock) {
      const sizeKey = resolveSizeStockKey(product.parsed_size_stock, rawSize) || rawSize;
      const lineKey = `${upperId}::${sizeKey.toUpperCase()}`;
      if (seen.has(lineKey)) {
        const existing = seen.get(lineKey);
        existing.quantity += quantity;
        continue;
      }
      const entry = typeof rawItem === 'string'
        ? { id, size: sizeKey, quantity }
        : { ...rawItem, id, size: sizeKey, quantity };
      seen.set(lineKey, entry);
      merged.push(entry);
    } else {
      if (seen.has(upperId)) continue;
      const entry = typeof rawItem === 'string' ? { id, quantity: 1 } : { ...rawItem, id, quantity: 1 };
      seen.set(upperId, entry);
      merged.push(entry);
    }
  }
  return merged;
}

// Helper: Batched authoritative D1 product lookup for cart & order totals
async function fetchAuthoritativeProductsMap(db, items) {
  const map = new Map();
  if (!db || !items || !items.length) return map;
  const uniqueIds = [];
  const seen = new Set();
  for (const i of items) {
    const id = String(typeof i === 'string' ? i : i?.id || '').trim();
    if (!id) continue;
    const upper = id.toUpperCase();
    if (seen.has(upper)) continue;
    seen.add(upper);
    uniqueIds.push(id);
  }
  if (!uniqueIds.length) return map;
  const placeholders = uniqueIds.map(() => '?').join(',');
  let results = [];
  try {
    const res = await db.prepare(
      `SELECT id, product_name, category, price, numeric_price, status, sizes, size_stock FROM products WHERE id IN (${placeholders}) COLLATE NOCASE`
    ).bind(...uniqueIds).all();
    results = res.results || [];
  } catch (err) {
    const res = await db.prepare(
      `SELECT id, product_name, category, price, numeric_price, status, sizes FROM products WHERE id IN (${placeholders}) COLLATE NOCASE`
    ).bind(...uniqueIds).all();
    results = res.results || [];
  }
  for (const row of results) {
    row.parsed_size_stock = parseSizeStock(row.size_stock);
    map.set(String(row.id).toUpperCase(), row);
  }
  return map;
}

// Helper: Atomically decrement per-size stock (CAS loop) or mark 1-of-1 SOLD_OUT
async function claimOrderedInventoryAtomic(db, items, sessionId, now) {
  if (!db || !Array.isArray(items)) return;
  for (const item of items) {
    const itemId = typeof item === 'string' ? item : item?.id;
    if (!itemId) continue;
    const requestedQty = Math.max(1, parseInt(item?.quantity, 10) || 1);
    const requestedSize = typeof item === 'object' ? item?.size : '';

    let handledSizeStock = false;
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        const row = await db.prepare(
          'SELECT id, status, size_stock FROM products WHERE id = ? COLLATE NOCASE'
        ).bind(itemId).first();
        if (!row) break;

        const currentStock = parseSizeStock(row.size_stock);
        if (!currentStock) break; // 1-of-1 item, handled below

        handledSizeStock = true;
        const sizeKey = resolveSizeStockKey(currentStock, requestedSize);
        if (!sizeKey) {
          console.warn('[Inventory Claim] Missing/invalid size for multi-size item:', itemId, requestedSize);
          break;
        }

        const beforeQty = currentStock[sizeKey] || 0;
        const afterQty = Math.max(0, beforeQty - requestedQty);
        if (beforeQty < requestedQty) {
          console.warn('[Inventory Oversell Warning] Insufficient stock on claim:', itemId, sizeKey, beforeQty, requestedQty);
        }

        const nextStock = { ...currentStock, [sizeKey]: afterQty };
        const anyRemaining = Object.values(nextStock).some(v => Number(v) > 0);
        const nextStatus = anyRemaining ? 'AVAILABLE' : 'SOLD_OUT';
        const nextStockJson = JSON.stringify(nextStock);

        let updateRes;
        if (nextStatus === 'SOLD_OUT') {
          try {
            updateRes = await db.prepare(
              "UPDATE products SET size_stock = ?, status = 'SOLD_OUT', sale_source = 'WEBSITE', sold_at = ?, updated_at = ? WHERE id = ? COLLATE NOCASE AND size_stock = ?"
            ).bind(nextStockJson, now, now, row.id, row.size_stock).run();
          } catch (colErr) {
            updateRes = await db.prepare(
              "UPDATE products SET size_stock = ?, status = 'SOLD_OUT', updated_at = ? WHERE id = ? COLLATE NOCASE AND size_stock = ?"
            ).bind(nextStockJson, now, row.id, row.size_stock).run();
          }
        } else {
          updateRes = await db.prepare(
            "UPDATE products SET size_stock = ?, status = 'AVAILABLE', updated_at = ? WHERE id = ? COLLATE NOCASE AND size_stock = ?"
          ).bind(nextStockJson, now, row.id, row.size_stock).run();
        }

        if ((updateRes?.meta?.changes || 0) > 0) {
          break;
        }
      }
    } catch (sizeErr) {
      console.warn('[Inventory Claim] size_stock update skipped:', sizeErr.message);
    }

    if (!handledSizeStock) {
      try {
        await db.prepare(
          "UPDATE products SET status = 'SOLD_OUT', sale_source = 'WEBSITE', sold_at = ?, updated_at = ? WHERE id = ? COLLATE NOCASE"
        ).bind(now, now, itemId).run();
      } catch (claimErr) {
        try {
          await db.prepare("ALTER TABLE products ADD COLUMN sale_source TEXT DEFAULT NULL").run();
          await db.prepare("ALTER TABLE products ADD COLUMN sold_at TEXT DEFAULT NULL").run();
          await db.prepare(
            "UPDATE products SET status = 'SOLD_OUT', sale_source = 'WEBSITE', sold_at = ?, updated_at = ? WHERE id = ? COLLATE NOCASE"
          ).bind(now, now, itemId).run();
        } catch (alterErr) {
          await db.prepare(
            "UPDATE products SET status = 'SOLD_OUT', updated_at = ? WHERE id = ? COLLATE NOCASE"
          ).bind(now, itemId).run();
        }
      }
    }

    // Convert active reservation to COMPLETED if any
    try {
      if (sessionId) {
        await db.prepare(
          "UPDATE product_reservations SET status = 'COMPLETED', updated_at = ? WHERE product_id = ? AND session_id = ? AND status = 'ACTIVE'"
        ).bind(now, itemId, sessionId).run();
      } else {
        await db.prepare(
          "UPDATE product_reservations SET status = 'COMPLETED', updated_at = ? WHERE product_id = ? AND status = 'ACTIVE'"
        ).bind(now, itemId).run();
      }
    } catch (resErr) {}
  }
}

// Helper: Verify Admin Authorization Header
function verifyAdminAuth(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  const adminKey = request.headers.get('x-admin-key') || (authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '');
  const expectedKey = env.ADMIN_API_KEY || env.ADMIN_SECRET || 'zoro-admin-secret-2026';
  return !!(adminKey && adminKey === expectedKey);
}

// Helper: Verify Razorpay Payment Signature
async function verifyRazorpaySignature(orderId, paymentId, signature, secret) {
  if (!orderId || !paymentId || !signature || !secret) return false;
  return verifyHmacSha256Hex(`${orderId}|${paymentId}`, signature, secret);
}

// Helper: Purge expired active reservations in D1
async function purgeExpiredReservations(db) {
  if (!db) return;
  const now = new Date().toISOString();
  try {
    await db.prepare("UPDATE product_reservations SET status = 'EXPIRED', updated_at = ? WHERE status = 'ACTIVE' AND expires_at <= ?")
      .bind(now, now)
      .run();
  } catch (e) {
    // Graceful fallback if table is initializing
  }
}

// Helper: Send Mailjet Admin Order Notification once per order with atomic D1 deduplication and clear failure logging
async function dispatchAdminOrderEmailOnce(orderPayload, orderDbId, env, sourceLabel) {
  const orderLabel = orderPayload?.order_number || orderDbId || 'UNKNOWN';
  let claimedLock = false;

  if (env.DB && orderDbId) {
    try {
      const claimRes = await env.DB.prepare(
        "UPDATE orders SET admin_email_sent = 2 WHERE id = ? AND COALESCE(admin_email_sent, 0) = 0"
      ).bind(orderDbId).run();
      if (!claimRes?.meta || claimRes.meta.changes === 0) {
        console.log(`[Mailjet] Skipping duplicate admin notification (${sourceLabel}) for order #${orderLabel}`);
        return { success: true, duplicateSkipped: true };
      }
      claimedLock = true;
    } catch (claimErr) {
      // Fallback if admin_email_sent column is missing in an older schema
      try {
        await env.DB.prepare("ALTER TABLE orders ADD COLUMN admin_email_sent INTEGER DEFAULT 0").run();
        await env.DB.prepare("ALTER TABLE orders ADD COLUMN admin_email_sent_at TEXT").run();
        const retryClaim = await env.DB.prepare(
          "UPDATE orders SET admin_email_sent = 2 WHERE id = ? AND COALESCE(admin_email_sent, 0) = 0"
        ).bind(orderDbId).run();
        if (!retryClaim?.meta || retryClaim.meta.changes === 0) {
          return { success: true, duplicateSkipped: true };
        }
        claimedLock = true;
      } catch (alterErr) {
        console.warn(`[Mailjet] Could not claim admin_email_sent lock (${sourceLabel}) for order #${orderLabel}:`, claimErr.message);
      }
    }
  }

  try {
    const emailResult = await sendAdminOrderNotification(orderPayload, env);
    if (emailResult && emailResult.success) {
      const sentAt = new Date().toISOString();
      if (env.DB && orderDbId) {
        try {
          await env.DB.prepare(
            "UPDATE orders SET admin_email_sent = 1, admin_email_sent_at = ? WHERE id = ?"
          ).bind(sentAt, orderDbId).run();
        } catch (dbErr) {
          console.error(`[Mailjet] Failed to mark admin_email_sent=1 (${sourceLabel}) for order #${orderLabel}:`, dbErr.message);
        }
      }
      console.log(`[Mailjet] Admin notification delivered to API (${sourceLabel}) for order #${orderLabel}, messageId=${emailResult.messageId}`);
      return emailResult;
    }

    // Release in-flight lock so future retries can succeed
    if (claimedLock && env.DB && orderDbId) {
      try {
        await env.DB.prepare("UPDATE orders SET admin_email_sent = 0 WHERE id = ? AND admin_email_sent = 2")
          .bind(orderDbId).run();
      } catch (unlockErr) {}
    }
    console.error(
      `[Mailjet Admin Email Failed] (${sourceLabel}) order=#${orderLabel} status=${emailResult?.status || 'N/A'} error=${emailResult?.error || 'Unknown error'}`,
      emailResult?.details ? JSON.stringify(emailResult.details) : ''
    );
    return emailResult || { success: false, error: 'Unknown Mailjet failure' };
  } catch (emailErr) {
    if (claimedLock && env.DB && orderDbId) {
      try {
        await env.DB.prepare("UPDATE orders SET admin_email_sent = 0 WHERE id = ? AND admin_email_sent = 2")
          .bind(orderDbId).run();
      } catch (unlockErr) {}
    }
    console.error(`[Mailjet Admin Email Exception] (${sourceLabel}) order=#${orderLabel}:`, emailErr.message);
    return { success: false, error: emailErr.message };
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Key'
        }
      });
    }

    // Inline SVG favicon handler to prevent browser /favicon.ico 404 console errors
    if (request.method === 'GET' && pathname === '/favicon.ico') {
      const svgIcon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="10" fill="#080808"/><text x="32" y="45" text-anchor="middle" font-family="Arial Black,sans-serif" font-weight="900" font-size="36" fill="#ffffff">Z</text></svg>';
      return new Response(svgIcon, {
        status: 200,
        headers: {
          'Content-Type': 'image/svg+xml',
          'Cache-Control': 'public, max-age=604800'
        }
      });
    }

    // =========================================================================
    // API ROUTE: GET /api/config
    // Returns public Razorpay Key ID
    // =========================================================================
    if (request.method === 'GET' && pathname === '/api/config') {
      return jsonResponse({
        razorpay_key_id: env.RAZORPAY_KEY_ID || ''
      });
    }

    // =========================================================================
    // API ROUTE: POST /api/test-mailjet
    // Safe admin test to verify Mailjet configuration and connectivity
    // =========================================================================
    if (request.method === 'POST' && pathname === '/api/test-mailjet') {
      const apiKey = (env.MAILJET_API_KEY || '').trim();
      const apiSecret = (env.MAILJET_API_SECRET || '').trim();
      const adminSenderEmail = (env.ADMIN_NOTIFICATION_SENDER_EMAIL || '').trim();
      const customerSenderEmail = (env.MAILJET_SENDER_EMAIL || '').trim();
      const senderName = 'ZORO.FINDS Orders';
      const adminEmail = (env.ADMIN_ORDER_EMAIL || '').trim();

      const detected = {
        MAILJET_API_KEY: !!apiKey,
        MAILJET_API_SECRET: !!apiSecret,
        ADMIN_NOTIFICATION_SENDER_EMAIL: !!adminSenderEmail,
        MAILJET_SENDER_EMAIL: !!customerSenderEmail,
        ADMIN_ORDER_EMAIL: !!adminEmail
      };

      const allConfigured = apiKey && apiSecret && adminSenderEmail && adminEmail;

      if (!allConfigured) {
        return jsonResponse({
          configuration_detected: false,
          variables_detected: detected,
          email_api_successful: false,
          email_delivered: false,
          error: 'Missing one or more required Mailjet admin notification environment variables (ADMIN_NOTIFICATION_SENDER_EMAIL must be configured separately; no fallback to customer MAILJET_SENDER_EMAIL).'
        }, 400);
      }

      if (customerSenderEmail && adminSenderEmail.toLowerCase() === customerSenderEmail.toLowerCase()) {
        return jsonResponse({
          configuration_detected: false,
          variables_detected: detected,
          email_api_successful: false,
          email_delivered: false,
          error: 'ADMIN_NOTIFICATION_SENDER_EMAIL must be separate from customer MAILJET_SENDER_EMAIL.'
        }, 400);
      }

      const authHeader = 'Basic ' + btoa(`${apiKey}:${apiSecret}`);
      const payload = {
        Messages: [
          {
            From: {
              Email: adminSenderEmail,
              Name: senderName
            },
            To: [
              {
                Email: adminEmail,
                Name: 'ZORO.FINDS Admin'
              }
            ],
            Subject: 'ZORO.FINDS — Mailjet Test',
            HTMLPart: `
              <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; background: #ffffff; border: 1px solid #e5e5e5; border-radius: 6px; overflow: hidden; box-shadow: 0 4px 12px rgba(0,0,0,0.06);">
                <div style="background: #080808; padding: 22px; text-align: center; border-bottom: 3px solid #c89d55;">
                  <h1 style="color: #ffffff; font-family: 'Georgia', serif; font-size: 22px; letter-spacing: 0.22em; margin: 0; text-transform: uppercase;">ZORO.FINDS</h1>
                  <p style="color: #c89d55; font-family: 'Courier New', Courier, monospace; font-size: 11px; margin: 6px 0 0 0; letter-spacing: 0.12em; text-transform: uppercase;">ADMIN NOTIFICATION SYSTEM TEST</p>
                </div>
                <div style="padding: 26px;">
                  <h2 style="font-size: 16px; color: #111111; margin-top: 0; font-family: 'Courier New', Courier, monospace; font-weight: bold; letter-spacing: 0.05em;">ZORO.FINDS</h2>
                  <p style="color: #111111; font-size: 15px; font-weight: 600; line-height: 1.6; margin: 12px 0;">Mailjet admin notification is working successfully.</p>
                  <p style="color: #666666; font-size: 13px; line-height: 1.5; margin: 8px 0;">This is a test email only.</p>
                  <div style="background: #f4f4f5; border-left: 3px solid #15803d; padding: 14px 16px; border-radius: 2px; font-family: 'Courier New', Courier, monospace; font-size: 12px; color: #27272a; margin-top: 20px;">
                    <div style="color: #15803d; font-weight: bold; margin-bottom: 6px;">✓ SYSTEM VERIFICATION SUCCESSFUL</div>
                    <div>• Cloudflare Worker: Connected</div>
                    <div>• Mailjet API v3.1: Active</div>
                    <div>• Timestamp: ${new Date().toISOString()}</div>
                  </div>
                </div>
                <div style="background: #fafafa; padding: 14px 20px; text-align: center; border-top: 1px solid #e5e5e5; font-size: 11px; font-family: 'Courier New', Courier, monospace; color: #71717a;">
                  ZORO.FINDS STORE ENGINE · CONFIDENTIAL ADMIN TEST
                </div>
              </div>
            `,
            TextPart: `ZORO.FINDS\n\nMailjet admin notification is working successfully.\n\nThis is a test email only.`
          }
        ]
      };

      try {
        const response = await fetch('https://api.mailjet.com/v3.1/send', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': authHeader
          },
          body: JSON.stringify(payload)
        });

        const rawText = await response.text();
        let result = {};
        try {
          result = rawText ? JSON.parse(rawText) : {};
        } catch (parseErr) {
          return jsonResponse({
            configuration_detected: true,
            variables_detected: detected,
            email_api_successful: false,
            email_delivered: false,
            api_status: response.status,
            error: `Mailjet returned non-JSON response (HTTP ${response.status})`
          }, response.status || 500);
        }

        if (!response.ok) {
          return jsonResponse({
            configuration_detected: true,
            variables_detected: detected,
            email_api_successful: false,
            email_delivered: false,
            api_status: response.status,
            error: result.ErrorMessage || result.Messages?.[0]?.Errors?.[0]?.ErrorMessage || result.message || 'Mailjet API responded with an error.',
            details: result.Messages?.[0]?.Errors || result
          }, response.status);
        }

        const msgStatus = result.Messages?.[0]?.Status;
        const isSuccess = msgStatus === 'success';

        return jsonResponse({
          configuration_detected: true,
          variables_detected: detected,
          admin_sender_name: senderName,
          email_api_successful: true,
          email_delivered: isSuccess,
          message_status: msgStatus,
          message_id: result.Messages?.[0]?.To?.[0]?.MessageID || null,
          errors: result.Messages?.[0]?.Errors || null
        });
      } catch (err) {
        return jsonResponse({
          configuration_detected: true,
          variables_detected: detected,
          email_api_successful: false,
          email_delivered: false,
          error: err.message
        }, 500);
      }
    }

    // =========================================================================
    // ADMIN API ROUTE: POST /api/admin/auth/verify
    // =========================================================================
    if (request.method === 'POST' && pathname === '/api/admin/auth/verify') {
      if (!verifyAdminAuth(request, env)) {
        return jsonResponse({ success: false, error: 'Unauthorized: Invalid admin key' }, 401);
      }
      return jsonResponse({ success: true, message: 'Admin authenticated successfully' });
    }

    // =========================================================================
    // ADMIN API ROUTE: GET /api/admin/products
    // Returns full inventory with status, sale_source, sold_at, and linked orders
    // =========================================================================
    if (request.method === 'GET' && pathname === '/api/admin/products') {
      if (!verifyAdminAuth(request, env)) {
        return jsonResponse({ success: false, error: 'Unauthorized: Invalid admin key' }, 401);
      }
      if (!env.DB) {
        return jsonResponse({ success: false, error: 'D1 binding not found' }, 500);
      }
      try {
        const { results } = await env.DB.prepare(`
          SELECT p.*, o.id as linked_order_id, o.order_number as linked_order_number, o.customer_name as linked_customer_name
          FROM products p
          LEFT JOIN orders o ON o.products LIKE '%' || p.id || '%'
          ORDER BY CASE WHEN p.status = 'AVAILABLE' THEN 0 ELSE 1 END, p.created_at DESC, p.id DESC
        `).all();

        const formatted = results.map(row => ({
          ...row,
          images: typeof row.images === 'string' ? JSON.parse(row.images) : row.images,
          sizes: typeof row.sizes === 'string' ? JSON.parse(row.sizes) : row.sizes
        }));

        return jsonResponse({
          success: true,
          count: formatted.length,
          products: formatted
        });
      } catch (err) {
        return jsonResponse({ success: false, error: err.message }, 500);
      }
    }

    // =========================================================================
    // ADMIN API ROUTE: POST /api/admin/products
    // Manually add a new Jacket or Hoodie to D1
    // =========================================================================
    if (request.method === 'POST' && pathname === '/api/admin/products') {
      if (!verifyAdminAuth(request, env)) {
        return jsonResponse({ success: false, error: 'Unauthorized: Invalid admin key' }, 401);
      }
      if (!env.DB) {
        return jsonResponse({ success: false, error: 'D1 binding not found' }, 500);
      }
      try {
        const data = await request.json();
        const id = (data.id || data.product_id || '').trim();
        if (!id) {
          return jsonResponse({ success: false, error: 'Product ID is required.' }, 400);
        }

        // Duplicate Check
        const existing = await env.DB.prepare('SELECT id FROM products WHERE id = ?').bind(id).first();
        if (existing) {
          return jsonResponse({ success: false, error: 'Product ID already exists.' }, 409);
        }

        const category = (data.category || 'JACKETS').toUpperCase();
        if (category !== 'JACKETS' && category !== 'HOODIES') {
          return jsonResponse({ success: false, error: 'Category must be either JACKETS or HOODIES.' }, 400);
        }

        let numericPrice = typeof data.numeric_price === 'number' ? data.numeric_price : parseFloat(data.price?.replace(/[^0-9.]/g, '')) || 0;
        let formattedPrice = data.price ? data.price : ('₹' + numericPrice.toLocaleString('en-IN'));

        const now = new Date().toISOString();
        const images = Array.isArray(data.images) ? JSON.stringify(data.images) : (typeof data.images === 'string' ? data.images : '[]');
        const sizes = Array.isArray(data.sizes) ? JSON.stringify(data.sizes) : (typeof data.sizes === 'string' ? data.sizes : JSON.stringify([data.display_size || 'Free Size']));

        await env.DB.prepare(`
          INSERT INTO products (
            id, product_name, category, price, numeric_price, description,
            images, sizes, display_size, chest, length, condition,
            status, sale_source, sold_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
          id,
          data.product_name || data.name || 'Curated Vintage Item',
          category,
          formattedPrice,
          numericPrice,
          data.description || '',
          images,
          sizes,
          data.display_size || data.size || 'Free Size',
          data.chest || '',
          data.length || '',
          data.condition || '9/10',
          data.status || 'AVAILABLE',
          data.sale_source || null,
          data.sold_at || null,
          data.created_at || now,
          now
        ).run();

        const createdProduct = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
        return jsonResponse({
          success: true,
          message: 'Product added successfully',
          product: {
            ...createdProduct,
            images: typeof createdProduct.images === 'string' ? JSON.parse(createdProduct.images) : createdProduct.images,
            sizes: typeof createdProduct.sizes === 'string' ? JSON.parse(createdProduct.sizes) : createdProduct.sizes
          }
        }, 201);
      } catch (err) {
        return jsonResponse({ success: false, error: err.message }, 500);
      }
    }

    // =========================================================================
    // ADMIN API ROUTE: POST /api/admin/products/status or PATCH
    // Update product status (e.g. mark SOLD_OUT with INSTAGRAM_DM or restore AVAILABLE)
    // =========================================================================
    if ((request.method === 'POST' || request.method === 'PATCH') && pathname === '/api/admin/products/status') {
      if (!verifyAdminAuth(request, env)) {
        return jsonResponse({ success: false, error: 'Unauthorized: Invalid admin key' }, 401);
      }
      if (!env.DB) {
        return jsonResponse({ success: false, error: 'D1 binding not found' }, 500);
      }
      try {
        const data = await request.json();
        const { id, status, sale_source } = data;
        if (!id || !status) {
          return jsonResponse({ success: false, error: 'Missing product id or status' }, 400);
        }

        const product = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
        if (!product) {
          return jsonResponse({ success: false, error: 'Product not found' }, 404);
        }

        const targetStatus = status.toUpperCase();
        const now = new Date().toISOString();

        let finalSaleSource = null;
        let finalSoldAt = null;

        if (targetStatus === 'SOLD_OUT') {
          finalSaleSource = sale_source || product.sale_source || 'MANUAL';
          finalSoldAt = product.sold_at || now;
        } else if (targetStatus === 'AVAILABLE') {
          finalSaleSource = null;
          finalSoldAt = null;
        } else if (targetStatus === 'ARCHIVED') {
          finalSaleSource = product.sale_source;
          finalSoldAt = product.sold_at;
        }

        try {
          await env.DB.prepare(`
            UPDATE products 
            SET status = ?, sale_source = ?, sold_at = ?, updated_at = ? 
            WHERE id = ?
          `).bind(targetStatus, finalSaleSource, finalSoldAt, now, id).run();
        } catch (dbErr) {
          // If columns missing in older schema, add dynamically
          try {
            await env.DB.prepare("ALTER TABLE products ADD COLUMN sale_source TEXT DEFAULT NULL").run();
            await env.DB.prepare("ALTER TABLE products ADD COLUMN sold_at TEXT DEFAULT NULL").run();
            await env.DB.prepare(`
              UPDATE products 
              SET status = ?, sale_source = ?, sold_at = ?, updated_at = ? 
              WHERE id = ?
            `).bind(targetStatus, finalSaleSource, finalSoldAt, now, id).run();
          } catch (alterErr) {
            await env.DB.prepare("UPDATE products SET status = ?, updated_at = ? WHERE id = ?").bind(targetStatus, now, id).run();
          }
        }

        const updated = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
        return jsonResponse({
          success: true,
          message: `Product status updated to ${targetStatus}`,
          product: {
            ...updated,
            images: typeof updated.images === 'string' ? JSON.parse(updated.images) : updated.images,
            sizes: typeof updated.sizes === 'string' ? JSON.parse(updated.sizes) : updated.sizes
          }
        });
      } catch (err) {
        return jsonResponse({ success: false, error: err.message }, 500);
      }
    }

    // =========================================================================
    // ADMIN API ROUTE: DELETE /api/admin/products
    // =========================================================================
    if (request.method === 'DELETE' && (pathname === '/api/admin/products' || pathname.startsWith('/api/admin/products/'))) {
      if (!verifyAdminAuth(request, env)) {
        return jsonResponse({ success: false, error: 'Unauthorized: Invalid admin key' }, 401);
      }
      if (!env.DB) {
        return jsonResponse({ success: false, error: 'D1 binding not found' }, 500);
      }
      try {
        let id = '';
        if (pathname.startsWith('/api/admin/products/')) {
          id = pathname.replace('/api/admin/products/', '');
        } else {
          const body = await request.json();
          id = body.id;
        }
        await env.DB.prepare('DELETE FROM products WHERE id = ?').bind(id).run();
        return jsonResponse({ success: true, message: 'Product deleted successfully' });
      } catch (err) {
        return jsonResponse({ success: false, error: err.message }, 500);
      }
    }

    // =========================================================================
    // API ROUTE: GET /api/products
    // Fetches live product catalogue from Cloudflare D1
    // =========================================================================
    if (request.method === 'GET' && pathname === '/api/products') {
      if (!env.DB) {
        return jsonResponse({ error: 'Cloudflare D1 Database binding (env.DB) is not configured.' }, 500);
      }

      try {
        const category = url.searchParams.get('category');
        const status = url.searchParams.get('status');
        const isSummary = url.searchParams.get('summary') === '1';

        const selectCols = isSummary
          ? 'id, category, status, size_stock'
          : '*';
        let query = `SELECT ${selectCols} FROM products`;
        const params = [];
        const conditions = [];

        if (category) {
          conditions.push('category = ?');
          params.push(category.toUpperCase());
        }

        if (status) {
          conditions.push('status = ?');
          params.push(status.toUpperCase());
        }

        if (conditions.length > 0) {
          query += ' WHERE ' + conditions.join(' AND ');
        }

        query += ' ORDER BY CASE WHEN status = \'AVAILABLE\' THEN 0 ELSE 1 END, created_at DESC, id DESC';

        const { results } = await env.DB.prepare(query).bind(...params).all();

        let formatted = isSummary
          ? results.map(row => ({
              id: row.id,
              category: row.category,
              status: row.status,
              size_stock: parseSizeStock(row.size_stock)
            }))
          : results.map(row => ({
              ...row,
              images: typeof row.images === 'string' ? JSON.parse(row.images) : row.images,
              sizes: typeof row.sizes === 'string' ? JSON.parse(row.sizes) : row.sizes,
              size_stock: parseSizeStock(row.size_stock)
            }));

        // Scheduled access: exclude unreleased 8 Rare Hoodies before 5:40 PM IST
        if (isRareHoodiesLocked()) {
          formatted = formatted.filter(p => !RARE_HOODIES_PRODUCT_IDS.has(p.id));
        }

        // Scheduled access: exclude unreleased 9 Limited Jackets before 5:45 PM IST
        if (isJacketsDropLocked()) {
          formatted = formatted.filter(p => !JACKETS_DROP_PRODUCT_IDS.has(p.id));
        }

        return jsonResponse({
          success: true,
          count: formatted.length,
          products: formatted
        });
      } catch (err) {
        return jsonResponse({ error: 'Failed to fetch products: ' + err.message }, 500);
      }
    }

    // =========================================================================
    // API ROUTE: GET /api/orders
    // Fetches confirmed orders from D1 database
    // =========================================================================
    if (request.method === 'GET' && pathname === '/api/orders') {
      if (!verifyAdminAuth(request, env)) {
        return jsonResponse({ success: false, error: 'Unauthorized: Invalid admin key' }, 401);
      }
      if (!env.DB) {
        return jsonResponse({ error: 'Cloudflare D1 Database binding is not configured.' }, 500);
      }
      try {
        const { results } = await env.DB.prepare('SELECT * FROM orders ORDER BY created_at DESC').all();
        const formatted = results.map(row => ({
          ...row,
          products: typeof row.products === 'string' ? JSON.parse(row.products) : row.products
        }));
        return jsonResponse({
          success: true,
          count: formatted.length,
          orders: formatted
        });
      } catch (err) {
        return jsonResponse({ error: 'Failed to fetch orders: ' + err.message }, 500);
      }
    }

    // =========================================================================
    // API ROUTE: POST /api/reserve
    // Compatibility route: No inventory blocking prior to payment
    // =========================================================================
    if (request.method === 'POST' && pathname === '/api/reserve') {
      return jsonResponse({ success: true, expires_at: null });
    }

    // =========================================================================
    // API ROUTE: POST /api/release-reservation
    // Compatibility route
    // =========================================================================
    if (request.method === 'POST' && pathname === '/api/release-reservation') {
      return jsonResponse({ success: true });
    }

    // =========================================================================
    // API ROUTE: POST /api/validate-cart
    // Validates real-time product availability (AVAILABLE vs SOLD_OUT) in D1
    // =========================================================================
    if (request.method === 'POST' && pathname === '/api/validate-cart') {
      try {
        const data = await request.json();
        const items = data.items || [];
        const validatedItems = [];
        const soldItems = [];
        const soldLineItems = [];

        if (env.DB) {
          const dbProducts = await fetchAuthoritativeProductsMap(env.DB, items);
          const uniqueItems = mergeCartLineItems(items, dbProducts);

          for (const item of uniqueItems) {
            const itemId = item.id;
            const requestedQty = Math.max(1, parseInt(item.quantity, 10) || 1);

            // Scheduled 8 Rare Hoodies drop lock enforcement
            if (isRareHoodiesLocked() && RARE_HOODIES_PRODUCT_IDS.has(itemId)) {
              soldItems.push(itemId);
              validatedItems.push({
                id: itemId,
                name: item.name || itemId,
                status: 'UNRELEASED',
                numeric_price: item.numericPrice || 0,
                available: false,
                reason: 'UNRELEASED',
                message: '8 Rare Hoodies drop unlocks at 5:40 PM IST on Friday, 16 October 2026.'
              });
              continue;
            }

            // Scheduled 9 Limited Jackets drop lock enforcement
            if (isJacketsDropLocked() && JACKETS_DROP_PRODUCT_IDS.has(itemId)) {
              soldItems.push(itemId);
              validatedItems.push({
                id: itemId,
                name: item.name || itemId,
                status: 'UNRELEASED',
                numeric_price: item.numericPrice || 0,
                available: false,
                reason: 'UNRELEASED',
                message: '9 Limited Jackets drop unlocks at 5:45 PM IST on Wednesday, 28 October 2026.'
              });
              continue;
            }

            const product = dbProducts.get(itemId.toUpperCase());

            if (!product || product.status !== 'AVAILABLE') {
              soldItems.push(itemId);
              soldLineItems.push({ id: itemId, size: item.size || '', available_stock: 0, reason: 'SOLD_OUT' });
              validatedItems.push({
                id: itemId,
                size: item.size || '',
                name: product?.product_name || item.name || itemId,
                status: product?.status || 'SOLD_OUT',
                numeric_price: product?.numeric_price || item.numericPrice || 0,
                available: false,
                reason: 'SOLD_OUT',
                message: 'Sorry, this item has just sold out.'
              });
            } else if (product.parsed_size_stock) {
              const stockMap = product.parsed_size_stock;
              const anyInStock = Object.values(stockMap).some(v => Number(v) > 0);
              if (!item.size && item.product_check) {
                if (!anyInStock) {
                  soldItems.push(itemId);
                  validatedItems.push({
                    id: product.id,
                    name: product.product_name,
                    status: 'SOLD_OUT',
                    numeric_price: product.numeric_price,
                    size_stock: stockMap,
                    available: false,
                    reason: 'SOLD_OUT',
                    message: 'Sorry, all sizes for this item have sold out.'
                  });
                } else {
                  validatedItems.push({
                    id: product.id,
                    name: product.product_name,
                    status: 'AVAILABLE',
                    numeric_price: product.numeric_price,
                    price: product.price,
                    size_stock: stockMap,
                    available: true
                  });
                }
                continue;
              }

              const sizeKey = resolveSizeStockKey(stockMap, item.size);
              if (!sizeKey) {
                soldItems.push(itemId);
                soldLineItems.push({ id: product.id, size: item.size || '', available_stock: 0, reason: 'INVALID_SIZE' });
                validatedItems.push({
                  id: product.id,
                  size: item.size || '',
                  name: product.product_name,
                  status: product.status,
                  numeric_price: product.numeric_price,
                  size_stock: stockMap,
                  available: false,
                  reason: 'INVALID_SIZE',
                  message: item.size ? `Size ${item.size} is not available for ${product.product_name}.` : 'Please select a size.'
                });
                continue;
              }

              const availStock = stockMap[sizeKey] || 0;
              if (availStock < requestedQty) {
                soldItems.push(itemId);
                soldLineItems.push({ id: product.id, size: sizeKey, available_stock: availStock, reason: availStock === 0 ? 'SOLD_OUT' : 'INSUFFICIENT_STOCK' });
                validatedItems.push({
                  id: product.id,
                  size: sizeKey,
                  name: product.product_name,
                  status: availStock === 0 ? 'SOLD_OUT' : 'AVAILABLE',
                  numeric_price: product.numeric_price,
                  size_stock: stockMap,
                  available_stock: availStock,
                  requested_quantity: requestedQty,
                  available: false,
                  reason: availStock === 0 ? 'SOLD_OUT' : 'INSUFFICIENT_STOCK',
                  message: availStock === 0
                    ? `Size ${sizeKey} is sold out.`
                    : `Only ${availStock} unit${availStock === 1 ? '' : 's'} left in size ${sizeKey}.`
                });
              } else {
                validatedItems.push({
                  id: product.id,
                  size: sizeKey,
                  quantity: requestedQty,
                  available_stock: availStock,
                  size_stock: stockMap,
                  name: product.product_name,
                  status: 'AVAILABLE',
                  numeric_price: product.numeric_price,
                  price: product.price,
                  available: true
                });
              }
            } else {
              validatedItems.push({
                id: product.id,
                name: product.product_name,
                status: 'AVAILABLE',
                numeric_price: product.numeric_price,
                price: product.price,
                available: true
              });
            }
          }
        }

        return jsonResponse({
          valid: (soldItems.length === 0),
          items: validatedItems,
          sold_items: soldItems,
          sold_line_items: soldLineItems,
          reserved_items: []
        });
      } catch (err) {
        return jsonResponse({ error: 'Failed to validate cart: ' + err.message }, 500);
      }
    }

    // =========================================================================
    // API ROUTE: POST /api/create-order
    // Availability verification & Razorpay order creation via D1
    // =========================================================================
    if (request.method === 'POST' && pathname === '/api/create-order') {
      try {
        const data = await request.json();
        const items = data.items || [];
        const customer = data.customer || {};
        const sessionId = data.session_id || '';
        const customerEmail = (customer.email || '').trim();
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

        if (!customerEmail) {
          return jsonResponse({ error: 'Email address is required to place your order.' }, 400);
        }
        if (!emailRegex.test(customerEmail)) {
          return jsonResponse({ error: 'Please enter a valid email address.' }, 400);
        }

        if (!Array.isArray(items) || items.length === 0) {
          return jsonResponse({ error: 'Invalid or empty items list' }, 400);
        }

        // Batched availability + authoritative price verification from Cloudflare D1
        let calculatedSubtotalRupees = 0;
        const authoritativeItems = [];
        if (env.DB) {
          const dbProducts = await fetchAuthoritativeProductsMap(env.DB, items);
          const uniqueItems = mergeCartLineItems(items, dbProducts);
          if (uniqueItems.length === 0) {
            return jsonResponse({ error: 'No valid product IDs provided' }, 400);
          }

          for (const item of uniqueItems) {
            if (isRareHoodiesLocked() && RARE_HOODIES_PRODUCT_IDS.has(item.id)) {
              return jsonResponse({
                error: '8 Rare Hoodies drop unlocks at 5:40 PM IST on Friday, 16 October 2026. This item is not yet released.',
                unreleased_items: [item.id],
                unreleased_product_id: item.id
              }, 400);
            }

            if (isJacketsDropLocked() && JACKETS_DROP_PRODUCT_IDS.has(item.id)) {
              return jsonResponse({
                error: '9 Limited Jackets drop unlocks at 5:45 PM IST on Wednesday, 28 October 2026. This item is not yet released.',
                unreleased_items: [item.id],
                unreleased_product_id: item.id
              }, 400);
            }

            const product = dbProducts.get(item.id.toUpperCase());

            if (!product || product.status !== 'AVAILABLE') {
              return jsonResponse({
                error: 'Sorry, this item has just sold out.',
                sold_items: [item.id],
                sold_out_product_id: item.id,
                sold_out_product_name: product?.product_name || item.id
              }, 400);
            }

            if (typeof product.numeric_price !== 'number' || product.numeric_price <= 0) {
              return jsonResponse({ error: 'Invalid price for item: ' + product.id }, 400);
            }

            let lineQty = 1;
            let resolvedSize = item.size || '';
            if (product.parsed_size_stock) {
              const sizeKey = resolveSizeStockKey(product.parsed_size_stock, item.size);
              if (!sizeKey) {
                return jsonResponse({
                  error: `Please select a valid size (${Object.keys(product.parsed_size_stock).join(', ')}) for ${product.product_name}.`,
                  invalid_size_product_id: product.id
                }, 400);
              }
              const availStock = product.parsed_size_stock[sizeKey] || 0;
              lineQty = Math.max(1, parseInt(item.quantity, 10) || 1);
              if (availStock <= 0) {
                return jsonResponse({
                  error: `Sorry, size ${sizeKey} of ${product.product_name} has sold out.`,
                  sold_items: [product.id],
                  sold_out_product_id: product.id,
                  sold_out_size: sizeKey,
                  sold_out_product_name: product.product_name
                }, 400);
              }
              if (lineQty > availStock) {
                return jsonResponse({
                  error: `Only ${availStock} unit${availStock === 1 ? '' : 's'} available in size ${sizeKey} for ${product.product_name}.`,
                  sold_items: [product.id],
                  sold_out_product_id: product.id,
                  sold_out_size: sizeKey,
                  available_stock: availStock
                }, 400);
              }
              resolvedSize = sizeKey;
            }

            calculatedSubtotalRupees += product.numeric_price * lineQty;
            authoritativeItems.push({
              ...item,
              id: product.id,
              name: product.product_name,
              category: product.category,
              price: product.price,
              numericPrice: product.numeric_price,
              size: resolvedSize || item.size || '',
              quantity: lineQty
            });
          }
        } else {
          return jsonResponse({ error: 'Database binding unavailable for order pricing' }, 500);
        }

        const paymentMethod = data.payment_method === 'cod' ? 'cod' : 'online';
        const shippingChargeRupees = (paymentMethod === 'cod') ? 100 : 0;
        const calculatedTotalRupees = calculatedSubtotalRupees + shippingChargeRupees;

        let chargeRupees = calculatedTotalRupees;
        let advanceAmountRupees = calculatedTotalRupees;
        let remainingAmountRupees = 0;

        if (paymentMethod === 'cod') {
          if (calculatedSubtotalRupees < 199) {
            return jsonResponse({ error: 'Minimum order subtotal for Cash on Delivery is ₹199' }, 400);
          }
          chargeRupees = 199; // ₹199 mandatory advance
          advanceAmountRupees = 199;
          remainingAmountRupees = calculatedTotalRupees - 199;
        }

        const amountInPaise = chargeRupees * 100;
        const key_id = env.RAZORPAY_KEY_ID;
        const key_secret = env.RAZORPAY_KEY_SECRET;

        if (!key_id || !key_secret) {
          return jsonResponse({ error: 'Razorpay credentials not configured in Cloudflare environment.' }, 500);
        }

        const receiptId = 'rcpt_' + Date.now().toString().slice(-8) + '_' + Math.floor(Math.random() * 1000);

        // Call Razorpay API directly from Worker
        const rzpResponse = await fetch('https://api.razorpay.com/v1/orders', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Basic ' + btoa(key_id + ':' + key_secret)
          },
          body: JSON.stringify({
            amount: amountInPaise,
            currency: 'INR',
            receipt: receiptId,
            notes: {
              session_id: sessionId || '',
              payment_method: paymentMethod,
              product_ids: authoritativeItems.map(i => i.size ? `${i.id}(${i.size}x${i.quantity || 1})` : i.id).join(',').slice(0, 250),
              product_names: authoritativeItems.map(i => (i.name || i.id || '').slice(0, 30)).join(', ').slice(0, 100),
              product_subtotal: '₹' + calculatedSubtotalRupees,
              shipping_charge: '₹' + shippingChargeRupees + (paymentMethod === 'cod' ? ' (COD Fee)' : ' (FREE)'),
              total_order_amount: '₹' + calculatedTotalRupees,
              advance_paid_amount: '₹' + advanceAmountRupees,
              remaining_cod_amount: '₹' + remainingAmountRupees,
              customer_name: (customer.name || '').slice(0, 40),
              customer_phone: (customer.phone || '').slice(0, 15),
              items_count: authoritativeItems.reduce((sum, i) => sum + (parseInt(i.quantity, 10) || 1), 0).toString()
            }
          })
        });

        const rzpOrder = await rzpResponse.json();

        if (!rzpResponse.ok) {
          return jsonResponse({ error: rzpOrder.error?.description || 'Razorpay order creation failed' }, rzpResponse.status);
        }

        // Persist order in D1 as PENDING so details are never lost
        if (env.DB) {
          try {
            const pendingOrderId = 'ORD_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
            const pendingOrderNumber = 'ZF-' + Date.now().toString().slice(-6);
            const pendingNow = new Date().toISOString();
            await env.DB.prepare(`
              INSERT INTO orders (
                id, order_number, customer_name, customer_phone, customer_email,
                shipping_address, city, state, pincode, products, shipping_charge, total_amount,
                payment_method, payment_status, order_status, razorpay_order_id,
                advance_amount, remaining_amount, admin_email_sent, customer_email_sent, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PROCESSING', ?, ?, ?, 0, 0, ?, ?)
            `).bind(
              pendingOrderId,
              pendingOrderNumber,
              customer.name || 'Customer',
              customer.phone || '',
              customer.email || '',
              customer.address || '',
              customer.city || '',
              customer.state || '',
              customer.pincode || '',
              JSON.stringify(authoritativeItems),
              shippingChargeRupees,
              calculatedTotalRupees,
              paymentMethod.toUpperCase(),
              'PENDING',
              rzpOrder.id,
              advanceAmountRupees,
              remainingAmountRupees,
              pendingNow,
              pendingNow
            ).run();
          } catch (pendingErr) {
            console.warn('[Pending Order Warning]:', pendingErr.message);
          }
        }

        return jsonResponse({
          order_id: rzpOrder.id,
          amount: rzpOrder.amount,
          currency: rzpOrder.currency || 'INR',
          key_id: key_id,
          receipt: rzpOrder.receipt,
          payment_method: paymentMethod,
          subtotal_amount: calculatedSubtotalRupees,
          shipping_charge: shippingChargeRupees,
          total_amount: calculatedTotalRupees,
          advance_amount: advanceAmountRupees,
          remaining_amount: remainingAmountRupees
        });
      } catch (err) {
        return jsonResponse({ error: 'Server error: ' + err.message }, 500);
      }
    }

    // =========================================================================
    // API ROUTE: POST /api/verify-payment
    // Razorpay Signature Verification + ATOMIC D1 1-of-1 Claim & Completed Reservation
    // =========================================================================
    if (request.method === 'POST' && pathname === '/api/verify-payment') {
      try {
        const data = await request.json();
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = data;

        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
          return jsonResponse({ success: false, error: 'Missing payment signature parameters' }, 400);
        }

        const key_secret = env.RAZORPAY_KEY_SECRET;
        if (!key_secret) {
          return jsonResponse({ success: false, error: 'Razorpay secret key not configured' }, 500);
        }

        let isSignatureValid = false;
        if (razorpay_signature) {
          isSignatureValid = await verifyRazorpaySignature(
            razorpay_order_id,
            razorpay_payment_id,
            razorpay_signature,
            key_secret
          );
        }

        // Direct Razorpay API verification fallback
        if (!isSignatureValid) {
          isSignatureValid = await verifyPaymentWithRazorpayApi(razorpay_order_id, razorpay_payment_id, env);
        }

        if (!isSignatureValid) {
          return jsonResponse({ success: false, error: 'Invalid payment signature. Verification failed.' }, 400);
        }

        const rawItems = data.items || [];
        const customer = data.customer || {};
        const sessionId = data.session_id || data.sessionId || null;
        const customerEmail = (customer.email || '').trim();
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

        if (!customerEmail) {
          return jsonResponse({ success: false, error: 'Email address is required to place your order.' }, 400);
        }
        if (!emailRegex.test(customerEmail)) {
          return jsonResponse({ success: false, error: 'Please enter a valid email address.' }, 400);
        }

        const paymentMethod = data.payment_method === 'cod' ? 'COD' : 'ONLINE';
        const paymentStatus = paymentMethod === 'COD' ? 'ADVANCE_PAID' : 'PAID';

        // Calculate subtotal & shipping securely using authoritative D1 product prices
        let subtotalAmount = 0;
        const items = [];
        if (env.DB) {
          const dbProducts = await fetchAuthoritativeProductsMap(env.DB, rawItems);
          const uniqueItems = mergeCartLineItems(rawItems, dbProducts);
          for (const item of uniqueItems) {
            const product = dbProducts.get(item.id.toUpperCase());
            if (!product || typeof product.numeric_price !== 'number' || product.numeric_price <= 0) {
              return jsonResponse({ success: false, error: 'Invalid product or pricing data in verification: ' + item.id }, 400);
            }
            const qty = product.parsed_size_stock ? Math.max(1, parseInt(item.quantity, 10) || 1) : 1;
            const resolvedSize = product.parsed_size_stock
              ? (resolveSizeStockKey(product.parsed_size_stock, item.size) || item.size || '')
              : (item.size || '');
            subtotalAmount += product.numeric_price * qty;
            items.push({
              ...item,
              id: product.id,
              name: product.product_name,
              category: product.category,
              price: product.price,
              numericPrice: product.numeric_price,
              size: resolvedSize,
              quantity: qty
            });
          }
        } else {
          return jsonResponse({ success: false, error: 'Database binding unavailable for order verification' }, 500);
        }

        const shippingCharge = paymentMethod === 'COD' ? 100 : 0;
        const totalAmount = subtotalAmount + shippingCharge;
        const advanceAmount = paymentMethod === 'COD' ? 199 : totalAmount;
        const remainingAmount = paymentMethod === 'COD' ? Math.max(0, totalAmount - 199) : 0;
        const now = new Date().toISOString();
        let orderId = 'ORD_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
        let orderNumber = 'ZF-' + Date.now().toString().slice(-6);

        if (env.DB) {
          // 1. Idempotency Check: if razorpay_payment_id has already been processed, return existing order
          const existingOrder = await env.DB.prepare(
            "SELECT * FROM orders WHERE razorpay_payment_id = ?"
          ).bind(razorpay_payment_id).first();

          if (existingOrder) {
            // DUPLICATE EMAIL PROTECTION:
            // 1. Admin packing email retry if not yet sent
            if (!existingOrder.admin_email_sent) {
              let parsedProducts = [];
              try {
                parsedProducts = typeof existingOrder.products === 'string' ? JSON.parse(existingOrder.products) : (existingOrder.products || []);
              } catch (e) {}
              await dispatchAdminOrderEmailOnce({
                ...existingOrder,
                products: parsedProducts,
                subtotal_amount: subtotalAmount
              }, existingOrder.id, env, 'verify-payment-retry');
            }

            // 2. Customer confirmation email retry if not yet sent
            if (!existingOrder.customer_email_sent && (existingOrder.customer_email || customer.email)) {
              try {
                const parsedProducts = typeof existingOrder.products === 'string' ? JSON.parse(existingOrder.products) : existingOrder.products;
                const custRes = await sendCustomerOrderConfirmation({
                  ...existingOrder,
                  customer_email: existingOrder.customer_email || customer.email,
                  customer_name: existingOrder.customer_name || customer.name,
                  products: parsedProducts,
                  subtotal_amount: subtotalAmount
                }, env);
                if (custRes && custRes.success) {
                  try {
                    await env.DB.prepare("UPDATE orders SET customer_email_sent = 1, customer_email_sent_at = ? WHERE id = ?")
                      .bind(now, existingOrder.id).run();
                  } catch (e) {}
                }
              } catch (e) {
                console.warn('[Mailjet] Retry customer confirmation failed:', e.message);
              }
            }

            return jsonResponse({
              success: true,
              idempotent: true,
              message: 'Order already confirmed',
              order_id: existingOrder.id,
              order_number: existingOrder.order_number,
              payment_id: existingOrder.razorpay_payment_id,
              payment_method: existingOrder.payment_method,
              payment_status: existingOrder.payment_status,
              subtotal_amount: subtotalAmount,
              shipping_charge: existingOrder.shipping_charge,
              total_amount: existingOrder.total_amount,
              advance_amount: existingOrder.advance_amount,
              remaining_amount: existingOrder.remaining_amount
            });
          }

          // 2. Promote existing PENDING row (atomic claim) or insert new CONFIRMED order,
          //    and decrement inventory ONLY on the winning confirmation transition.
          const existingPending = await env.DB.prepare(
            "SELECT * FROM orders WHERE razorpay_order_id = ? LIMIT 1"
          ).bind(razorpay_order_id).first().catch(() => null);

          let shouldClaimInventory = false;
          if (existingPending) {
            orderId = existingPending.id;
            orderNumber = existingPending.order_number || orderNumber;
            const updRes = await env.DB.prepare(`
              UPDATE orders SET
                customer_name = ?,
                customer_phone = ?,
                customer_email = ?,
                shipping_address = ?,
                city = ?,
                state = ?,
                pincode = ?,
                products = ?,
                shipping_charge = ?,
                total_amount = ?,
                payment_method = ?,
                payment_status = ?,
                order_status = 'CONFIRMED',
                razorpay_payment_id = ?,
                advance_amount = ?,
                remaining_amount = ?,
                updated_at = ?
              WHERE id = ? AND order_status != 'CONFIRMED'
            `).bind(
              customer.name || existingPending.customer_name || 'Customer',
              customer.phone || existingPending.customer_phone || '',
              customer.email || existingPending.customer_email || '',
              customer.address || existingPending.shipping_address || '',
              customer.city || existingPending.city || '',
              customer.state || existingPending.state || '',
              customer.pincode || existingPending.pincode || '',
              JSON.stringify(items),
              shippingCharge,
              totalAmount,
              paymentMethod,
              paymentStatus,
              razorpay_payment_id,
              advanceAmount,
              remainingAmount,
              now,
              existingPending.id
            ).run();
            shouldClaimInventory = (updRes?.meta?.changes || 0) > 0;
          } else {
            shouldClaimInventory = true;
            try {
              await env.DB.prepare(`
                INSERT INTO orders (
                  id, order_number, customer_name, customer_phone, customer_email,
                  shipping_address, city, state, pincode, products, shipping_charge, total_amount,
                  payment_method, payment_status, order_status, razorpay_order_id,
                  razorpay_payment_id, advance_amount, remaining_amount, admin_email_sent, customer_email_sent, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
              `).bind(
                orderId,
                orderNumber,
                customer.name || 'Customer',
                customer.phone || '',
                customer.email || '',
                customer.address || '',
                customer.city || '',
                customer.state || '',
                customer.pincode || '',
                JSON.stringify(items),
                shippingCharge,
                totalAmount,
                paymentMethod,
                paymentStatus,
                'CONFIRMED',
                razorpay_order_id,
                razorpay_payment_id,
                advanceAmount,
                remainingAmount,
                now,
                now
              ).run();
            } catch (insertErr) {
              await env.DB.prepare(`
                INSERT INTO orders (
                  id, order_number, customer_name, customer_phone, customer_email,
                  shipping_address, city, state, pincode, products, shipping_charge, total_amount,
                  payment_method, payment_status, order_status, razorpay_order_id,
                  razorpay_payment_id, advance_amount, remaining_amount, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              `).bind(
                orderId,
                orderNumber,
                customer.name || 'Customer',
                customer.phone || '',
                customer.email || '',
                customer.address || '',
                customer.city || '',
                customer.state || '',
                customer.pincode || '',
                JSON.stringify(items),
                shippingCharge,
                totalAmount,
                paymentMethod,
                paymentStatus,
                'CONFIRMED',
                razorpay_order_id,
                razorpay_payment_id,
                advanceAmount,
                remainingAmount,
                now,
                now
              ).run();
            }
          }

          // 3. Decrement per-size stock (CAS) or mark 1-of-1 SOLD_OUT exactly once per order
          if (shouldClaimInventory) {
            await claimOrderedInventoryAtomic(env.DB, items, sessionId, now);
          }

          // 4. Send Admin Packing Notification Email via Mailjet (Independent & Protected)
          const orderPayload = {
            id: orderId,
            order_number: orderNumber,
            customer_name: customer.name || 'Customer',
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
            created_at: now
          };

          await dispatchAdminOrderEmailOnce(orderPayload, orderId, env, 'verify-payment');

          // 5. Send Customer Confirmation Email via Mailjet (Independent & Protected)
          if (customer.email && customer.email.includes('@')) {
            try {
              const custEmailResult = await sendCustomerOrderConfirmation(orderPayload, env);
              if (custEmailResult && custEmailResult.success) {
                try {
                  await env.DB.prepare("UPDATE orders SET customer_email_sent = 1, customer_email_sent_at = ? WHERE id = ?")
                    .bind(now, orderId).run();
                } catch (dbErr) {
                  try {
                    await env.DB.prepare("ALTER TABLE orders ADD COLUMN customer_email_sent INTEGER DEFAULT 0").run();
                    await env.DB.prepare("ALTER TABLE orders ADD COLUMN customer_email_sent_at TEXT").run();
                    await env.DB.prepare("UPDATE orders SET customer_email_sent = 1, customer_email_sent_at = ? WHERE id = ?")
                      .bind(now, orderId).run();
                  } catch (alterErr) {}
                }
              }
            } catch (custEmailErr) {
              console.error('[Customer Email Error]:', custEmailErr.message);
            }
          }
        }

        return jsonResponse({
          success: true,
          message: 'Payment verified and order confirmed in D1 database',
          order_id: orderId,
          order_number: orderNumber,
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
        return jsonResponse({ success: false, error: 'Verification error: ' + err.message }, 500);
      }
    }

    // =========================================================================
    // API ROUTE: POST /api/check-order-status
    // Checks Razorpay directly if an order has been paid (essential for mobile UPI)
    // =========================================================================
    if (request.method === 'POST' && pathname === '/api/check-order-status') {
      try {
        const data = await request.json();
        const { razorpay_order_id, customer, items, payment_method } = data;
        if (!razorpay_order_id) {
          return jsonResponse({ success: false, error: 'Missing razorpay_order_id' }, 400);
        }

        const key_id = env.RAZORPAY_KEY_ID;
        const key_secret = env.RAZORPAY_KEY_SECRET;
        if (!key_id || !key_secret) {
          return jsonResponse({ success: false, error: 'Razorpay credentials missing' }, 500);
        }

        // Check if order is already confirmed in D1
        if (env.DB) {
          const existing = await env.DB.prepare(
            "SELECT * FROM orders WHERE razorpay_order_id = ? AND order_status = 'CONFIRMED' AND payment_status IN ('PAID', 'ADVANCE_PAID')"
          ).bind(razorpay_order_id).first();
          if (existing) {
            if (!existing.admin_email_sent) {
              let parsedExistingProducts = [];
              try {
                parsedExistingProducts = typeof existing.products === 'string' ? JSON.parse(existing.products) : (existing.products || []);
              } catch (e) {}
              await dispatchAdminOrderEmailOnce({
                ...existing,
                products: parsedExistingProducts
              }, existing.id, env, 'check-order-status-retry');
            }
            return jsonResponse({
              success: true,
              paid: true,
              order_id: existing.id,
              order_number: existing.order_number,
              payment_id: existing.razorpay_payment_id
            });
          }
        }

        // Query Razorpay API directly for payments on this order
        const rzpRes = await fetch(`https://api.razorpay.com/v1/orders/${razorpay_order_id}/payments`, {
          headers: { 'Authorization': 'Basic ' + btoa(key_id + ':' + key_secret) }
        });
        if (!rzpRes.ok) {
          return jsonResponse({ success: false, paid: false, error: 'Could not fetch payments from Razorpay' });
        }

        const paymentsData = await rzpRes.json();
        const successfulPayment = paymentsData.items?.find(p => p.status === 'captured');

        if (!successfulPayment) {
          return jsonResponse({ success: true, paid: false, message: 'No captured payment found yet' });
        }

        // PAYMENT IS CAPTURED! Process order and claim inventory atomically
        const now = new Date().toISOString();
        let orderId = 'ORD_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
        let orderNumber = 'ZF-' + Date.now().toString().slice(-6);
        const finalCust = customer || {};
        const pMethod = payment_method === 'cod' ? 'COD' : 'ONLINE';
        const pStatus = pMethod === 'COD' ? 'ADVANCE_PAID' : 'PAID';

        let subtotalAmount = 0;
        const finalItems = [];
        if (env.DB && Array.isArray(items) && items.length > 0) {
          const dbProducts = await fetchAuthoritativeProductsMap(env.DB, items);
          const rawFinalItems = mergeCartLineItems(items, dbProducts);
          for (const item of rawFinalItems) {
            const product = dbProducts.get(item.id.toUpperCase());
            const p = product?.numeric_price || 0;
            const qty = product?.parsed_size_stock ? Math.max(1, parseInt(item.quantity, 10) || 1) : 1;
            const resolvedSize = product?.parsed_size_stock
              ? (resolveSizeStockKey(product.parsed_size_stock, item.size) || item.size || '')
              : (item.size || '');
            subtotalAmount += p * qty;
            finalItems.push(product ? {
              ...item,
              id: product.id,
              name: product.product_name,
              category: product.category,
              price: product.price,
              numericPrice: p,
              size: resolvedSize,
              quantity: qty
            } : item);
          }
        }

        const shippingCharge = pMethod === 'COD' ? 100 : 0;
        const totalAmount = subtotalAmount + shippingCharge;
        const advanceAmount = pMethod === 'COD' ? 199 : totalAmount;
        const remainingAmount = pMethod === 'COD' ? Math.max(0, totalAmount - 199) : 0;

        if (env.DB) {
          // 1. Promote pending order atomically before claiming inventory
          const existingPending = await env.DB.prepare(
            "SELECT * FROM orders WHERE razorpay_order_id = ?"
          ).bind(razorpay_order_id).first();

          let inventoryItemsToClaim = finalItems;
          let shouldClaimInventory = false;
          if (existingPending) {
            orderId = existingPending.id;
            orderNumber = existingPending.order_number || orderNumber;
            try {
              const pendingParsed = typeof existingPending.products === 'string'
                ? JSON.parse(existingPending.products)
                : (existingPending.products || []);
              if (!inventoryItemsToClaim.length && Array.isArray(pendingParsed)) {
                inventoryItemsToClaim = pendingParsed;
              }
            } catch (e) {}
            const updRes = await env.DB.prepare(`
              UPDATE orders SET
                order_status = 'CONFIRMED',
                payment_status = ?,
                razorpay_payment_id = ?,
                updated_at = ?
              WHERE id = ? AND order_status != 'CONFIRMED'
            `).bind(pStatus, successfulPayment.id, now, existingPending.id).run();
            shouldClaimInventory = (updRes?.meta?.changes || 0) > 0;
          } else {
            shouldClaimInventory = true;
            await env.DB.prepare(`
              INSERT INTO orders (
                id, order_number, customer_name, customer_phone, customer_email,
                shipping_address, city, state, pincode, products, shipping_charge, total_amount,
                payment_method, payment_status, order_status, razorpay_order_id,
                razorpay_payment_id, advance_amount, remaining_amount, admin_email_sent, customer_email_sent, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CONFIRMED', ?, ?, ?, ?, 0, 0, ?, ?)
            `).bind(
              orderId,
              orderNumber,
              finalCust.name || 'Customer',
              finalCust.phone || '',
              finalCust.email || '',
              finalCust.address || '',
              finalCust.city || '',
              finalCust.state || '',
              finalCust.pincode || '',
              JSON.stringify(finalItems),
              shippingCharge,
              totalAmount,
              pMethod,
              pStatus,
              razorpay_order_id,
              successfulPayment.id,
              advanceAmount,
              remainingAmount,
              now,
              now
            ).run();
          }

          if (shouldClaimInventory) {
            await claimOrderedInventoryAtomic(env.DB, inventoryItemsToClaim, null, now);
          }

          // 3. Send Mailjet admin + customer notifications if not sent yet
          const orderPayload = {
            id: orderId,
            order_number: orderNumber,
            customer_name: finalCust.name || existingPending?.customer_name || 'Customer',
            customer_phone: finalCust.phone || existingPending?.customer_phone || '',
            customer_email: finalCust.email || existingPending?.customer_email || '',
            shipping_address: finalCust.address || existingPending?.shipping_address || '',
            city: finalCust.city || existingPending?.city || '',
            state: finalCust.state || existingPending?.state || '',
            pincode: finalCust.pincode || existingPending?.pincode || '',
            products: finalItems.length ? finalItems : (existingPending?.products ? JSON.parse(existingPending.products) : []),
            subtotal_amount: subtotalAmount || Math.max(0, (existingPending?.total_amount || 0) - (existingPending?.shipping_charge || shippingCharge)),
            shipping_charge: existingPending?.shipping_charge ?? shippingCharge,
            total_amount: existingPending?.total_amount || totalAmount,
            payment_method: existingPending?.payment_method || pMethod,
            payment_status: pStatus,
            order_status: 'CONFIRMED',
            razorpay_order_id: razorpay_order_id,
            razorpay_payment_id: successfulPayment.id,
            advance_amount: existingPending?.advance_amount ?? advanceAmount,
            remaining_amount: existingPending?.remaining_amount ?? remainingAmount,
            created_at: now
          };

          await dispatchAdminOrderEmailOnce(orderPayload, orderId, env, 'check-order-status');

          if ((!existingPending || !existingPending.customer_email_sent) && orderPayload.customer_email && orderPayload.customer_email.includes('@')) {
            try {
              const custRes = await sendCustomerOrderConfirmation(orderPayload, env);
              if (custRes && custRes.success) {
                await env.DB.prepare("UPDATE orders SET customer_email_sent = 1, customer_email_sent_at = ? WHERE id = ?").bind(now, orderId).run().catch(() => {});
              }
            } catch (e) {}
          }
        }

        return jsonResponse({
          success: true,
          paid: true,
          order_id: orderId,
          order_number: orderNumber,
          payment_id: successfulPayment.id
        });
      } catch (err) {
        return jsonResponse({ success: false, error: err.message }, 500);
      }
    }

    // =========================================================================
    // API ROUTE: POST /api/razorpay-webhook and /api/webhook
    // Authenticated Razorpay webhook receiver (HMAC signature + API fallback)
    // =========================================================================
    if (request.method === 'POST' && (pathname === '/api/razorpay-webhook' || pathname === '/api/webhook')) {
      try {
        const bodyText = await request.text();
        const sigHeader = request.headers.get('X-Razorpay-Signature') || request.headers.get('x-razorpay-signature') || '';
        const webhookSecret = (env.RAZORPAY_WEBHOOK_SECRET || '').trim();

        let signatureVerified = false;
        if (webhookSecret) {
          signatureVerified = await verifyHmacSha256Hex(bodyText, sigHeader, webhookSecret);
          if (!signatureVerified) {
            return jsonResponse({ status: 'error', message: 'Invalid webhook signature' }, 401);
          }
        }

        const eventData = JSON.parse(bodyText);

        if (eventData.event === 'payment.captured' || eventData.event === 'order.paid') {
          const paymentEntity = eventData.payload?.payment?.entity || {};
          const razorpay_order_id = paymentEntity.order_id;
          const razorpay_payment_id = paymentEntity.id;

          // If RAZORPAY_WEBHOOK_SECRET isn't configured, verify payment authenticity via Razorpay REST API
          if (!signatureVerified) {
            const apiVerified = await verifyPaymentWithRazorpayApi(razorpay_order_id, razorpay_payment_id, env);
            if (!apiVerified) {
              return jsonResponse({ status: 'error', message: 'Unverified webhook payment event' }, 401);
            }
          }

          if (razorpay_order_id && env.DB) {
            const now = new Date().toISOString();
            const existing = await env.DB.prepare(
              "SELECT * FROM orders WHERE razorpay_order_id = ?"
            ).bind(razorpay_order_id).first();

            if (existing) {
              let pList = [];
              try {
                pList = typeof existing.products === 'string' ? JSON.parse(existing.products) : (existing.products || []);
              } catch (e) {}

              const wasAlreadyConfirmed = existing.order_status === 'CONFIRMED' && existing.razorpay_payment_id === razorpay_payment_id;
              const resolvedMethod = (existing.payment_method || 'ONLINE').toUpperCase();
              const resolvedPaymentStatus = resolvedMethod === 'COD' ? 'ADVANCE_PAID' : 'PAID';

              if (!wasAlreadyConfirmed) {
                const updRes = await env.DB.prepare(`
                  UPDATE orders SET
                    order_status = 'CONFIRMED',
                    payment_status = ?,
                    razorpay_payment_id = ?,
                    updated_at = ?
                  WHERE id = ? AND order_status != 'CONFIRMED'
                `).bind(resolvedPaymentStatus, razorpay_payment_id, now, existing.id).run();

                if ((updRes?.meta?.changes || 0) > 0) {
                  await claimOrderedInventoryAtomic(env.DB, pList, null, now);
                }
              }

              const subtotalVal = Math.max(0, (existing.total_amount || 0) - (existing.shipping_charge || 0));
              const orderPayload = {
                ...existing,
                products: pList,
                subtotal_amount: subtotalVal,
                payment_status: resolvedPaymentStatus,
                order_status: 'CONFIRMED',
                razorpay_payment_id
              };

              if (!existing.admin_email_sent) {
                await dispatchAdminOrderEmailOnce(orderPayload, existing.id, env, 'razorpay-webhook');
              }

              if (!existing.customer_email_sent && existing.customer_email && existing.customer_email.includes('@')) {
                try {
                  const custRes = await sendCustomerOrderConfirmation(orderPayload, env);
                  if (custRes && custRes.success) {
                    await env.DB.prepare("UPDATE orders SET customer_email_sent = 1, customer_email_sent_at = ? WHERE id = ?").bind(now, existing.id).run().catch(() => {});
                  }
                } catch (e) {}
              }

              if (wasAlreadyConfirmed) {
                return jsonResponse({ status: 'ok', idempotent: true });
              }
            }
          }
        }

        return jsonResponse({ status: 'ok' });
      } catch (err) {
        return jsonResponse({ status: 'error', message: err.message }, 400);
      }
    }

    // =========================================================================
    // STATIC ASSETS FALLBACK (Pages / Workers Static Assets)
    // =========================================================================
    if (pathname === '/admin') {
      const adminUrl = new URL('/admin.html', request.url);
      if (env.ASSETS) {
        return env.ASSETS.fetch(new Request(adminUrl, request));
      }
    }

    // Block direct access to unreleased 8 Rare Hoodies images before 5:40 PM IST
    if (isRareHoodiesLocked() && /^\/images\/h(7[5-9]|8[0-1])-/.test(pathname)) {
      return new Response('403 Forbidden: 8 Rare Hoodies media unlocks at 5:40 PM IST on Friday, 16 October 2026', {
        status: 403,
        headers: { 'Content-Type': 'text/plain' }
      });
    }

    // Block direct access to unreleased 9 Limited Jackets images before 5:45 PM IST
    if (isJacketsDropLocked() && /^\/images\/zf0(6[2-9]|70)-/.test(pathname)) {
      return new Response('403 Forbidden: 9 Limited Jackets media unlocks at 5:45 PM IST on Wednesday, 28 October 2026', {
        status: 403,
        headers: { 'Content-Type': 'text/plain' }
      });
    }

    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.ok) {
        if (/^\/catalogue\.[a-f0-9]+\.js$/i.test(pathname)) {
          const headers = new Headers(assetRes.headers);
          headers.set('Cache-Control', 'public, max-age=31536000, immutable');
          return new Response(assetRes.body, {
            status: assetRes.status,
            statusText: assetRes.statusText,
            headers
          });
        }
        if (pathname.startsWith('/images/')) {
          const headers = new Headers(assetRes.headers);
          headers.set('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=86400');
          return new Response(assetRes.body, {
            status: assetRes.status,
            statusText: assetRes.statusText,
            headers
          });
        }
      }
      return assetRes;
    }

    return new Response('404 Not Found', { status: 404 });
  }
};
