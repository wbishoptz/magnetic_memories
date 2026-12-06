import {
  STANDARD_PACKS, STANDARD_PRICES,
  BINGO_PACKS, BINGO_PRICES,
  VALENTINES_PACKS, VALENTINES_PRICES,
  FLEXI_PRICE, MOTHERS_PACKAGES, FRAME_PRICES,
  keyringPrice, BUNDLE_PRICE,
  LARGE_MAGNET_PACKS, LARGE_MAGNET_PRICES,
  ORNAMENT_DESIGNS, ORNAMENT_PACKS, ORNAMENT_PRICES,
  santaLetterItems, santaLetterTotal,
  BAUBLE_CARD_PACKS, BAUBLE_CARD_PRICES, baubleCardItems,
  MAGNET_CARD_PACKS, magnetCardItems, magnetCardTotal,
  colourWipeItems, colourWipeTotal,
  snapInItems, snapInTotal,
  isStaffRequest, expireCheckoutSession,
  plainField, plainList, isEmail, isSafeEmail, isOrderId,
  jsonResponse
} from './_shared.js';
import { hasDb, ensureReady, claimNumber, releaseNumber, isConstraintError } from './_tickets.js';

// Extra attempts at the D1 ticket claim after a (non-constraint) failure.
const CLAIM_RETRY_DELAYS_MS = [150, 300];
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export async function onRequestPost({ request, env }) {
  try {
    const body = await request.json().catch(() => null);

    const email = String(body?.email || "").trim();
    const phone = plainField(String(body?.phone || "").trim(), 60);
    const packSizeRaw = plainField(body?.packSize);
    const packType = plainField(body?.packType) || 'standard';
    const eventTag = plainField(body?.event) || null;

    const productType = plainField(body?.productType) || 'standard';
    const flexiColor = plainField(body?.flexiColor) || null;
    const premadeSelections = plainList(body?.premadeSelections) || [];

    const raffleNumber = plainField(body?.raffleNumber) || null;
    const eventId = plainField(body?.eventId) || null;
    const manualStatus = body?.status || "draft";

    // MANUAL tickets come from the staff event page (event.html): paid in person, so they're
    // £0 here and saved as already paid. Only staff (admin key / STAFF_KEY) may create them.
    if (eventTag === 'MANUAL' && !isStaffRequest(request, env)) {
      return jsonResponse({ error: "Staff key required." }, 401);
    }

    // Event ticket: block duplicate raffle numbers within the same event
    const isNewEventTicket = eventTag === 'MANUAL' && eventId && raffleNumber != null && !body?.orderId;
    const useTicketDb = !!isNewEventTicket && hasDb(env);
    if (isNewEventTicket) {
      const ticketKey = `event:ticket:${eventId}:${raffleNumber}`;
      let taken;
      if (useTicketDb) {
        // Extra safety net only - the D1 claim below is what guarantees uniqueness.
        taken = await env.ORDERS_KV.get(ticketKey).catch(err => {
          console.error("Ticket key check failed (D1 claim still applies):", err);
          return null;
        });
      } else {
        taken = await env.ORDERS_KV.get(ticketKey);
      }
      if (taken) {
        return jsonResponse({ error: `Ticket #${raffleNumber} is already used for this event.` }, 409);
      }
      // The event's current number range (the admin can change it mid-event): a phone
      // that hasn't refreshed yet can't hand out a number the admin has just cut.
      // (If the event record can't be read, the old behaviour - no range check - applies.)
      let evMeta = null;
      try { evMeta = JSON.parse((await env.ORDERS_KV.get(`event:meta:${eventId}`)) || 'null'); } catch { evMeta = null; }
      const n = Number(String(raffleNumber).trim());
      if (evMeta && Number.isInteger(Number(evMeta.rangeStart)) && Number.isInteger(Number(evMeta.rangeEnd))
          && Number.isFinite(n) && (n < Number(evMeta.rangeStart) || n > Number(evMeta.rangeEnd))) {
        return jsonResponse({ error: `#${raffleNumber} is not in this event's numbers (${evMeta.rangeStart}–${evMeta.rangeEnd}) - pick another.` }, 409);
      }
    }

    // With the events database, the number is reserved atomically (shared with
    // guest self-uploads) just before the order is saved - see below.
    let ticketNumber = null;
    if (useTicketDb) {
      ticketNumber = Number(String(raffleNumber).trim());
      if (!Number.isSafeInteger(ticketNumber) || ticketNumber < 0) {
        return jsonResponse({ error: "Invalid ticket number." }, 400);
      }
    }

    const frameStyle = plainField(body?.frameStyle);
    const frameSize = plainField(body?.frameSize);
    const frameColor = plainField(body?.frameColor);
    const includeMagnets = plainField(body?.includeMagnets);
    const bandColor = plainField(body?.bandColor);

    // Message Frame personalisation (text hard-capped at 20 chars server-side)
    const customText = body?.customText != null ? String(body.customText).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 20) : undefined;
    const borderColor = plainField(body?.borderColor);
    const bodyColor = plainField(body?.bodyColor);
    const textColor = plainField(body?.textColor);

    const mothersPackage = plainField(body?.mothersPackage);

    const isBasketDraft = body?.basketDraft === true;
    // Basket drafts skip email validation — real email is added at basket checkout time
    if (isBasketDraft ? !isSafeEmail(email) : !isEmail(email)) {
      return jsonResponse({ error: "Invalid email." }, 400);
    }
    if (body?.orderId && !isOrderId(body.orderId)) return jsonResponse({ error: "Invalid order." }, 400);

    // Voucher orders: keep packSizeRaw as a string, don't convert to Number
    const isVoucher = typeof packSizeRaw === 'string' && packSizeRaw.startsWith("voucher_");
    // Ornaments are only ever a plain shop order: an event tag or voucher pack would skip
    // their price check below (those branches come first)
    if (productType === 'ornament' && (eventTag || isVoucher)) return jsonResponse({ error: "Invalid pack." }, 400);
    // ... and so are Santa letters (same reason)
    if (productType === 'santa_letter' && (eventTag || isVoucher)) return jsonResponse({ error: "Invalid pack." }, 400);
    // ... and photo bauble cards (same reason)
    if (productType === 'bauble_card' && (eventTag || isVoucher)) return jsonResponse({ error: "Invalid pack." }, 400);
    // ... and Christmas magnet cards (same reason)
    if (productType === 'magnet_card' && (eventTag || isVoucher)) return jsonResponse({ error: "Invalid pack." }, 400);
    // ... and Christmas colour & wipe sets (same reason)
    if (productType === 'colour_wipe' && (eventTag || isVoucher)) return jsonResponse({ error: "Invalid pack." }, 400);
    // ... and Christmas snap-in magnets (same reason)
    if (productType === 'snap_in' && (eventTag || isVoucher || eventId || raffleNumber != null)) return jsonResponse({ error: "Invalid pack." }, 400);
    const packSize = isVoucher ? packSizeRaw : Number(packSizeRaw);

    let price = 0;
    let ornamentDesigns = null; // validated copy, ornament orders only
    let santaLetters = null; // validated copy, Santa letter orders only
    let baubleCards = null; // validated copy, bauble card orders only
    let magnetCards = null; // validated copy, magnet card orders only
    let colourWipeDesigns = null; // validated copy, colour & wipe orders only
    let snapIns = null; // validated copy, snap-in magnet orders only

    if (eventTag === 'MANUAL') {
      price = 0;
    } else if (isVoucher) {
      price = 0;
    } else if (eventTag === 'MOTHERS_DAY') {
      if (productType === 'frames') {
        const styleData = FRAME_PRICES[frameStyle];
        const sizeData = styleData ? styleData[frameSize] : null;
        if (!sizeData) return jsonResponse({ error: "Invalid frame configuration." }, 400);
        price = includeMagnets ? sizeData.full : sizeData.frame;
      } else {
        price = MOTHERS_PACKAGES[mothersPackage] || 0;
      }
    } else if (eventTag === 'FRAMES') {
      if (productType === 'flexi') {
        price = FLEXI_PRICE;
      } else {
        const styleData = FRAME_PRICES[frameStyle];
        const sizeData = styleData ? styleData[frameSize] : null;
        if (!sizeData) return jsonResponse({ error: "Invalid frame configuration." }, 400);
        price = includeMagnets ? sizeData.full : sizeData.frame;
      }
    } else if (eventTag === 'VALENTINES') {
      if (productType === 'flexi') {
        price = FLEXI_PRICE;
      } else {
        if (!VALENTINES_PACKS.includes(packSize)) return jsonResponse({ error: "Invalid pack." }, 400);
        price = VALENTINES_PRICES[packSize];
      }
    } else if (eventTag === 'BINGO') {
      if (!BINGO_PACKS.includes(packSize)) return jsonResponse({ error: "Invalid Bingo pack." }, 400);
      price = BINGO_PRICES[packSize];
    } else if (productType === 'keyring') {
      price = keyringPrice(packSize);
    } else if (productType === 'bundle') {
      price = BUNDLE_PRICE;
    } else if (productType === 'large_magnet') {
      if (!LARGE_MAGNET_PACKS.includes(packSize)) return jsonResponse({ error: "Invalid pack." }, 400);
      price = LARGE_MAGNET_PRICES[packSize];
    } else if (productType === 'ornament') {
      if (!ORNAMENT_PACKS.includes(packSize)) return jsonResponse({ error: "Invalid pack." }, 400);
      // One design per ornament (repeats allowed), whitelisted keys only
      const designs = body?.ornamentDesigns;
      if (!Array.isArray(designs) || designs.length !== packSize
          || !designs.every(d => typeof d === 'string' && Object.hasOwn(ORNAMENT_DESIGNS, d))) {
        return jsonResponse({ error: "Invalid ornament designs." }, 400);
      }
      ornamentDesigns = [...designs];
      price = ORNAMENT_PRICES[packSize];
    } else if (productType === 'santa_letter') {
      // One { design, bauble } per letter (repeats allowed), whitelisted keys only;
      // priced per letter: Santa Cam magnet or bauble
      santaLetters = santaLetterItems(body?.santaLetters, packSize);
      if (!santaLetters) return jsonResponse({ error: "Invalid letters." }, 400);
      price = santaLetterTotal(santaLetters);
    } else if (productType === 'bauble_card') {
      if (!BAUBLE_CARD_PACKS.includes(packSize)) return jsonResponse({ error: "Invalid pack." }, 400);
      // One { colour, card } per bauble (repeats allowed), whitelisted keys only, nothing else
      // in an item; priced for the whole pack
      baubleCards = baubleCardItems(body?.baubleCards, packSize);
      if (!baubleCards) return jsonResponse({ error: "Invalid bauble cards." }, 400);
      price = BAUBLE_CARD_PRICES[packSize];
    } else if (productType === 'magnet_card') {
      if (!MAGNET_CARD_PACKS.includes(packSize)) return jsonResponse({ error: "Invalid pack." }, 400);
      // One { card, orientation, frame } per card (repeats allowed), whitelisted keys only,
      // nothing else in an item; priced for the whole pack plus any frames
      magnetCards = magnetCardItems(body?.magnetCards, packSize);
      if (!magnetCards) return jsonResponse({ error: "Invalid magnet cards." }, 400);
      price = magnetCardTotal(magnetCards);
    } else if (productType === 'colour_wipe') {
      // One design per set (repeats allowed), whitelisted keys only; £10.00 a set
      colourWipeDesigns = colourWipeItems(body?.colourWipeDesigns, packSize);
      if (!colourWipeDesigns) return jsonResponse({ error: "Invalid colour & wipe designs." }, 400);
      price = colourWipeTotal(colourWipeDesigns);
    } else if (productType === 'snap_in') {
      // One { colour, card } per magnet (repeats allowed, card null = no card), whitelisted keys
      // only, nothing else in an item; priced from the magnets
      snapIns = snapInItems(body?.snapIns, packSize);
      if (!snapIns) return jsonResponse({ error: "Invalid snap-in magnets." }, 400);
      price = snapInTotal(snapIns);
    } else {
      if (!STANDARD_PACKS.includes(packSize)) return jsonResponse({ error: "Invalid standard pack." }, 400);
      price = STANDARD_PRICES[packSize];
    }

    let orderId = body?.orderId || crypto.randomUUID();

    let existingOrder = {};
    if (body?.orderId) {
      const rawKv = await env.ORDERS_KV.get(`order:${orderId}`);
      if (rawKv) existingOrder = JSON.parse(rawKv) || {};
      // Event orders can't be created with a client-chosen id (a new ticket
      // always gets a fresh id and its number claim below) ...
      else if (eventTag === 'MANUAL') return jsonResponse({ error: "Order not found." }, 404);
      // ... and guest self-uploads are only ever changed by upload/finalize/admin.
      if (existingOrder.source === 'guest') return jsonResponse({ error: "Not allowed." }, 403);
      // ... and ornament orders are never edited after creation (the page never resends an
      // id) - otherwise a checked-out or paid order could be resized under its Stripe session.
      if (productType === 'ornament' || existingOrder.productType === 'ornament') return jsonResponse({ error: "Not allowed." }, 403);
      // ... and the same goes for Santa letter orders
      if (productType === 'santa_letter' || existingOrder.productType === 'santa_letter') return jsonResponse({ error: "Not allowed." }, 403);
      // ... and photo bauble card orders
      if (productType === 'bauble_card' || existingOrder.productType === 'bauble_card') return jsonResponse({ error: "Not allowed." }, 403);
      // ... and Christmas magnet card orders
      if (productType === 'magnet_card' || existingOrder.productType === 'magnet_card') return jsonResponse({ error: "Not allowed." }, 403);
      // ... and Christmas colour & wipe orders
      if (productType === 'colour_wipe' || existingOrder.productType === 'colour_wipe') return jsonResponse({ error: "Not allowed." }, 403);
      // ... and Christmas snap-in magnet orders
      if (productType === 'snap_in' || existingOrder.productType === 'snap_in') return jsonResponse({ error: "Not allowed." }, 403);
      // ... and a paid order is never changed here (only drafts / unpaid checkouts are).
      if (['paid', 'printing', 'shipped', 'completed', 'complete'].includes(existingOrder.status)) {
        return jsonResponse({ error: "This order has already been paid." }, 409);
      }
    }
    // Updating an existing event order: its ticket (event + number) is fixed -
    // body.raffleNumber / body.eventId are ignored and the ticket key isn't rewritten.
    const keepTicket = !!body?.orderId && (eventTag === 'MANUAL' || existingOrder.event === 'MANUAL');

    const now = new Date().toISOString();

    let socialPerm = existingOrder.socialPermission;
    if (body.socialPermission !== undefined) {
      socialPerm = plainField(body.socialPermission);
    }

    let finalStatus = existingOrder.status || "checkout_created";
    // status:'paid' only counts for staff MANUAL tickets (checked above); everything else is
    // only ever marked paid by Stripe (webhook) or a gift voucher at checkout.
    if (manualStatus === 'paid' && eventTag === 'MANUAL') {
      finalStatus = 'paid';
    } else if (finalStatus === 'draft' || finalStatus === 'abandoned') {
      finalStatus = 'checkout_created';
    }

    const shippingMethod = plainField(body?.shippingMethod) || existingOrder.shippingMethod || (eventTag === 'MANUAL' ? 'COLLECT' : null);
    const finalPackSize = packSize || existingOrder.packSize;

    // Already sent to Stripe (single checkout or basket): that session charges the old price
    // and delivery, so if what's being bought or the delivery changes it must never be paid
    // again - expire it first (checkout then opens a new one). An unchanged resend (e.g. the
    // magnets page paying again for the same order) keeps the session as it is.
    let stripeSessionId = existingOrder.stripeSessionId || null;
    if (stripeSessionId && (Number(existingOrder.price) !== price
        || String(existingOrder.packSize) !== String(finalPackSize)
        || (existingOrder.productType || 'standard') !== productType
        || (existingOrder.shippingMethod || null) !== shippingMethod)) {
      const expired = await expireCheckoutSession(env, stripeSessionId);
      if (expired === 'complete') return jsonResponse({ error: "This order has already been paid." }, 409);
      if (!expired) return jsonResponse({ error: "Couldn't update the order just now - please try again." }, 503);
      stripeSessionId = null;
    }

    const order = {
      orderId,
      email: email || existingOrder.email,
      phone: phone || existingOrder.phone,
      packSize: finalPackSize,
      packType: packType || existingOrder.packType,
      price,
      event: eventTag || existingOrder.event,
      raffleNumber: keepTicket ? existingOrder.raffleNumber : (raffleNumber || existingOrder.raffleNumber),
      eventId: keepTicket ? (existingOrder.eventId || null) : (eventId || existingOrder.eventId || null),

      productType: productType || existingOrder.productType,
      flexiColor: flexiColor || existingOrder.flexiColor,
      premadeSelections: premadeSelections.length ? premadeSelections : existingOrder.premadeSelections,
      mothersPackage: mothersPackage || existingOrder.mothersPackage,

      frameStyle: frameStyle || existingOrder.frameStyle,
      frameSize: frameSize || existingOrder.frameSize,
      frameColor: frameColor || existingOrder.frameColor,
      includeMagnets: includeMagnets !== undefined ? includeMagnets : existingOrder.includeMagnets,
      customText: customText !== undefined ? customText : (existingOrder.customText || null),
      borderColor: borderColor || existingOrder.borderColor || null,
      bodyColor: bodyColor || existingOrder.bodyColor || null,
      textColor: textColor || existingOrder.textColor || null,
      bandColor: bandColor || existingOrder.bandColor || null,
      bandColors: plainList(body?.bandColors) || existingOrder.bandColors || null,
      bundleItems: plainList(body?.bundleItems) || existingOrder.bundleItems || null,
      ornamentDesigns: ornamentDesigns || existingOrder.ornamentDesigns || null,
      santaLetters: santaLetters || existingOrder.santaLetters || null,
      baubleCards: baubleCards || existingOrder.baubleCards || null,
      magnetCards: magnetCards || existingOrder.magnetCards || null,
      colourWipeDesigns: colourWipeDesigns || existingOrder.colourWipeDesigns || null,
      snapIns: snapIns || existingOrder.snapIns || null,
      magnetOrientations: plainList(body?.magnetOrientations) || existingOrder.magnetOrientations || null,

      status: finalStatus,

      createdAt: existingOrder.createdAt || now,
      updatedAt: now,
      images: existingOrder.images || [],
      stripeSessionId,
      recoverySent: existingOrder.recoverySent || false,

      shippingMethod,
      socialPermission: socialPerm,
      bingoNumber: existingOrder.bingoNumber,
      basketDraft: isBasketDraft || existingOrder.basketDraft || false,

      // Event orders: who created it ("staff" manual page / "guest" self-upload)
      source: existingOrder.source || (eventTag === 'MANUAL' && !body?.orderId ? 'staff' : undefined),
      completedAt: existingOrder.completedAt
    };

    // Ornaments, Santa letters, bauble cards, magnet cards, colour & wipe sets and snap-in magnets are fixed products:
    // keep only their own fields, so stray frame / bundle / jigsaw fields in a hand-made request can't
    // relabel the order (e.g. a £4.99 letter showing up as a frame in Telegram or the admin).
    if (productType === 'ornament' || productType === 'santa_letter' || productType === 'bauble_card'
        || productType === 'magnet_card' || productType === 'colour_wipe' || productType === 'snap_in') {
      // (the same values a normal request stores: undefined ones are simply left out)
      Object.assign(order, {
        packType: 'standard', flexiColor: undefined, premadeSelections: undefined, mothersPackage: undefined,
        frameStyle: undefined, frameSize: undefined, frameColor: undefined, includeMagnets: undefined, customText: null,
        borderColor: null, bodyColor: null, textColor: null, bandColor: null, bandColors: null,
        bundleItems: null, magnetOrientations: null,
        ornamentDesigns: productType === 'ornament' ? ornamentDesigns : null,
        santaLetters: productType === 'santa_letter' ? santaLetters : null,
        baubleCards: productType === 'bauble_card' ? baubleCards : null,
        magnetCards: productType === 'magnet_card' ? magnetCards : null,
        colourWipeDesigns: productType === 'colour_wipe' ? colourWipeDesigns : null,
        snapIns: productType === 'snap_in' ? snapIns : null,
      });
    }

    if (eventTag === 'BINGO' && !order.bingoNumber) {
      try {
        const currentSeq = await env.ORDERS_KV.get('config:bingo_seq');
        let nextSeq = 1;
        if (currentSeq) nextSeq = parseInt(currentSeq, 10) + 1;
        await env.ORDERS_KV.put('config:bingo_seq', String(nextSeq));
        order.bingoNumber = nextSeq;
      } catch (e) {}
    }

    // Atomically reserve the ticket number (events database) BEFORE saving the order.
    // With the database bound there is NO KV-only fallback: if the claim can't be
    // made, the order is not saved and the page is asked to try again.
    let claimedTicket = false;
    if (ticketNumber != null) {
      const takenMsg = `Ticket #${raffleNumber} is already used for this event.`;
      for (let attempt = 0; !claimedTicket; attempt++) {
        try {
          await ensureReady(env, eventId);
          const ok = await claimNumber(env, eventId, ticketNumber, orderId, 'staff');
          if (!ok) return jsonResponse({ error: takenMsg }, 409);
          claimedTicket = true;
        } catch (err) {
          if (isConstraintError(err)) return jsonResponse({ error: takenMsg }, 409);
          if (attempt >= CLAIM_RETRY_DELAYS_MS.length) {
            console.error("Ticket claim failed, order not saved:", err);
            return jsonResponse({ error: "Could not reserve the number - please try again." }, 503);
          }
          console.warn(`Ticket claim failed (attempt ${attempt + 1}), retrying:`, err);
          await sleep(CLAIM_RETRY_DELAYS_MS[attempt]);
        }
      }
    }

    try {
      await env.ORDERS_KV.put(`order:${orderId}`, JSON.stringify(order));
    } catch (err) {
      if (claimedTicket) {
        await releaseNumber(env, eventId, ticketNumber, orderId)
          .catch(e => console.error("Ticket release failed:", e));
      }
      throw err;
    }

    // Reserve the event ticket number so it can't be reused (new tickets only -
    // an existing order's ticket key is never rewritten)
    if (isNewEventTicket) {
      const ticketKey = `event:ticket:${order.eventId}:${order.raffleNumber}`;
      if (claimedTicket) {
        // The database already holds the reservation; this key is history/back-compat.
        await env.ORDERS_KV.put(ticketKey, orderId).catch(e => console.error("Ticket key write failed:", e));
      } else {
        // No events database: this key IS the reservation (legacy behaviour).
        await env.ORDERS_KV.put(ticketKey, orderId);
      }
    }

    return jsonResponse({ orderId });
  } catch (err) {
    console.error("Order Create Error:", err);
    return jsonResponse({ error: "Failed to create order." }, 500);
  }
}

