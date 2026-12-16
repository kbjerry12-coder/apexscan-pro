 // APEXSCAN PRO — Twelve Data WebSocket-to-SSE relay.
 // Netlify environment: TWELVE_DATA_API_KEY.
 // Twelve Data WebSocket access is plan/market dependent.

const HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-store, no-transform",
  "X-Accel-Buffering": "no",
  "Access-Control-Allow-Origin": "*",
  "X-Content-Type-Options": "nosniff"
};

const event = (name, data) =>
  `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

function errorResponse(data, status = 200) {
  return new Response(event("stream_error", data), {
    status,
    headers: HEADERS
  });
}

export default async function handler(request) {
  if (request.method !== "GET") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "GET" }
    });
  }

  const key = process.env.TWELVE_DATA_API_KEY;

  if (!key) {
    return errorResponse({
      error: "TWELVE_DATA_API_KEY is missing from Netlify.",
      code: "MISSING_API_KEY",
      retryable: false
    }, 500);
  }

  const u = new URL(request.url);

  const symbol = (
    u.searchParams.get("symbol") || "EUR/USD"
  ).trim().toUpperCase();

  const venue = (
    u.searchParams.get("venue") || "forex"
  ).toLowerCase();

  if (
    !/^[A-Z0-9._/-]{2,30}$/.test(symbol) ||
    symbol.toLowerCase().includes("otc")
  ) {
    return errorResponse({
      error: "Invalid real-market stream symbol. OTC is disabled.",
      code: "INVALID_SYMBOL",
      symbol,
      retryable: false
    }, 400);
  }

  let ws;

  try {
    ws = new WebSocket(
      `wss://ws.twelvedata.com/v1/quotes/price?apikey=${encodeURIComponent(key)}`
    );
  } catch (e) {
    return errorResponse({
      error: "Could not create Twelve Data WebSocket.",
      code: "WS_INIT_FAILED",
      details: e.message,
      symbol,
      retryable: true
    }, 502);
  }

  const encoder = new TextEncoder();

  let closed = false;
  let opened = false;
  let heartbeat = null;

  const body = new ReadableStream({
    start(controller) {
      const write = (s) => {
        if (closed) return;

        try {
          controller.enqueue(encoder.encode(s));
        } catch {
          closed = true;
        }
      };

      write("retry: 3000\n\n");

      const cleanup = () => {
        closed = true;

        if (heartbeat) clearInterval(heartbeat);

        try {
          ws.close();
        } catch {}
      };

      request.signal?.addEventListener("abort", cleanup, {
        once: true
      });

      ws.addEventListener("open", () => {
        if (closed) return;

        opened = true;

        write(event("connected", {
          status: "connected",
          symbol,
          venue,
          provider: "Twelve Data",
          time: Date.now()
        }));

        try {
          ws.send(JSON.stringify({
            action: "subscribe",
            params: {
              symbols: symbol
            }
          }));
        } catch (e) {
          write(event("stream_error", {
            error: e.message,
            code: "SUBSCRIBE_FAILED",
            symbol,
            retryable: true
          }));
        }
      });

      ws.addEventListener("message", e => {
        if (closed) return;

        let data;

        try {
          data = JSON.parse(
            typeof e.data === "string" ? e.data : String(e.data)
          );
        } catch {
          return;
        }

        if (
          data.event === "price" ||
          Number.isFinite(Number(data.price))
        ) {
          const got = String(data.symbol || "").toUpperCase();

          if (got && got !== symbol) return;

          write(event("tick", {
            symbol: data.symbol || symbol,
            time: data.timestamp || data.time || Date.now() / 1000,
            price: Number(data.price),
            bid: data.bid,
            ask: data.ask,
            provider: "Twelve Data"
          }));
        }

        else if (
          data.event === "subscribe-status" &&
          data.status !== "ok"
        ) {
          write(event("stream_error", {
            error: "Twelve Data subscription was not accepted.",
            code: "SUBSCRIBE_REJECTED",
            details: data,
            symbol,
            retryable: false
          }));
        }

        else if (
          data.event === "error" ||
          data.status === "error"
        ) {
          write(event("stream_error", {
            error: data.message || data.error || "Twelve Data WebSocket error",
            code: "UPSTREAM_ERROR",
            details: data,
            symbol,
            retryable: true
          }));
        }
      });

      ws.addEventListener("error", () => {
        if (!closed) {
          write(event("stream_error", {
            error: "Twelve Data WebSocket transport error.",
            code: "WS_ERROR",
            symbol,
            retryable: true
          }));
        }
      });

      ws.addEventListener("close", e => {
        if (!closed) {
          write(event("upstream_end", {
            error: "Twelve Data stream closed.",
            code: "UPSTREAM_EOF",
            symbol,
            closeCode: e.code,
            retryable: true
          }));

          cleanup();

          try {
            controller.close();
          } catch {}
        }
      });

      heartbeat = setInterval(() => {
        if (closed) return;

        write(": keep-alive\n\n");

        if (opened && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({
              action: "heartbeat"
            }));
          } catch {}
        }
      }, 10000);
    },

    cancel() {
      closed = true;

      if (heartbeat) clearInterval(heartbeat);

      try {
        ws.close();
      } catch {}
    }
  });

  return new Response(body, {
    status: 200,
    headers: HEADERS
  });
}
