// APEXSCAN PRO — Twelve Data WebSocket-to-SSE relay.
// Netlify environment: TWELVE_DATA_API_KEY (required), STREAM_MAX_MS (optional, default 25000).
// Twelve Data WebSocket access is plan/market dependent.
//
// v14: planned rotation. Netlify ends streaming functions at its execution limit (60 s on current plans, 30 s on
// some older sites). Before, the stream was simply cut, the browser saw a transport error and the app backed off
// and reconnected as if something had failed — the "reconnecting all the time" symptom. Now the relay ends its
// own session shortly before the limit with a `rotate` event; the app (which already handles `rotate`) reopens
// the stream within ~1 s without counting it as an error. Candles are built from 1-minute buckets, so a ~1 s
// handover can only miss intrabar extremes during that second; the next history refresh repairs any gap.

const HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-store, no-transform",
  "X-Accel-Buffering": "no",
  "Access-Control-Allow-Origin": "*",
  "X-Content-Type-Options": "nosniff"
};

const MAX_MS = Math.min(55000, Math.max(8000, Number(process.env.STREAM_MAX_MS) || 25000));

const event = (name, data) =>
  `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

// v15: always HTTP 200. A browser EventSource throws away the body of a non-200 response, so messages such as
// "API key is missing" never reached the app and it only showed "reconnecting". The real status travels in the
// event; the app waits 60 s before retrying on 401 / 403.
function errorResponse(data, status = 200) {
  return new Response(event("stream_error", status === 200 ? data : { status, ...data }), {
    status: 200,
    headers: HEADERS
  });
}

// Twelve Data sends `timestamp` in Unix seconds; normalise anything else to seconds.
function tickTime(v) {
  let n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return Date.now() / 1000;
  if (n >= 1e17) n /= 1e9; else if (n >= 1e14) n /= 1e6; else if (n >= 1e11) n /= 1e3;
  return n;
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
    }, 401);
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
    }, 403);
  }

  if (typeof WebSocket === "undefined") {
    return errorResponse({
      error: "This Netlify runtime has no WebSocket client (needs Node 22+). Set the functions Node version to 22.",
      code: "WS_UNAVAILABLE",
      symbol,
      retryable: false
    }, 403);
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
  let rotateTimer = null;
  let lastTickKey = "";
  const startedAt = Date.now();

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
        if (rotateTimer) clearTimeout(rotateTimer);

        try {
          ws.close();
        } catch {}
      };

      const finish = () => {
        cleanup();
        try { controller.close(); } catch {}
      };

      request.signal?.addEventListener("abort", cleanup, {
        once: true
      });

      // Planned handover before the platform limit — not an error.
      rotateTimer = setTimeout(() => {
        write(event("rotate", {
          reason: "planned session rotation before the hosting time limit",
          symbol,
          sessionMs: Date.now() - startedAt
        }));
        finish();
      }, MAX_MS);

      ws.addEventListener("open", () => {
        if (closed) return;

        opened = true;

        write(event("connected", {
          status: "connected",
          symbol,
          venue,
          provider: "Twelve Data",
          sessionMaxMs: MAX_MS,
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

        if (data.event === "subscribe-status") {
          const fails = Array.isArray(data.fails) ? data.fails : [];
          const ok = Array.isArray(data.success) ? data.success : [];
          if (data.status !== "ok" || (fails.length && !ok.length)) {
            write(event("stream_error", {
              error: fails.length
                ? `Twelve Data rejected the subscription for ${symbol} (not available on this plan or market).`
                : "Twelve Data subscription was not accepted.",
              code: "SUBSCRIBE_REJECTED",
              status: 403,
              details: data,
              symbol,
              retryable: false
            }));
            finish();
          }
          return;
        }

        if (
          data.event === "price" ||
          (data.event == null && Number.isFinite(Number(data.price)))
        ) {
          const got = String(data.symbol || "").toUpperCase();

          if (got && got !== symbol) return;

          const price = Number(data.price);
          if (!Number.isFinite(price) || price <= 0) return;

          const time = tickTime(data.timestamp ?? data.time);
          const k = `${time}|${price}`;
          if (k === lastTickKey) return;          // exact duplicate from the provider
          lastTickKey = k;

          const tick = {
            symbol: data.symbol || symbol,
            time,
            price,
            provider: "Twelve Data"
          };
          if (data.bid != null) tick.bid = Number(data.bid);
          if (data.ask != null) tick.ask = Number(data.ask);
          if (data.day_volume != null) tick.dayVolume = Number(data.day_volume);

          write(event("tick", tick));
          return;
        }

        if (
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

          finish();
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
      if (rotateTimer) clearTimeout(rotateTimer);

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
