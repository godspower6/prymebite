import "dotenv/config";
import express from "express";
import crypto from "crypto";
import { createClient } from "@supabase/supabase-js";

const app = express();

// Capture raw body for HMAC-SHA512 OPay webhook verification
app.use(express.static("."));

const {
    PORT = 3000,
    APP_BASE_URL = "http://localhost:3000",
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY,
    SUPABASE_ANON_KEY,
    OPAY_MERCHANT_ID,
    OPAY_PUBLIC_KEY,
    OPAY_SECRET_KEY,
    OPAY_BASE_URL = "https://testapi.opaycheckout.com"
} = process.env;

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
const supabaseAuth = createClient(SUPABASE_URL, SUPABASE_ANON_KEY || SUPABASE_SERVICE_ROLE_KEY);

// Single source of truth (matches index.html menu/plans + Supabase products)
const CATALOG = {
    m1: { name: "Smoky Party Jollof + Chicken & Plantain", priceKobo: 280000, category: "meal" },
    m2: { name: "Special Fried Rice + Peppered Turkey", priceKobo: 350000, category: "meal" },
    m3: { name: "Prime Loaded Shawarma", priceKobo: 250000, category: "meal" },
    m4: { name: "Stir-Fry Spaghetti + Suya Beef", priceKobo: 270000, category: "meal" },
    m5: { name: "Grilled Asun & Fried Yam Combo", priceKobo: 320000, category: "meal" },
    m6: { name: "Native Coconut Rice + Grilled Fish", priceKobo: 380000, category: "meal" },
    m7: { name: "Chilled Prime Zobo (500ml)", priceKobo: 80000, category: "meal" },
    m8: { name: "Creamy Tigernut Drink (500ml)", priceKobo: 120000, category: "meal" },
    "p-weekly": { name: "Weekly Hustle (5 Meals / Week)", priceKobo: 1250000, category: "subscription", credits: 5 },
    "p-biweekly": { name: "Bi-Weekly Scholar (10 Meals)", priceKobo: 2400000, category: "subscription", credits: 10 },
    "p-monthly": { name: "Monthly Boss (20 Meals)", priceKobo: 4500000, category: "subscription", credits: 20 }
};

// Matches RSU hostels, nearby hubs, and Port Harcourt business corridors
const DELIVERY_ZONES = {
    "Hostel B (RSU)": 30000,
    "Hostel C (RSU)": 30000,
    "Hostel F (RSU)": 30000,
    "Hostel H (RSU)": 30000,
    "Ndoki Hostel (RSU)": 30000,
    "Medical Hostel (RSU)": 30000,
    "Nkpolu-Oroworukwo": 60000,
    "Mile 3": 60000,
    "Eagle Island": 60000,
    "Agip Estate": 60000,
    "GRA Phase 1–3": 120000,
    "Aba Road Corridor": 120000,
    "Trans-Amadi": 120000
};

const SLOT_DISCOUNTS_KOBO = {
    "1:00 PM Batch (₦100 off)": 10000
};

function signHmacSha512(rawPayload, secret) {
    return crypto.createHmac("sha512", secret).update(rawPayload).digest("hex");
}

function timingSafeEqualHex(a, b) {
    if (!a || !b) return false;
    const bufA = Buffer.from(String(a), "hex");
    const bufB = Buffer.from(String(b), "hex");
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

// Middleware: verify Supabase JWT from Authorization: Bearer <token>
async function requireSupabaseUser(req, res, next) {
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!token) return res.status(401).json({ error: "Missing auth token" });

    const { data, error } = await supabaseAuth.auth.getUser(token);
    if (error || !data?.user) {
        return res.status(401).json({ error: "Invalid or expired session" });
    }
    req.authUser = data.user;
    next();
}

