export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Health check
    if (url.pathname === "/api/health") {
      return Response.json({
        status: "success",
        message: "RECIPE-BOOK backend is running"
      });
    }

    // Create Razorpay Order
    if (url.pathname === "/api/create-order") {
      if (request.method !== "POST") {
        return Response.json(
          { error: "Method not allowed" },
          { status: 405 }
        );
      }

      try {
        const { email, phone, addon } = await request.json();

        if (
          typeof email !== "string" ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
        ) {
          return Response.json(
            { error: "Invalid email address" },
            { status: 400 }
          );
        }

        if (
          typeof phone !== "string" ||
          !/^[0-9]{10,15}$/.test(phone.replace(/\D/g, ""))
        ) {
          return Response.json(
            { error: "Invalid phone number" },
            { status: 400 }
          );
        }

        const includeAddon = addon === true;
        const amount = includeAddon ? 29800 : 19900;

        const orderData = {
          amount,
          currency: "INR",
          receipt: "recipe_" + Date.now(),
          notes: {
            email,
            phone,
            addon: includeAddon ? "true" : "false"
          }
        };

        const credentials = btoa(
          `${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`
        );

        const response = await fetch(
          "https://api.razorpay.com/v1/orders",
          {
            method: "POST",
            headers: {
              "Authorization": `Basic ${credentials}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify(orderData)
          }
        );

        const result = await response.json();

        if (!response.ok) {
          return Response.json(
            {
              error: result.error?.description || "Unable to create order"
            },
            { status: response.status }
          );
        }

        return Response.json({
          order_id: result.id,
          amount: result.amount,
          currency: result.currency,
          key_id: env.RAZORPAY_KEY_ID
        });

      } catch (error) {
        return Response.json(
          { error: error.message || "Order creation failed" },
          { status: 500 }
        );
      }
    }

    // Verify Razorpay Payment
    if (url.pathname === "/api/verify-payment") {
      if (request.method !== "POST") {
        return Response.json(
          { error: "Method not allowed" },
          { status: 405 }
        );
      }

      try {
        const {
          razorpay_order_id,
          razorpay_payment_id,
          razorpay_signature
        } = await request.json();

        if (
          typeof razorpay_order_id !== "string" ||
          typeof razorpay_payment_id !== "string" ||
          typeof razorpay_signature !== "string"
        ) {
          return Response.json(
            { error: "Missing payment details" },
            { status: 400 }
          );
        }

        // Fetch order from Razorpay
        const credentials = btoa(
          `${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`
        );

        const authHeaders = {
          "Authorization": `Basic ${credentials}`
        };

        const orderResponse = await fetch(
          `https://api.razorpay.com/v1/orders/${encodeURIComponent(razorpay_order_id)}`,
          { headers: authHeaders }
        );

        const order = await orderResponse.json();

        if (!orderResponse.ok) {
          return Response.json(
            { error: "Unable to retrieve order" },
            { status: 400 }
          );
        }

        // Calculate expected amount from server-side order notes
        const addon = order.notes?.addon === "true";
        const expectedAmount = addon ? 29800 : 19900;

        if (
          order.amount !== expectedAmount ||
          order.currency !== "INR"
        ) {
          return Response.json(
            { error: "Order amount validation failed" },
            { status: 400 }
          );
        }

        // Verify signature using HMAC SHA256
        const encoder = new TextEncoder();

        const key = await crypto.subtle.importKey(
          "raw",
          encoder.encode(env.RAZORPAY_KEY_SECRET),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"]
        );

        const signatureData = encoder.encode(
          `${razorpay_order_id}|${razorpay_payment_id}`
        );

        const signatureBuffer = await crypto.subtle.sign(
          "HMAC",
          key,
          signatureData
        );

        const expectedSignature = Array.from(
          new Uint8Array(signatureBuffer)
        )
          .map(byte => byte.toString(16).padStart(2, "0"))
          .join("");

        if (expectedSignature !== razorpay_signature) {
          return Response.json(
            { error: "Invalid payment signature" },
            { status: 400 }
          );
        }

        // Fetch payment details from Razorpay
        const paymentResponse = await fetch(
          `https://api.razorpay.com/v1/payments/${encodeURIComponent(razorpay_payment_id)}`,
          { headers: authHeaders }
        );

        const payment = await paymentResponse.json();

        if (!paymentResponse.ok) {
          return Response.json(
            { error: "Unable to retrieve payment" },
            { status: 400 }
          );
        }

        // Confirm payment belongs to this order
        if (
          payment.order_id !== razorpay_order_id ||
          payment.amount !== expectedAmount ||
          payment.currency !== "INR"
        ) {
          return Response.json(
            { error: "Payment details do not match the order" },
            { status: 400 }
          );
        }

        // Only confirm captured payments
        if (payment.status !== "captured") {
          return Response.json(
            { error: "Payment has not been captured yet" },
            { status: 400 }
          );
        }

        return Response.json({
          verified: true,
          message: "Payment verified successfully"
        });

      } catch (error) {
        return Response.json(
          { error: error.message || "Payment verification failed" },
          { status: 500 }
        );
      }
    }

    // Serve website files
    return env.ASSETS.fetch(request);
  }
};

// refresh
