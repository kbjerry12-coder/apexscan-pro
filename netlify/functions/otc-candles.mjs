// APEXSCAN PRO — OTCharts native-timeframe candle history.
// One REST history request per selected timeframe.
// Live prices remain on the single SSE stream.

const MAX_CANDLES = 1500;

const SUPPORTED_TF = new Set([
  5, 15, 30, 60, 120, 180, 300,
  600, 900, 1800, 3600, 14400
]);

function normalizeCandle(x) {
  if (!x || typeof x !== "object" || Array.isArray(x)) return null;

  let raw =
    x.time ?? x.timestamp ?? x.ts ?? x.t ??
    x.date ?? x.startTime ?? x.start_time ?? x.from;

  if (typeof raw === "string" && Number.isNaN(Number(raw))) {
    raw = Date.parse(raw);
  }

  let time = Number(raw);

  if (time >= 1e17) time = Math.floor(time / 1e9);
  else if (time >= 1e14) time = Math.floor(time / 1e6);
  else if (time >= 1e11) time = Math.floor(time / 1e3);
  else time = Math.floor(time);

  const c = {
    time,
    open: Number(x.open ?? x.o),
    high: Number(x.high ?? x.h),
    low: Number(x.low ?? x.l),
    close: Number(x.close ?? x.c)
  };

  if (
    !Number.isFinite(time) ||
    time <= 0 ||
    ![c.open, c.high, c.low, c.close].every(Number.isFinite) ||
    c.high < Math.max(c.open, c.close, c.low) ||
    c.low > Math.min(c.open, c.close, c.high)
  ) return null;

  return c;
}

function findCandleArray(payload) {
  const queue = [payload];
  const seen = new Set();

  const keys = [
    "candles", "data", "history", "results", "result",
    "items", "records", "bars", "ohlc", "payload"
  ];

  while (queue.length) {
    const n = queue.shift();

    if (!n || typeof n !== "object" || seen.has(n)) continue;
    seen.add(n);

    if (Array.isArray(n)) {
      if (n.some(normalizeCandle)) return n;

      for (const item of n) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          queue.push(item);
        }
      }
      continue;
    }

    for (const k of keys) {
      if (n[k] && typeof n[k] === "object") queue.push(n[k]);
    }
  }

  return [];
}

function inspect(rows) {
  const seen = new Set();

  const diagnostics = {
    raw: rows.length,
    invalid: 0,
    duplicates: 0,
    disorder: 0
  };

  const valid = [];
  let previous = null;

  for (const raw of rows) {
    const c = normalizeCandle(raw);

    if (!c) {
      diagnostics.invalid++;
      continue;
    }

    if (seen.has(c.time)) diagnostics.duplicates++;
    seen.add(c.time);

    if (previous !== null && c.time < previous) {
      diagnostics.disorder++;
    }

    previous = c.time;
    valid.push(c);
  }

  const byTime = new Map();

  for (const c of valid) {
    byTime.set(c.time, c);
  }

  return {
    rows: [...byTime.values()].sort((a, b) => a.time - b.time),
    diagnostics
  };
}

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store, no-cache, must-revalidate",
      Pragma: "no-cache",
      Expires: "0"
    }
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
    return json({
      success: false,
      error: "OTCHARTS_API_KEY is missing from Netlify."
    }, 500);
  }

  const p = new URL(request.url).searchParams;

  const symbol = (p.get("symbol") || "EURUSD_otc").trim();
  const tf = Number(p.get("tf") || 60);
  const requested = Number(p.get("limit") || MAX_CANDLES);

  if (!/^[A-Z0-9#]+_otc$/i.test(symbol)) {
    return json({
      success: false,
      error: "Invalid OTC symbol.",
      symbol
    }, 400);
  }

  if (!SUPPORTED_TF.has(tf)) {
    return json({
      success: false,
      error: "Unsupported Pocket Option OTC timeframe.",
      supportedTimeframes: [...SUPPORTED_TF]
    }, 400);
  }

  if (!Number.isFinite(requested) || requested <= 0) {
    return json({
      success: false,
      error: "Invalid candle limit."
    }, 400);
  }

  const limit = Math.min(
    MAX_CANDLES,
    Math.max(30, Math.floor(requested))
  );

  const upstream = new URL("https://otcharts.com/v1/candles");

  upstream.searchParams.set("venue", "otc");
  upstream.searchParams.set("symbol", symbol);
  upstream.searchParams.set("tf", String(tf));
  upstream.searchParams.set("limit", String(limit));

  try {
    const response = await fetch(upstream, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: "application/json",
        "Cache-Control": "no-cache"
      },
      signal: AbortSignal.timeout(20000)
    });

    const raw = await response.text();

    let payload;

    try {
      payload = raw ? JSON.parse(raw) : {};
    } catch {
      return json({
        success: false,
        error: "OTCharts returned invalid JSON.",
        upstreamStatus: response.status,
        responsePreview: raw.slice(0, 1000)
      }, 502);
    }

    if (!response.ok) {
      return json({
        success: false,
        error:
          payload?.error ||
          payload?.message ||
          `OTCharts HTTP ${response.status}`,
        upstreamStatus: response.status,
        symbol,
        timeframe: tf,
        details: payload
      }, 502);
    }

    const inspected = inspect(findCandleArray(payload));
    const candles = inspected.rows.slice(-limit);

    if (!candles.length) {
      return json({
        success: false,
        error: `OTCharts returned no usable ${tf}-second candles for ${symbol}.`,
        symbol,
        timeframe: tf,
        responseKeys:
          payload && typeof payload === "object"
            ? Object.keys(payload)
            : [],
        responsePreview: JSON.stringify(payload).slice(0, 1000),
        dataQuality: inspected.diagnostics
      }, 502);
    }

    return json({
      success: true,
      symbol,
      timeframe: tf,
      interval: `${tf}s`,
      candleSource: "otcharts_native_timeframe",
      requestedLimit: limit,
      count: candles.length,
      historyComplete: candles.length >= limit,
      candles,
      gaps: payload?.gaps ?? null,
      exhausted: payload?.exhausted ?? null,
      dataQuality: inspected.diagnostics,
      firstCandleTime: candles[0].time,
      lastCandleTime: candles.at(-1).time,
      serverTime: Date.now()
    });

  } catch (err) {
    return json({
      success: false,
      error: err?.message || "OTCharts connection failed.",
      type: err?.name || "NetworkError",
      symbol,
      timeframe: tf
    }, 502);
  }
}