function calculateOrder(items, zone, slot) {
    if (!Array.isArray(items) || !items.length) throw new Error("Cart is empty");
    if (!(zone in DELIVERY_ZONES)) throw new Error("Invalid delivery zone");

    let subtotalKobo = 0;
    const lineItems = items.map(({ id, qty }) => {
        const product = CATALOG[id];
        const quantity = Number(qty);
        if (!product) throw new Error(`Unknown item: ${id}`);
        if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 50) {
            throw new Error(`Invalid quantity for ${id}`);
        }
        subtotalKobo += product.priceKobo * quantity;
        return { product_id: id, quantity, unit_price_kobo: product.priceKobo };
    });

    const deliveryFeeKobo = DELIVERY_ZONES[zone];
    const discountKobo = SLOT_DISCOUNTS_KOBO[slot] || 0;
    const totalKobo = Math.max(0, subtotalKobo + deliveryFeeKobo - discountKobo);

    return { lineItems, subtotalKobo, deliveryFeeKobo, totalKobo };
}

// 1) Initialize OPay Cashier order (requires signed-in user)
app.post("/api/orders/init", requireSupabaseUser, async (req, res) => {
    try {
        const { customerName, customerPhone, address, zone, slot, items } = req.body;
        const pricing = calculateOrder(items, zone, slot);
        const reference = `PB-OPAY-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;

        // Upsert customer linked to auth.uid
        const { data: customer, error: custErr } = await supabaseAdmin
            .from("customers")
            .upsert(
                {
                    auth_user_id: req.authUser.id,
                    full_name: customerName || req.authUser.user_metadata?.full_name || "Prime Bites User",
                    phone: customerPhone || req.authUser.user_metadata?.phone || `uid-${req.authUser.id.slice(0, 8)}`,
                    email: req.authUser.email,
                    default_zone: zone
                },
                { onConflict: "auth_user_id" }
            )
            .select("id")
            .single();
        if (custErr) throw custErr;

        const { data: order, error: orderErr } = await supabaseAdmin
            .from("orders")
            .insert({
                customer_id: customer.id,
                zone_name: zone,
                delivery_slot: slot || "Express (35–45 mins)",
                subtotal_kobo: pricing.subtotalKobo,
                delivery_fee_kobo: pricing.deliveryFeeKobo,
                total_kobo: pricing.totalKobo,
                status: "pending_payment",
                payment_method: "opay",
                paystack_reference: reference
            })
            .select("id")
            .single();
        if (orderErr) throw orderErr;

        const { error: itemsErr } = await supabaseAdmin
            .from("order_items")
            .insert(pricing.lineItems.map(li => ({ ...li, order_id: order.id })));
        if (itemsErr) throw itemsErr;

        const opayPayload = {
            reference,
            amount: { total: pricing.totalKobo, currency: "NGN" },
            returnUrl: `${APP_BASE_URL}/?reference=${encodeURIComponent(reference)}`,
            callbackUrl: `${APP_BASE_URL}/api/webhooks/opay`,
            expireAt: 30,
            userInfo: {
                userName: customerName || "Prime Bites Customer",
                userMobile: customerPhone || "",
                userEmail: req.authUser.email || "orders@primebites.ng"
            },
            product: {
                name: "Prime Bites Order",
                description: `${zone} — ${address || slot || "Batch Delivery"}`
            }
        };

        const rawBody = JSON.stringify(opayPayload);
        const signature = signHmacSha512(rawBody, OPAY_SECRET_KEY);

        const opayRes = await fetch(`${OPAY_BASE_URL}/api/v1/international/cashier/create`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${OPAY_PUBLIC_KEY}`,
                MerchantId: OPAY_MERCHANT_ID,
                Signature: signature
            },
            body: rawBody
        });

        const data = await opayRes.json();
        const checkoutUrl = data?.data?.cashierUrl || data?.data?.url;
        if (!opayRes.ok || !checkoutUrl) {
            return res.status(400).json({ error: data?.message || "OPay checkout init failed" });
        }

        res.json({ reference, checkout_url: checkoutUrl });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// 2) OPay Webhook (HMAC-SHA512 verified + idempotent Supabase fulfillment)
