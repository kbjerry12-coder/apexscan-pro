// APEXSCAN PRO — resilient single-connection OTC SSE relay
// Preserves original OTCharts SSE bytes.
// Does not inject heartbeats into upstream market events.

const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-store, no-transform",
  "X-Accel-Buffering": "no",
  "X-Content-Type-Options": "nosniff",
  "Access-Control-Allow-Origin": "*"
};

const event = (name, data) =>
  `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

function errorResponse(data, status = 200) {
  return new Response(event("stream_error", data), {
    status,
    headers: SSE_HEADERS
  });
}

export default async function handler(request) {
  if (request.method !== "GET") {
    return new Response("Method not allowed", {
      status: 405,
      headers: {
        Allow: "GET",
        "Content-Type": "text/plain; charset=utf-8"
      }
    });
  }

  const key = process.env.OTCHARTS_API_KEY;

  if (!key) {
    return errorResponse({
      error: "OTCHARTS_API_KEY is missing from Netlify environment variables.",
      code: "MISSING_API_KEY",
      retryable: false
    }, 500);
  }

  const incoming = new URL(request.url);
  const symbol = (
    incoming.searchParams.get("symbol") || "EURUSD_otc"
  ).trim();

  const venue = (
    incoming.searchParams.get("venue") || "otc"
  ).toLowerCase();

  if (
    venue !== "otc" ||
    !/^[A-Z0-9#]+_otc$/i.test(symbol)
  ) {
    return errorResponse({
      error: "Invalid OTC stream request.",
      code: "INVALID_REQUEST",
      symbol,
      venue,
      retryable: false
    }, 400);
  }

  const upstreamUrl = new URL(
    "https://otcharts.com/v1/stream"
  );

  upstreamUrl.searchParams.set("venue", "otc");
  upstreamUrl.searchParams.set("symbol", symbol);

  let upstream;

  try {
    upstream = await fetch(upstreamUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
        "User-Agent": "APEXSCAN-PRO"
      },
      signal: request.signal
    });
  } catch (err) {
    return errorResponse({
      error: "Could not reach OTCharts stream service.",
      code: "UPSTREAM_FETCH_FAILED",
      details: err?.message || "Network request failed",
      symbol,
      retryable: true
    }, 502);
  }

  if (!upstream.ok) {
    const raw = await upstream.text().catch(() => "");

    let details;

    try {
      details = JSON.parse(raw);
    } catch {
      details = raw.slice(0, 1200);
    }

    const status = upstream.status;

    return errorResponse({
      error:
        details?.error ||
        details?.message ||
        `OTCharts rejected the stream (HTTP ${status}).`,
      code: "UPSTREAM_HTTP_ERROR",
      status,
      statusText: upstream.statusText,
      details,
      symbol,
      retryAfter: upstream.headers.get("retry-after"),
      retryable:
        status === 408 ||
        status === 425 ||
        status === 429 ||
        status >= 500
    }, status === 429 ? 429 : 502);
  }

  const contentType =
    upstream.headers.get("content-type") || "";

  if (!contentType.toLowerCase().includes("text/event-stream")) {
    const body = await upstream.text().catch(() => "");

    return errorResponse({
      error: "OTCharts response was not an event stream.",
      code: "INVALID_UPSTREAM_CONTENT_TYPE",
      contentType,
      details: body.slice(0, 1200),
      symbol,
      retryable: false
    }, 502);
  }

  if (!upstream.body) {
    return errorResponse({
      error: "OTCharts returned an empty stream body.",
      code: "EMPTY_UPSTREAM_BODY",
      symbol,
      retryable: true
    }, 502);
  }

  const reader = upstream.body.getReader();
  const encoder = new TextEncoder();

  let stopped = false;

  const body = new ReadableStream({
    async start(controller) {
      const write = (chunk) => {
        if (stopped) return false;

        try {
          controller.enqueue(
            typeof chunk === "string"
              ? encoder.encode(chunk)
              : chunk
          );

          return true;
        } catch {
          stopped = true;
          return false;
        }
      };

      write("retry: 3000\n\n");

      write(event("connected", {
        status: "connected",
        symbol,
        venue: "otc",
        time: Date.now()
      }));

      try {
        while (!stopped) {
          const { done, value } = await reader.read();

          if (done) {
            if (!stopped) {
              write(event("upstream_end", {
                error: "OTCharts ended the live stream.",
                code: "UPSTREAM_EOF",
                symbol,
                time: Date.now(),
                retryable: true
              }));
            }

            break;
          }

          // Forward original upstream bytes unchanged.
          if (!write(value)) break;
        }
      } catch (err) {
        if (!stopped) {
          write(event("stream_error", {
            error: "OTCharts stream was interrupted.",
            code: "UPSTREAM_READ_FAILED",
            details: err?.message || "Upstream read failed",
            symbol,
            time: Date.now(),
            retryable: true
          }));
        }
      } finally {
        stopped = true;

        try {
          await reader.cancel();
        } catch {}

        try {
          reader.releaseLock();
        } catch {}

        try {
          controller.close();
        } catch {}
      }
    },

    async cancel() {
      stopped = true;

      try {
        await reader.cancel();
      } catch {}
    }
  });

  return new Response(body, {
    status: 200,
    headers: SSE_HEADERS
  });
}
