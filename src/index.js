
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      if (request.method === "GET" && url.pathname === "/api/health") {
        return json({ ok: true, message: "Recipe Book API is running." });
      }

      if (request.method === "POST" && url.pathname === "/api/create-order") {
        return await createOrder(request, env);
      }

      if (request.method === "POST" && url.pathname === "/api/verify-payment") {
        return await verifyPayment(request, env);
      }

      
if (request.method === "POST" && url.pathname === "/api/recover-download") {
  const clientIP = request.headers.get("CF-Connecting-IP") || "unknown";

  const { success } = await env.RECOVERY_LIMITER.limit({
    key: clientIP
  });

  if (!success) {
    return json({
      error: "Too many recovery attempts. Please wait one minute and try again."
    }, 429);
  }

  return await recoverDownload(request, env);
}


      if (request.method === "POST" && url.pathname === "/api/razorpay-webhook") {
  return await handleRazorpayWebhook(request, env);
}

      if (request.method === "GET" && url.pathname === "/api/download") {
        return await downloadFile(url, env);
      }

      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return json({ error: "Not found." }, 404);
    } catch (error) {
      console.error("Worker error:", error);
      return json({ error: "Something went wrong. Please try again." }, 500);
    }
  }
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function basicAuth(keyId, keySecret) {
  return "Basic " + btoa(`${keyId}:${keySecret}`);
}

