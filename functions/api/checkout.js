import {
  STANDARD_PACKS, STANDARD_PRICES,
  BINGO_PACKS, BINGO_PRICES,
  VALENTINES_PACKS, VALENTINES_PRICES,
  FLEXI_PRICE, MOTHERS_PACKAGES, FRAME_PRICES, VOUCHERS,
  keyringPrice, BUNDLE_PRICE, LARGE_MAGNET_PRICES, promoPercent,
  ORNAMENT_PRICES, ornamentDesignsText,
  santaLetterItems, santaLetterTotal, santaLetterText,
  BAUBLE_CARD_PRICES, baubleCardItems, baubleCardText,
  magnetCardItems, magnetCardTotal, magnetCardText, magnetCardFrames,
  colourWipeItems, colourWipeTotal, colourWipeText,
  snapInItems, snapInTotal, snapInText,
  cleanVoucherCode, voucherBalance, holdVoucher, releaseVoucherHolds,
  jsonResponse,
  sendPaidEmail, sendBingoEmail, sendAdminEmail, sendPaidTelegram, siteOrigin,
} from './_shared.js';

export async function onRequestPost({ request, env }) {
  try {
    const body = await request.json().catch(() => null);
    const orderId = body?.orderId;
    // Gift vouchers are stored upper case (voucher:MM-ABCD): use that form everywhere below
    const voucherCode = cleanVoucherCode(body?.voucherCode);
    let eventTag = body?.event || null;

    if (!orderId) return jsonResponse({ error: "Missing orderId." }, 400);

    const kvKey = `order:${orderId}`;
    let kvOrder = null;
    try {
      const kvRaw = await env.ORDERS_KV.get(kvKey);
      if (kvRaw) kvOrder = JSON.parse(kvRaw);
    } catch (e) {
      console.error("KV get error:", e);
    }

    // Guest self-uploads are never paid through the shop checkout
    if (kvOrder && kvOrder.source === 'guest') {
      return jsonResponse({ error: "This order can't be paid here." }, 400);
    }

    const site = siteOrigin(request); // the address the customer is shopping on
    let successPage = "return.html";
    if (kvOrder?.event === 'BINGO') successPage = "bingo-return.html";
    const successUrl = `${site}/${successPage}?status=success&orderId=${encodeURIComponent(orderId)}`;

    if (kvOrder && ['paid', 'printing', 'shipped', 'completed'].includes(kvOrder.status)) {
      return jsonResponse({ checkoutUrl: successUrl });
    }

    if (kvOrder && kvOrder.stripeSessionId) {
      try {
        const sessionRes = await fetch(`https://api.stripe.com/v1/checkout/sessions/${kvOrder.stripeSessionId}`, {
          headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
        });
        if (sessionRes.ok) {
          const existing = await sessionRes.json();
          if (existing.status === 'open') return jsonResponse({ checkoutUrl: existing.url });
        }
      } catch (e) {
        console.error("Session check failed:", e);
      }
    }

    if (!eventTag && kvOrder?.event) eventTag = kvOrder.event;
    const productType = kvOrder?.productType || body?.productType || 'standard';
    const packSizeRaw = kvOrder?.packSize || body?.packSize;

    let price = 0;
    let productName = "";
    let productDesc = "";
    let isVoucherPurchase = false;

    if (typeof packSizeRaw === 'string' && packSizeRaw.startsWith('voucher_')) {
      const v = VOUCHERS[packSizeRaw];
      if (!v) return jsonResponse({ error: "Invalid voucher type" }, 400);
      price = v.price;
      productName = v.label;
      productDesc = "Digital code sent via email upon payment.";
      isVoucherPurchase = true;
    } else if (productType === 'keyring') {
      const krQty = Number(packSizeRaw) === 2 ? 2 : 1;
      price = keyringPrice(krQty);
      productName = krQty === 2 ? "2 Double-Sided Photo Keyrings" : "Double-Sided Photo Keyring";
      productDesc = "Premium keyring with front and back photos";
    } else if (productType === 'bundle') {
      price = BUNDLE_PRICE;
      productName = "Any 2 Bundle (Bottle Opener / Mirror Keyring)";
      productDesc = "Two personalised 58mm pieces — mix & match";
    } else if (productType === 'ornament') {
      const size = Number(packSizeRaw);
      price = ORNAMENT_PRICES[size];
      // Never send a £0 / missing price to Stripe (or open a session for a missing order)
      if (!kvOrder || !price) return jsonResponse({ error: "Invalid ornament order." }, 400);
      const designs = ornamentDesignsText(kvOrder.ornamentDesigns);
      productName = size === 1 ? 'Christmas Colour-In Ornament' : `${size} Christmas Colour-In Ornaments`;
      productDesc = 'Kids colour it in · your photo magnet in the middle' + (designs ? ' — ' + designs : '');
    } else if (productType === 'santa_letter') {
      const size = Number(packSizeRaw);
      // Priced from the stored letters (which must still match the pack size)
      const letters = santaLetterItems(kvOrder?.santaLetters, size);
      price = santaLetterTotal(letters);
      // Never send a £0 / missing price to Stripe (or open a session for a missing order)
      if (!kvOrder || !price) return jsonResponse({ error: "Invalid letter order." }, 400);
      const text = santaLetterText(letters);
      productName = size === 1 ? 'Letter from Santa' : `${size} Letters from Santa`;
      productDesc = 'With a Santa Cam from the North Pole' + (text ? ' — ' + text : '');
    } else if (productType === 'bauble_card') {
      const size = Number(packSizeRaw);
      // Whole-pack price, only while the stored baubles still match the pack size
      const cards = baubleCardItems(kvOrder?.baubleCards, size);
      price = cards ? BAUBLE_CARD_PRICES[size] : 0;
      // Never send a £0 / missing price to Stripe (or open a session for a missing order)
      if (!kvOrder || !price) return jsonResponse({ error: "Invalid bauble card order." }, 400);
      const text = baubleCardText(cards);
      productName = size === 1 ? 'Photo Bauble Card' : `${size} Photo Bauble Cards`;
      productDesc = 'Your photo in a 3D-printed bauble on a Christmas card' + (text ? ' — ' + text : '');
    } else if (productType === 'magnet_card') {
      const size = Number(packSizeRaw);
      // Pack price plus any frames, only while the stored cards still match the pack size
      const cards = magnetCardItems(kvOrder?.magnetCards, size);
      price = cards ? magnetCardTotal(cards) : 0;
      // Never send a £0 / missing price to Stripe (or open a session for a missing order)
      if (!kvOrder || !price) return jsonResponse({ error: "Invalid magnet card order." }, 400);
      const text = magnetCardText(cards);
      const frames = magnetCardFrames(cards);
      productName = size === 1 ? 'Christmas Magnet Card' : `${size} Christmas Magnet Cards`;
      productDesc = 'Your photo on a large 2.5×3.5″ magnet on a Christmas card' + (text ? ' — ' + text : '')
        + (frames ? ` (incl. ${frames} frame${frames === 1 ? '' : 's'})` : '');
    } else if (productType === 'colour_wipe') {
      const size = Number(packSizeRaw);
      // £10.00 a set, priced from the stored designs (which must still match the pack size)
      const designs = colourWipeItems(kvOrder?.colourWipeDesigns, size);
      price = colourWipeTotal(designs);
      // Never send a £0 / missing price to Stripe (or open a session for a missing order)
      if (!kvOrder || !price) return jsonResponse({ error: "Invalid colour & wipe order." }, 400);
      const text = colourWipeText(designs);
      productName = size === 1 ? 'Christmas Colour & Wipe Set' : `${size} Christmas Colour & Wipe Sets`;
      productDesc = (text ? text + ' — ' : '') + 'wipe-clean colouring with 3 pens';
    } else if (productType === 'snap_in') {
      const size = Number(packSizeRaw);
      // Priced from the stored magnets (which must still match the pack size)
      const magnets = snapInItems(kvOrder?.snapIns, size);
      price = snapInTotal(magnets);
      // Never send a £0 / missing price to Stripe (or open a session for a missing order)
      if (!kvOrder || !price) return jsonResponse({ error: "Invalid snap-in magnet order." }, 400);
      const text = snapInText(magnets);
      productName = size === 1 ? 'Christmas Snap-In Magnet' : `${size} Christmas Snap-In Magnets`;
      productDesc = 'Your photo on a 58mm magnet in a hanging bauble frame' + (text ? ' — ' + text : '');
    } else if (productType === 'large_magnet') {
      const size = Number(packSizeRaw);
      price = LARGE_MAGNET_PRICES[size] || 0;
      productName = `${size} Large Photo Magnets (65×90mm)`;
      productDesc = "Portrait & landscape mix";
    } else {
      let size = Number(packSizeRaw);

      if (eventTag === 'MOTHERS_DAY') {
        if (productType === 'frames') {
          const style = kvOrder.frameStyle || 'bohemian';
          const fSize = kvOrder.frameSize || size;
          const pData = FRAME_PRICES[style]?.[fSize];
          if (pData) {
            price = kvOrder.includeMagnets ? pData.full : pData.frame;
            const styleName = style.charAt(0).toUpperCase() + style.slice(1);
            productName = `Mother's Day: ${styleName} Frame (${kvOrder.frameColor || 'White'})`;
            productDesc = kvOrder.includeMagnets ? `With ${fSize} personalised magnets` : `Frame only (${fSize} slots)`;
          } else {
            price = 0; productName = "Unknown Frame Configuration";
          }
        } else {
          price = MOTHERS_PACKAGES[kvOrder.mothersPackage] || 0;
          productName = `Mother's Day: ${kvOrder.mothersPackage}`;
          productDesc = `${size} magnets included`;
        }
      } else if (eventTag === 'FRAMES') {
        if (productType === 'flexi') {
          price = FLEXI_PRICE;
          const color = kvOrder.flexiColor || kvOrder.frameColor || 'Standard';
          productName = `Heart Buddy (${color})`;
          productDesc = "1 Custom Photo Face";
        } else {
          const style = kvOrder.frameStyle || 'bohemian';
          const fSize = kvOrder.frameSize || size;
          const withMags = kvOrder.includeMagnets || false;
          const color = kvOrder.frameColor || 'White';
          const pData = FRAME_PRICES[style]?.[fSize];
          if (pData) {
            price = withMags ? pData.full : pData.frame;
            const styleName = style.charAt(0).toUpperCase() + style.slice(1);
            productName = `${styleName} Frame (${color})`;
            productDesc = withMags ? `With ${fSize} personalised magnets` : `Frame only (${fSize} slots)`;
            if (style === 'message' && kvOrder.customText) {
              productName = `Message Frame — “${kvOrder.customText}”`;
              productDesc += ` • Border: ${kvOrder.borderColor || '?'} • Body: ${kvOrder.bodyColor || '?'} • Text: ${kvOrder.textColor || '?'}`;
            }
          } else {
            price = 0; productName = "Unknown Frame Configuration";
          }
        }
      } else if (eventTag === 'VALENTINES') {
        if (productType === 'flexi') {
          price = FLEXI_PRICE;
          const color = kvOrder?.flexiColor || "Standard";
          productName = `Heart Buddy (${color})`;
          productDesc = "1 Custom Photo Face";
        } else {
          price = VALENTINES_PRICES[size] || 0;
          productName = `Valentine's Box (${size} magnets)`;
          productDesc = "Custom Photos + Pre-made Designs";
        }
      } else if (eventTag === 'BINGO') {
        price = BINGO_PRICES[size] || 20.95;
        productName = `Bingo Special (${size} magnets)`;
        productDesc = "Collect at the stall";
      } else {
        if (!STANDARD_PACKS.includes(size)) size = 3;
        price = STANDARD_PRICES[size];
        productName = `${size} Custom Photo Magnets`;
        productDesc = "50×50mm fridge magnets";
        const type = kvOrder?.packType || body?.packType || "standard";
        if (type === 'big_picture') {
          productName = `Jigsaw Picture (${size} magnets)`;
          productDesc = "One large photo split across magnets.";
        }
      }
    }

    if (eventTag === 'BINGO' && kvOrder?.bingoNumber) {
      productName = `Order #${kvOrder.bingoNumber} - ${productName}`;
    }

    const cancelUrl = `${site}/return.html?status=cancel&orderId=${encodeURIComponent(orderId)}`;

    // Delivery: what the saved order says (order.js stores it); the request's country is only
    // a fallback for an order saved without one - a tampered request can't drop the charge.
    const shippingMethod = kvOrder?.shippingMethod
      || (["GB", "GI_DELIVER", "GI_COLLECT"].includes(body?.country) ? body.country : "GI_COLLECT");
    const shipCost = isVoucherPurchase ? 0 : (shippingMethod === "GB" ? 5 : shippingMethod === "GI_DELIVER" ? 3 : 0);

    // --- Voucher discount ---
    let discountAmount = 0;
    let finalPrice = price;
    let voucherData = null;
    let voucherKey = null;

    if (voucherCode && !isVoucherPurchase) {
      const pct = promoPercent(voucherCode);
      if (pct > 0) {
        // Percentage sale code (e.g. SUN20) — reusable, no stored balance
        discountAmount = Math.round(price * pct) / 100;
        finalPrice = Math.max(0, price - discountAmount);
      } else {
        voucherKey = `voucher:${voucherCode}`;
        const vRaw = await env.ORDERS_KV.get(voucherKey);
        if (vRaw) {
          voucherData = JSON.parse(vRaw);
          const currentBalance = voucherBalance(voucherData);
          if (currentBalance > 0) {
            // One checkout at a time per voucher (any other open one is expired)
            const pending = await releaseVoucherHolds(env, voucherCode, voucherData);
            if (pending === null) return jsonResponse({ error: "Checkout failed - please try again." }, 503);
            const available = Math.max(0, Math.round((currentBalance - pending) * 100) / 100);
            discountAmount = Math.min(price, available);
            finalPrice = Math.max(0, price - discountAmount);
          }
        }
      }
    }

    // Fully covered by a GIFT VOUCHER — skip Stripe (percentage codes never hit this).
    // Not when there's delivery to pay: that still goes through Stripe (as in basket checkout).
    if (voucherCode && discountAmount > 0 && finalPrice === 0 && shipCost === 0 && voucherData) {
      const newBalance = Math.round((voucherBalance(voucherData) - discountAmount) * 100) / 100;
      voucherData.balance = newBalance;
      if (newBalance <= 0) { voucherData.redeemed = true; voucherData.balance = 0; }
      voucherData.usedByOrder = orderId;
      voucherData.redemptions = [...(voucherData.redemptions || []),
        { sessionId: null, orderId, amount: discountAmount, at: new Date().toISOString() }];
      await env.ORDERS_KV.put(voucherKey, JSON.stringify(voucherData));

      kvOrder.status = "paid";
      kvOrder.paidAt = new Date().toISOString();
      kvOrder.price = 0;
      kvOrder.usedVoucher = voucherCode;
      await env.ORDERS_KV.put(kvKey, JSON.stringify(kvOrder));

      const notifs = [sendAdminEmail(kvOrder, env), sendPaidTelegram(kvOrder, env)];
      if (eventTag === 'BINGO') notifs.push(sendBingoEmail(kvOrder, env));
      else notifs.push(sendPaidEmail(kvOrder, env));
      await Promise.allSettled(notifs);

      return jsonResponse({ checkoutUrl: successUrl });
    }

    // --- Build Stripe params ---
    const params = new URLSearchParams();
    params.append("mode", "payment");
    params.append("success_url", successUrl);
    params.append("cancel_url", cancelUrl);
    if (kvOrder?.email) params.append("customer_email", kvOrder.email);
    params.append("metadata[orderId]", orderId);
    if (eventTag) params.append("metadata[event]", eventTag);
    if (isVoucherPurchase) {
      params.append("metadata[isVoucher]", "true");
      params.append("metadata[voucherValue]", String(price));
    }
    if (discountAmount > 0) {
      params.append("metadata[usedVoucher]", voucherCode);
      // What the gift voucher took off: the webhook takes exactly this off its balance
      if (voucherData) params.append("metadata[voucherDiscount]", discountAmount.toFixed(2));
    }

    params.append("line_items[0][quantity]", "1");
    params.append("line_items[0][price_data][currency]", "gbp");
    params.append("line_items[0][price_data][product_data][name]", productName);
    let desc = productDesc;
    if (discountAmount > 0) desc += ` (Voucher ${voucherCode}: -£${discountAmount})`;
    params.append("line_items[0][price_data][product_data][description]", desc);
    params.append("line_items[0][price_data][unit_amount]", String(Math.round(finalPrice * 100)));

    if (!isVoucherPurchase) {
      const targetCountry = shippingMethod;
      if (targetCountry === "GB") {
        params.append("shipping_address_collection[allowed_countries][0]", "GB");
        params.append("shipping_options[0][shipping_rate_data][type]", "fixed_amount");
        params.append("shipping_options[0][shipping_rate_data][fixed_amount][amount]", "500");
        params.append("shipping_options[0][shipping_rate_data][fixed_amount][currency]", "gbp");
        params.append("shipping_options[0][shipping_rate_data][display_name]", "UK Postage");
      } else if (targetCountry === "GI_DELIVER") {
        params.append("shipping_address_collection[allowed_countries][0]", "GI");
        params.append("shipping_options[0][shipping_rate_data][type]", "fixed_amount");
        params.append("shipping_options[0][shipping_rate_data][fixed_amount][amount]", "300");
        params.append("shipping_options[0][shipping_rate_data][fixed_amount][currency]", "gbp");
        params.append("shipping_options[0][shipping_rate_data][display_name]", "Local Delivery");
      } else {
        params.append("shipping_address_collection[allowed_countries][0]", "GI");
        params.append("shipping_options[0][shipping_rate_data][type]", "fixed_amount");
        params.append("shipping_options[0][shipping_rate_data][fixed_amount][amount]", "0");
        params.append("shipping_options[0][shipping_rate_data][fixed_amount][currency]", "gbp");
        params.append("shipping_options[0][shipping_rate_data][display_name]", "Collection (Atlantic Suites)");
      }
    }

    const stripeRes = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
    });

    const session = await stripeRes.json();
    if (!stripeRes.ok) {
      console.error("Stripe error:", session);
      return jsonResponse({ error: "Failed to create checkout." }, 500);
    }

    if (voucherData && discountAmount > 0) await holdVoucher(env, voucherCode, session.id, discountAmount, [orderId]);

    kvOrder.stripeSessionId = session.id;
    // Keep the delivery that was charged on the order (only missing on old/hand-made orders)
    if (!isVoucherPurchase && !kvOrder.shippingMethod) kvOrder.shippingMethod = shippingMethod;
    if (voucherCode && discountAmount > 0) kvOrder.usedVoucher = voucherCode;
    await env.ORDERS_KV.put(kvKey, JSON.stringify(kvOrder));

    return jsonResponse({ checkoutUrl: session.url });
  } catch (err) {
    console.error("Checkout Error:", err);
    return jsonResponse({ error: "Checkout failed" }, 500);
  }
}
