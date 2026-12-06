// functions/api/save-cart.js
// POST /api/save-cart

import { plainField, isSafeEmail, isOrderId } from './_shared.js';

export async function onRequestPost({ request, env }) {
  try {
    const body = await request.json();
    const { orderId, email, isRecovery } = body;
    const phone = plainField(body.phone, 60), packSize = plainField(body.packSize), packType = plainField(body.packType);

    if (!email || !orderId || !isSafeEmail(email) || !isOrderId(orderId)) return new Response("Missing info", { status: 400 });

    const kvKey = `order:${orderId}`;
    
    let order = {};
    const raw = await env.ORDERS_KV.get(kvKey);
    if (raw) {
        order = JSON.parse(raw);
    } else {
        order = { 
            orderId, 
            status: 'draft', 
            createdAt: new Date().toISOString() 
        };
    }

    if (order.status !== 'draft' && order.status !== 'abandoned') {
        return new Response("Order already processed", { status: 200 });
    }

    order.email = email;
    order.phone = phone || order.phone;
    order.packSize = packSize || order.packSize;
    order.packType = packType || order.packType;
    order.updatedAt = new Date().toISOString();
    
    // NEW: If this session was recovered, mark it permanently
    if (isRecovery) {
        order.wasRecovered = true;
    }

    await env.ORDERS_KV.put(kvKey, JSON.stringify(order));

    return new Response(JSON.stringify({ ok: true }), { 
        headers: { "Content-Type": "application/json" } 
    });

  } catch (err) {
    return new Response(JSON.stringify({ error: err.message }), { status: 500 });
  }
}