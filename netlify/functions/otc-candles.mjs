 // APEXSCAN PRO — Twelve Data real-market candle history.
 // Configure TWELVE_DATA_API_KEY in Netlify environment variables.
const MAX_CANDLES = 1500;

const TF_MAP = new Map([
  [30, "1min"], [60, "1min"], [300, "5min"], [900, "15min"],
  [1800, "30min"], [3600, "1h"], [7200, "2h"], [14400, "4h"],
  [28800, "8h"], [86400, "1day"]
]);

function json(data, status=200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store, no-cache, must-revalidate",
      Pragma: "no-cache",
      Expires: "0"
    }
  });
}

function normalize(v) {
  if (!v || typeof v !== "object") return null;

  const time = Math.floor(
    Date.parse(v.datetime || v.time || v.timestamp || "") / 1000
  );

  const c = {
    time,
    open: Number(v.open),
    high: Number(v.high),
    low: Number(v.low),
    close: Number(v.close)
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

export default async function handler(request) {
  if (request.method !== "GET") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "GET" }
    });
  }

  const key = process.env.TWELVE_DATA_API_KEY;

  if (!key) {
    return json({
      success: false,
      error: "TWELVE_DATA_API_KEY is missing from Netlify environment variables."
    }, 500);
  }

  const p = new URL(request.url).searchParams;

  const symbol = (p.get("symbol") || "EUR/USD").trim().toUpperCase();
  const tf = Number(p.get("tf") || 60);
  const interval = TF_MAP.get(tf);

  const limit = Math.min(
    MAX_CANDLES,
    Math.max(30, Math.floor(Number(p.get("limit") || 300)))
  );

  const exchange = (p.get("exchange") || "").trim();

  if (
    !/^[A-Z0-9._/-]{2,30}$/.test(symbol) ||
    symbol.toLowerCase().includes("otc")
  ) {
    return json({
      success: false,
      error: "Invalid real-market symbol; OTC symbols are not accepted.",
      symbol
    }, 400);
  }

  if (!interval) {
    return json({
      success: false,
      error: "Unsupported Twelve Data timeframe.",
      supportedTimeframes: [...TF_MAP.keys()]
    }, 400);
  }

  const url = new URL("https://api.twelvedata.com/time_series");

  url.searchParams.set("symbol", symbol);
  url.searchParams.set("interval", interval);
  url.searchParams.set("outputsize", String(limit));
  url.searchParams.set("timezone", "UTC");
  url.searchParams.set("order", "ASC");

  if (exchange) url.searchParams.set("exchange", exchange);

  try {
    const res = await fetch(url, {
      headers: {
        Authorization: `apikey ${key}`,
        Accept: "application/json"
      },
      signal: AbortSignal.timeout(20000)
    });

    const payload = await res.json().catch(() => ({}));

    if (!res.ok || payload.status === "error" || payload.code) {
      return json({
        success: false,
        error: payload.message || payload.error || `Twelve Data HTTP ${res.status}`,
        upstreamStatus: res.status,
        symbol,
        timeframe: tf,
        details: payload
      }, res.status === 429 ? 429 : 502);
    }

    const raw = Array.isArray(payload.values) ? payload.values : [];
    const seen = new Map();
    let invalid = 0;

    for (const x of raw) {
      const c = normalize(x);

      if (c) seen.set(c.time, c);
      else invalid++;
    }

    const candles = [...seen.values()]
      .sort((a, b) => a.time - b.time)
      .slice(-limit);

    if (!candles.length) {
      return json({
        success: false,
        error: `Twelve Data returned no valid ${interval} candles for ${symbol}.`,
        symbol,
        timeframe: tf,
        responseKeys: Object.keys(payload),
        dataQuality: {
          raw: raw.length,
          invalid
        }
      }, 502);
    }

    return json({
      success: true,
      symbol,
      timeframe: tf,
      interval,
      candleSource: "twelve_data_real_market",
      requestedLimit: limit,
      count: candles.length,
      historyComplete: candles.length >= limit,
      candles,
      dataQuality: {
        raw: raw.length,
        invalid,
        duplicates: raw.length - invalid - candles.length
      },
      firstCandleTime: candles[0].time,
      lastCandleTime: candles.at(-1).time,
      serverTime: Date.now(),
      meta: payload.meta || null
    });

  } catch (err) {
    return json({
      success: false,
      error: err?.message || "Twelve Data candle request failed.",
      type: err?.name || "NetworkError",
      symbol,
      timeframe: tf
    }, 502);
  }
}