async function createOrder(request, env) {
  const body = await readJson(request);
  if (!body) return json({ error: "Invalid request." }, 400);

  const email = String(body.email || "").trim().toLowerCase();
  const phone = String(body.phone || "").trim();
  const addon = body.addon === true || body.addon === 1 || body.addon === "1";
  const amount = addon ? 29800 : 19900;

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return json({ error: "Please enter a valid email address." }, 400);
  }

  if (!/^[0-9+\-\s()]{7,20}$/.test(phone)) {
    return json({ error: "Please enter a valid phone number." }, 400);
  }

  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    return json({ error: "Payment configuration is missing." }, 500);
  }

  if (!env.DB) {
    return json({ error: "Database binding DB is missing." }, 500);
  }

  const receipt = `recipe_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;

  const razorpayResponse = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      "Authorization": basicAuth(env.RAZORPAY_KEY_ID, env.RAZORPAY_KEY_SECRET),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      amount,
      currency: "INR",
      receipt,
      notes: {
        customer_email: email,
        addon: addon ? "1" : "0"
      }
    })
  });

  const razorpayOrder = await razorpayResponse.json();

  if (!razorpayResponse.ok || !razorpayOrder.id) {
    console.error("Razorpay create-order error:", razorpayOrder);
    return json({ error: "Unable to create payment order. Please try again." }, 502);
  }

  await env.DB.prepare(`
    INSERT INTO purchases
      (order_id, customer_email, customer_phone, addon, amount, currency, payment_status)
    VALUES (?, ?, ?, ?, ?, 'INR', 'pending')
  `).bind(
    razorpayOrder.id,
    email,
    phone,
    addon ? 1 : 0,
    amount
  ).run();

  return json({
    order_id: razorpayOrder.id,
    amount,
    currency: "INR",
    key_id: env.RAZORPAY_KEY_ID
  });
}

async function verifyPayment(request, env) {
  const body = await readJson(request);
  if (!body) return json({ error: "Invalid request." }, 400);

  const orderId = String(body.razorpay_order_id || body.order_id || "").trim();
  const paymentId = String(body.razorpay_payment_id || body.payment_id || "").trim();
  const signature = String(body.razorpay_signature || body.signature || "").trim();

  if (!orderId || !paymentId || !signature) {
    return json({ error: "Payment details are incomplete." }, 400);
  }

  if (!env.DB || !env.RAZORPAY_KEY_SECRET || !env.RAZORPAY_KEY_ID) {
    return json({ error: "Payment or database configuration is missing." }, 500);
  }

  const purchase = await env.DB.prepare(
    "SELECT * FROM purchases WHERE order_id = ?"
  ).bind(orderId).first();

  if (!purchase) {
    return json({
      error: "This order was not found. Please contact support."
    }, 404);
  }

  const expectedSignature = await hmacSha256Hex(
    env.RAZORPAY_KEY_SECRET,
    `${orderId}|${paymentId}`
  );

  if (!constantTimeEqual(expectedSignature, signature.toLowerCase())) {
    return json({ error: "Payment signature verification failed." }, 400);
  }

  const auth = basicAuth(env.RAZORPAY_KEY_ID, env.RAZORPAY_KEY_SECRET);

  const orderResponse = await fetch(
    `https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}`,
    { headers: { Authorization: auth } }
  );

  const razorpayOrder = await orderResponse.json();

  if (!orderResponse.ok || !razorpayOrder.id) {
    return json({
      error: "Unable to verify the payment order with Razorpay."
    }, 502);
  }

  const paymentResponse = await fetch(
    `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`,
    { headers: { Authorization: auth } }
  );

  const razorpayPayment = await paymentResponse.json();

  if (!paymentResponse.ok || !razorpayPayment.id) {
    return json({
      error: "Unable to verify the payment with Razorpay."
    }, 502);
  }

  const expectedAmount = Number(purchase.amount);

  const isCaptured = razorpayPayment.status === "captured";
  const matchesOrder = razorpayPayment.order_id === orderId;
  const matchesAmount =
    Number(razorpayPayment.amount) === expectedAmount &&
    Number(razorpayOrder.amount) === expectedAmount;
  const matchesCurrency =
    razorpayPayment.currency === "INR" &&
    razorpayOrder.currency === "INR";

  if (!isCaptured || !matchesOrder || !matchesAmount || !matchesCurrency) {
    return json({
      error: "Payment is not captured or the payment details do not match this order."
    }, 400);
  }

  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  const expiresAt = Math.floor(Date.now() / 1000) + (24 * 60 * 60);

  await env.DB.prepare(`
    UPDATE purchases
    SET payment_id = ?,
        payment_status = 'paid',
        download_token_hash = ?,
        download_expires_at = ?
    WHERE order_id = ?
  `).bind(paymentId, tokenHash, expiresAt, orderId).run();

  const downloads = [
    {
      name: "Download Recipe Book",
      url: `/api/download?token=${token}&file=recipe_book.pdf`
    }
  ];

  if (Number(purchase.addon) === 1) {
    downloads.push({
      name: "Download Home Remedies",
      url: `/api/download?token=${token}&file=home_remedies.pdf`
    });
  }

  return json({
    verified: true,
    message: "Payment verified successfully. Your download links are ready.",
    downloads
  });
}


async function recoverDownload(request, env) {
  const body = await readJson(request);
  if (!body) return json({ error: "Invalid request." }, 400);

  const orderId = String(body.order_id || "").trim();
  const paymentId = String(body.payment_id || "").trim();
  const email = String(body.email || "").trim().toLowerCase();

  if (!orderId || !paymentId || !email) {
    return json({
      error: "Please provide your Order ID, Payment ID and checkout email."
    }, 400);
  }

  if (!env.DB || !env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    return json({ error: "Recovery service is not configured." }, 500);
  }

  // Match the order and checkout email in our own database.
  const purchase = await env.DB.prepare(
    "SELECT * FROM purchases WHERE order_id = ? AND customer_email = ?"
  ).bind(orderId, email).first();

  // Use a generic response so the endpoint does not reveal which detail failed.
  if (!purchase) {
    return json({
      error: "We could not verify these payment details. Please check them and try again."
    }, 400);
  }

  // Independently verify the payment with Razorpay.
  const auth = basicAuth(env.RAZORPAY_KEY_ID, env.RAZORPAY_KEY_SECRET);

  const paymentResponse = await fetch(
    `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`,
    { headers: { Authorization: auth } }
  );

  const payment = await paymentResponse.json();

  if (
    !paymentResponse.ok ||
    payment.id !== paymentId ||
    payment.order_id !== orderId ||
    payment.status !== "captured" ||
    Number(payment.amount) !== Number(purchase.amount) ||
    payment.currency !== "INR"
  ) {
    return json({
      error: "We could not verify these payment details. Please check them and try again."
    }, 400);
  }

  // If the webhook already recorded a payment ID, it must match.
  if (purchase.payment_id && purchase.payment_id !== paymentId) {
    return json({
      error: "We could not verify these payment details. Please check them and try again."
    }, 400);
  }

  // Create a fresh 24-hour download token.
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  const expiresAt = Math.floor(Date.now() / 1000) + (24 * 60 * 60);

  await env.DB.prepare(`
    UPDATE purchases
    SET payment_id = ?,
        payment_status = 'paid',
        download_token_hash = ?,
        download_expires_at = ?
    WHERE order_id = ?
  `).bind(paymentId, tokenHash, expiresAt, orderId).run();

  const origin = new URL(request.url).origin;

  const downloads = [
    {
      name: "Download Recipe Book",
      url: `${origin}/api/download?token=${token}&file=recipe_book.pdf`
    }
  ];

  if (Number(purchase.addon) === 1) {
    downloads.push({
      name: "Download Home Remedies",
      url: `${origin}/api/download?token=${token}&file=home_remedies.pdf`
    });
  }

  return json({
    verified: true,
    message: "Payment verified. Your new download links are ready for 24 hours.",
    downloads
  });
}


async function downloadFile(url, env) {
  const token = String(url.searchParams.get("token") || "");
  const file = String(url.searchParams.get("file") || "");

  if (!/^[a-f0-9]{64}$/i.test(token)) {
    return new Response("Invalid or missing download token.", { status: 400 });
  }

  const allowedFiles = ["recipe_book.pdf", "home_remedies.pdf"];

  if (!allowedFiles.includes(file)) {
    return new Response("File not found.", { status: 404 });
  }

  if (!env.DB) {
    return new Response("Database is not configured.", { status: 500 });
  }

  const tokenHash = await sha256Hex(token);

  const purchase = await env.DB.prepare(`
    SELECT addon, payment_status, download_expires_at
    FROM purchases
    WHERE download_token_hash = ?
  `).bind(tokenHash).first();

  if (!purchase || purchase.payment_status !== "paid") {
    return new Response("This download link is invalid.", { status: 403 });
  }

  if (
    !purchase.download_expires_at ||
    Number(purchase.download_expires_at) < Math.floor(Date.now() / 1000)
  ) {
    return new Response(
      "This download link has expired. Please contact support.",
      { status: 410 }
    );
  }

  if (file === "home_remedies.pdf" && Number(purchase.addon) !== 1) {
    return new Response(
      "This purchase does not include the Home Remedies book.",
      { status: 403 }
    );
  }

  const bucket = env["recipe-book"];

  if (!bucket) {
    return new Response(
      "R2 bucket binding recipe-book is missing.",
      { status: 500 }
    );
  }

  const object = await bucket.get(file);

  if (!object) {
    return new Response(
      "The requested PDF was not found in storage.",
      { status: 404 }
    );
  }

  const headers = new Headers();

  object.writeHttpMetadata(headers);
  headers.set("Content-Type", "application/pdf");
  headers.set("Content-Disposition", `attachment; filename="${file}"`);
  headers.set("Cache-Control", "private, no-store");
  headers.set("X-Content-Type-Options", "nosniff");

  return new Response(object.body, { headers });
}


async function handleRazorpayWebhook(request, env) {
  if (!env.RAZORPAY_WEBHOOK_SECRET || !env.DB) {
    return json({ error: "Webhook configuration is missing." }, 500);
  }

  const rawBody = await request.text();
  const receivedSignature =
    request.headers.get("x-razorpay-signature") || "";

  const expectedSignature = await hmacSha256Hex(
    env.RAZORPAY_WEBHOOK_SECRET,
    rawBody
  );

  if (!constantTimeEqual(
    expectedSignature,
    receivedSignature.toLowerCase()
  )) {
    return json({ error: "Invalid webhook signature." }, 400);
  }

  let eventData;

  try {
    eventData = JSON.parse(rawBody);
  } catch {
    return json({ error: "Invalid JSON payload." }, 400);
  }

  if (eventData.event === "payment.captured") {
    const payment = eventData.payload?.payment?.entity;

    if (payment?.order_id && payment?.id) {
      const purchase = await env.DB.prepare(
        "SELECT amount FROM purchases WHERE order_id = ?"
      ).bind(payment.order_id).first();

      if (purchase &&
          Number(purchase.amount) === Number(payment.amount) &&
          payment.currency === "INR") {
        await env.DB.prepare(`
          UPDATE purchases
          SET payment_id = ?,
              payment_status = 'paid'
          WHERE order_id = ?
        `).bind(payment.id, payment.order_id).run();
      }
    }
  }

  return json({ received: true });
}


async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message)
  );

  return bytesToHex(new Uint8Array(signature));
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );

  return bytesToHex(new Uint8Array(digest));
}

function bytesToHex(bytes) {
  return Array.from(
    bytes,
    byte => byte.toString(16).padStart(2, "0")
  ).join("");
}

function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }

  let difference = 0;

  for (let i = 0; i < a.length; i++) {
    difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return difference === 0;
}

// refresh
