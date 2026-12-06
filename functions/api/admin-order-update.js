// functions/api/admin-order-update.js
//
// POST /api/admin-order-update?key=ADMIN_KEY
// Body: { orderId: string, status: string }
//
// Used by the admin dashboard to move orders through:
//   checkout_created → paid → printing → shipped → complete
//
// On success we:
//   1) Update the order in KV
//   2) Optionally email the customer for printing/shipped/complete
//   3) Return { success: true, order } as JSON

import { ornamentDesignsText, santaLetterText, baubleCardText, magnetCardText, colourWipeText, snapInText, esc } from './_shared.js';

const CUSTOMER_STATUS_MESSAGES = {
  printing: {
    subject: "Your Magnetic Memories order is being prepared 🖨️",
    intro: "Good news — we’ve started preparing your order!",
    body: "We’re carefully making it so it looks absolutely perfect.",
  },
  shipped: {
    subject: "Your Magnetic Memories order is on its way 🚚",
    intro: "Your order has been shipped!",
    body: "It’ll be with you soon. Thanks for ordering from Magnetic Memories.",
  },
  complete: {
    subject: "Your Magnetic Memories order is complete ✅",
    intro: "Your order is now complete.",
    body: "We hope you love your new memories. Thanks again for your order!",
  },
};

export async function onRequestPost(context) {
  const { env, request } = context;

  // --- 1. Check admin key ---
  const url = new URL(request.url);
  const key = request.headers.get("Authorization")?.replace("Bearer ", "") || url.searchParams.get("key");

  if (!env.ADMIN_KEY || key !== env.ADMIN_KEY) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  // --- 2. Parse body ---
  let payload;
  try {
    payload = await request.json();
  } catch (err) {
    console.error("admin-order-update: invalid JSON body", err);
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const { orderId, status } = payload || {};

  if (!orderId || !status) {
    return jsonResponse(
      { error: "orderId and status are required" },
      400
    );
  }

  const kvKey = `order:${orderId}`;

  // --- 3. Load existing order ---
  let raw;
  try {
    raw = await env.ORDERS_KV.get(kvKey);
  } catch (err) {
    console.error("admin-order-update: KV get failed", err);
    return jsonResponse({ error: "Failed to load order" }, 500);
  }

  if (!raw) {
    return jsonResponse({ error: "Order not found" }, 404);
  }

  let order;
  try {
    order = JSON.parse(raw);
  } catch (err) {
    console.error("admin-order-update: invalid JSON in KV", err);
    return jsonResponse({ error: "Stored order is invalid JSON" }, 500);
  }

  const previousStatus = order.status;

  // --- 4. Update order ---
  const now = new Date().toISOString();
  order.status = status;
  order.updatedAt = now;

  try {
    await env.ORDERS_KV.put(kvKey, JSON.stringify(order));
  } catch (err) {
    console.error("admin-order-update: KV put failed", err);
    return jsonResponse({ error: "Failed to update order" }, 500);
  }

  // --- 5. Optionally email customer on certain statuses ---
  try {
    await maybeSendCustomerStatusEmail(env, order, previousStatus, status);
  } catch (err) {
    // Do NOT fail the update if email sending fails
    console.error("admin-order-update: failed to send status email", err);
  }

  // --- 6. Return clean JSON so admin.js is happy ---
  return jsonResponse({ success: true, order }, 200);
}

// Helper to send JSON responses
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Send customer email when we move into printing / shipped / complete
async function maybeSendCustomerStatusEmail(env, order, prevStatus, newStatus) {
  const messageDef = CUSTOMER_STATUS_MESSAGES[newStatus];
  if (!messageDef) return; // nothing to do for other statuses

  const apiKey = env.RESEND_API_KEY;
  const from = env.RESEND_FROM_EMAIL;
  const to = order.email;

  if (!apiKey || !from || !to) {
    console.warn(
      "admin-order-update: missing email config; skipping customer status email"
    );
    return;
  }

  const subject = messageDef.subject;
  const html = buildCustomerEmailHtml(order, newStatus, messageDef);

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [to],
      subject,
      html,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    console.error(
      "admin-order-update: Resend email failed",
      res.status,
      text
    );
  }
}