export async function onRequestGet({ request, env }) {
  try {
    const url = new URL(request.url);
    const orderId = url.searchParams.get("orderId");
    if (!orderId) return jsonResponse({ error: "Missing orderId." }, 400);
    const raw = await env.ORDERS_KV.get(`order:${orderId}`);
    if (!raw) return jsonResponse({ error: "Order not found." }, 404);
    // Only return fields needed by the public tracking page
    const o = JSON.parse(raw);
    return jsonResponse({
      orderId: o.orderId,
      status: o.status,
      productType: o.productType,
      packSize: o.packSize,
      packType: o.packType,
      frameStyle: o.frameStyle,
      frameSize: o.frameSize,
      ornamentDesigns: o.ornamentDesigns || undefined,
      santaLetters: o.santaLetters || undefined,
      baubleCards: o.baubleCards || undefined,
      magnetCards: o.magnetCards || undefined,
      colourWipeDesigns: o.colourWipeDesigns || undefined,
      snapIns: o.snapIns || undefined,
      event: o.event,
      bingoNumber: o.bingoNumber,
      createdAt: o.createdAt,
      email: o.email,
      phone: o.phone,
      shippingMethod: o.shippingMethod,
      socialPermission: o.socialPermission,
    });
  } catch (err) {
    return jsonResponse({ error: "Failed to load order." }, 500);
  }
}