app.post("/api/webhooks/opay", async (req, res) => {
    const rawWebhookBody = req.rawBody || JSON.stringify(req.body || {});
    const expected = signHmacSha512(rawWebhookBody, OPAY_SECRET_KEY);
    const sigHeader = req.headers["signature"] || req.headers["x-opay-signature"] || "";

    if (!timingSafeEqualHex(expected, String(sigHeader))) {
        return res.sendStatus(401);
    }

    const payload = req.body?.payload || req.body;
    const reference = payload?.reference;
    const status = payload?.status;
    const amountKobo = Number(payload?.amount?.total ?? payload?.amount ?? 0);

    if (reference && status === "SUCCESS") {
        const { data, error } = await supabaseAdmin.rpc("fulfill_paystack_order", {
            p_reference: reference,
            p_amount_kobo: amountKobo,
            p_raw_payload: req.body
        });

        if (error) {
            console.error("Webhook fulfillment error:", error);
            return res.sendStatus(500);
        }
        if (!data?.ok) {
            console.warn("Webhook rejected:", data);
            return res.sendStatus(409);
        }
    }

    res.status(200).json({ message: "OK" });
});

// 3) Redeem 1 meal credit from a logged-in student's active subscription
app.post("/api/subscriptions/redeem", requireSupabaseUser, async (req, res) => {
    try {
        const { subscriptionId, mealId = "m1", slot = "1:00 PM Batch (₦100 off)", zone } = req.body;
        const meal = CATALOG[mealId];
        if (!meal || meal.category !== "meal") {
            return res.status(400).json({ error: "Invalid meal selection" });
        }

        const { data: customer } = await supabaseAdmin
            .from("customers")
            .select("id, default_zone")
            .eq("auth_user_id", req.authUser.id)
            .single();
        if (!customer) return res.status(404).json({ error: "Customer profile not found" });

        const targetZone = zone || customer.default_zone || "Hostel B (RSU)";
        if (!(targetZone in DELIVERY_ZONES)) {
            return res.status(400).json({ error: "Invalid delivery zone" });
        }

        // Verify subscription belongs to this customer
        const { data: sub } = await supabaseAdmin
            .from("meal_subscriptions")
            .select("id, customer_id")
            .eq("id", subscriptionId)
            .single();
        if (!sub || sub.customer_id !== customer.id) {
            return res.status(403).json({ error: "Subscription does not belong to user" });
        }

        // Create pending meal_credit order
        const { data: order, error: orderErr } = await supabaseAdmin
            .from("orders")
            .insert({
                customer_id: customer.id,
                zone_name: targetZone,
                delivery_slot: slot,
                subtotal_kobo: 0,
                delivery_fee_kobo: 0,
                total_kobo: 0,
                status: "pending_payment",
                payment_method: "meal_credit",
                paystack_reference: `CRED-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`
            })
            .select("id")
            .single();
        if (orderErr) throw orderErr;

        await supabaseAdmin.from("order_items").insert({
            order_id: order.id,
            product_id: mealId,
            quantity: 1,
            unit_price_kobo: 0
        });

        // Atomically lock and decrement credit via Postgres RPC
        const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc("redeem_meal_credit", {
            p_subscription_id: subscriptionId,
            p_order_id: order.id
        });
        if (rpcErr) throw rpcErr;
        if (!rpcRes?.ok) {
            return res.status(409).json({ error: rpcRes?.reason || "Could not redeem credit" });
        }

        res.json({
            redeemed: true,
            orderId: order.id,
            remainingCredits: rpcRes.remaining_credits
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// 4) Optional kitchen queue poll endpoint (protect with a simple worker secret in prod)

app.get("/api/kitchen/queue", async (req, res) => {
    const kitchenKey = process.env.KITCHEN_QUEUE_KEY;
    if (kitchenKey && req.headers["x-kitchen-key"] !== kitchenKey) {
        return res.status(401).json({ error: "Unauthorized" });
    }
    const { data, error } = await supabaseAdmin
        .from("orders")
        .select("id, zone_name, delivery_slot, payment_method, total_kobo, created_at, customers(full_name, phone)")
        .eq("status", "paid")
        .eq("kitchen_notified", false)
        .order("created_at", { ascending: true });

    if (error) return res.status(500).json({ error: error.message });
    res.json({ orders: data || [] });
});

app.listen(PORT, () => console.log(`Prime Bites server listening on :${PORT}`));