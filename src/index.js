
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Check backend health
    if (url.pathname === "/api/health") {
      return Response.json({
        status: "success",
        message: "RECIPE-BOOK backend is running"
      });
    }

    // Allow only POST requests for payment routes
    if (
      url.pathname === "/api/create-order" ||
      url.pathname === "/api/verify-payment"
    ) {
      if (request.method !== "POST") {
        return Response.json(
          { error: "Method not allowed" },
          { status: 405 }
        );
      }
    }

    // Check Razorpay credentials
    if (
      url.pathname === "/api/create-order" ||
      url.pathname === "/api/verify-payment"
    ) {
      if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
        return Response.json(
          { error: "Razorpay credentials are not configured." },
          { status: 500 }
        );
      }
    }

    // CREATE RAZORPAY ORDER
    if (url.pathname === "/api/create-order") {
      try {
        const body = await request.json();

        const email = String(body.email || "").trim();
        const phone = String(body.phone || "").trim();
        const addon = body.addon === true;

        if (
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
          !/^[0-9+\-\s()]{7,20}$/.test(phone)
        ) {
          return Response.json(
            { error: "Please provide a valid email and phone number." },
            { status: 400 }
          );
        }

        // Prices are calculated on the server.aaa
        // Never trust prices sent by the browser.
        const amount = addon ? 29800 : 19900;

        const credentials = btoa(
          `${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`
        );

        const razorpayResponse = await fetch(
          "https://api.razorpay.com/v1/orders",
          {
            method: "POST",
            headers: {
              "Authorization": `Basic ${credentials}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              amount: amount,
              currency: "INR",
              receipt: `recipe-${crypto.randomUUID()}`,
              notes: {
                customer_email: email,
                customer_phone: phone,
                addon: addon ? "yes" : "no",
                product: "Recipe Book"
              }
            })
          }
        );

        const order = await razorpayResponse.json();

        if (!razorpayResponse.ok) {
          return Response.json(
            {
              error:
                order.error?.description ||
                "Unable to create Razorpay order."
            },
            { status: 502 }
          );
        }

        return Response.json({
          order_id: order.id,
          amount: order.amount,
          currency: order.currency,
          key_id: env.RAZORPAY_KEY_ID
        });

      } catch (error) {
        return Response.json(
          { error: "Order creation failed. Please try again." },
          { status: 500 }
        );
      }
    }

    // VERIFY RAZORPAY PAYMENT
    if (url.pathname === "/api/verify-payment") {
      try {
        const body = await request.json();

        const orderId = String(body.razorpay_order_id || "");
        const paymentId = String(body.razorpay_payment_id || "");
        const signature = String(body.razorpay_signature || "");

        if (
          !/^order_[A-Za-z0-9]+$/.test(orderId) ||
          !/^pay_[A-Za-z0-9]+$/.test(paymentId) ||
          !/^[a-fA-F0-9]{64}$/.test(signature)
        ) {
          return Response.json(
            { error: "Invalid payment details." },
            { status: 400 }
          );
        }

        const credentials = btoa(
          `${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`
        );

        // Fetch the order directly from Razorpay.
        const orderResponse = await fetch(
          `https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}`,
          {
            headers: {
              "Authorization": `Basic ${credentials}`
            }
          }
        );

        const order = await orderResponse.json();

        if (!orderResponse.ok || order.id !== orderId) {
          return Response.json(
            { error: "Razorpay order could not be verified." },
            { status: 400 }
          );
        }

        // Confirm the expected amount and currency.
        const expectedAmount =
          order.notes?.addon === "yes" ? 29800 : 19900;

        if (
          order.amount !== expectedAmount ||
          order.currency !== "INR"
        ) {
          return Response.json(
            { error: "Order amount or currency does not match." },
            { status: 400 }
          );
        }

        // Generate HMAC SHA256 signature on the server.
        const encoder = new TextEncoder();

        const key = await crypto.subtle.importKey(
          "raw",
          encoder.encode(env.RAZORPAY_KEY_SECRET),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"]
        );

        const signedData = `${order.id}|${paymentId}`;

        const signatureBuffer = await crypto.subtle.sign(
          "HMAC",
          key,
          encoder.encode(signedData)
        );

        const generatedSignature = Array.from(
          new Uint8Array(signatureBuffer)
        )
          .map(byte => byte.toString(16).padStart(2, "0"))
          .join("");

        // Compare signatures.
        if (
          generatedSignature.toLowerCase() !== signature.toLowerCase()
        ) {
          return Response.json(
            { error: "Payment signature verification failed." },
            { status: 400 }
          );
        }

        // Fetch payment status from Razorpay.
        const paymentResponse = await fetch(
          `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`,
          {
            headers: {
              "Authorization": `Basic ${credentials}`
            }
          }
        );

        const payment = await paymentResponse.json();

        if (
          !paymentResponse.ok ||
          payment.order_id !== order.id ||
          payment.amount !== order.amount ||
          payment.currency !== "INR"
        ) {
          return Response.json(
            { error: "Payment details could not be confirmed." },
            { status: 400 }
          );
        }

        // Only captured payments count as completed purchases.
        if (payment.status !== "captured") {
          return Response.json(
            {
              verified: false,
              message: "Payment is not captured yet. Please contact support if the amount was deducted."
            },
            { status: 409 }
          );
        }

        return Response.json({
          verified: true,
          message: "Payment verified successfully. Thank you for your purchase!"
        });

      } catch (error) {
        return Response.json(
          { error: "Payment verification failed. Please contact support." },
          { status: 500 }
        );
      }
    }

    // Serve website files
    return env.ASSETS.fetch(request);
  }
};