// Very simple HTML email body
function buildCustomerEmailHtml(order, status, messageDef) {
  const prettyStatus =
    status.charAt(0).toUpperCase() + status.slice(1);

  // Ornament orders: count is numeric and design names come from the fixed whitelist
  const ornamentDesigns = order.productType === 'ornament' ? ornamentDesignsText(order.ornamentDesigns) : "";
  const ornamentLine = `${Number(order.packSize) || 1}× Christmas Colour-In Ornament${ornamentDesigns ? ` (${ornamentDesigns})` : ""}`;
  // Santa letter orders: same - numeric count, letter and bauble names from the fixed whitelists
  const santaLetters = order.productType === 'santa_letter' ? santaLetterText(order.santaLetters) : "";
  const santaLine = `${Number(order.packSize) || 1}× Letter from Santa${santaLetters ? ` (${santaLetters})` : ""}`;
  // Photo bauble card orders: same - numeric count, colour and card names from the fixed
  // whitelists (escaped, as "Berries & Bow" has an ampersand)
  const baubleCards = order.productType === 'bauble_card' ? baubleCardText(order.baubleCards) : "";
  const baubleLine = `${Number(order.packSize) || 1}× Photo Bauble Card${baubleCards ? ` (${esc(baubleCards)})` : ""}`;
  // Christmas magnet card orders: same - numeric count, design / orientation / frame text
  // from the fixed whitelists (escaped like the bauble cards)
  const magnetCards = order.productType === 'magnet_card' ? magnetCardText(order.magnetCards) : "";
  const magnetCardLine = `${Number(order.packSize) || 1}× Christmas Magnet Card${magnetCards ? ` (${esc(magnetCards)})` : ""}`;
  // Christmas colour & wipe orders: same - numeric count, design names from the fixed whitelist
  // (escaped, as the product name and "Snowman & Presents" have ampersands)
  const colourWipes = order.productType === 'colour_wipe' ? colourWipeText(order.colourWipeDesigns) : "";
  const colourWipeLine = `${Number(order.packSize) || 1}× Christmas Colour &amp; Wipe Set${colourWipes ? ` (${esc(colourWipes)})` : ""}`;
  // Christmas snap-in magnet orders: same - numeric count, colour and card names from the fixed whitelists
  const snapIns = order.productType === 'snap_in' ? snapInText(order.snapIns) : "";
  const snapInLine = `${Number(order.packSize) || 1}× Christmas Snap-In Magnet${snapIns ? ` (${esc(snapIns)})` : ""}`;

  return `
  <div style="font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; line-height: 1.6; color: #111;">
    <h2>Magnetic Memories – Order update</h2>
    <p>${messageDef.intro}</p>
    <p>${messageDef.body}</p>
    <hr />
    <p><strong>Order ID:</strong> ${esc(order.orderId)}</p>
    <p><strong>Current status:</strong> ${esc(prettyStatus)}</p>
    ${
      order.productType === 'keyring' 
      ? `<p><strong>Product:</strong> Double-Sided Keyring</p>` 
      : order.productType === 'ornament'
      ? `<p><strong>Product:</strong> ${ornamentLine}</p>`
      : order.productType === 'santa_letter'
      ? `<p><strong>Product:</strong> ${santaLine}</p>`
      : order.productType === 'bauble_card'
      ? `<p><strong>Product:</strong> ${baubleLine}</p>`
      : order.productType === 'magnet_card'
      ? `<p><strong>Product:</strong> ${magnetCardLine}</p>`
      : order.productType === 'colour_wipe'
      ? `<p><strong>Product:</strong> ${colourWipeLine}</p>`
      : order.productType === 'snap_in'
      ? `<p><strong>Product:</strong> ${snapInLine}</p>`
      : (order.packSize ? `<p><strong>Pack:</strong> ${esc(order.packSize)} items</p>` : "")
    }
    <p style="margin-top: 24px; font-size: 13px; color: #555;">
      If you have any questions, just reply to this email.
    </p>
  </div>
  `;
}