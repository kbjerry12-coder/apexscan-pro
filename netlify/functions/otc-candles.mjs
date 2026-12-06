// APEXSCAN PRO — resilient OTC historical candle endpoint
// One 30-second upstream history request supports both 30s and 1m charts.

const BASE_TF = 30;
const MAX_CANDLES = 500;
const SUPPORTED_TF = new Set([30, 60]);

function normalizeCandle(x) {
  if (!x || typeof x !== "object" || Array.isArray(x)) {
    return null;
  }

  let rawTime =
    x.time ??
    x.timestamp ??
    x.ts ??
    x.t ??
    x.date ??
    x.startTime ??
    x.start_time ??
    x.from;

  if (
    typeof rawTime === "string" &&
    Number.isNaN(Number(rawTime))
  ) {
    rawTime = Date.parse(rawTime);
  }

  let time = Number(rawTime);

  if (time > 1e12) {
    time = Math.floor(time / 1000);
  } else {
    time = Math.floor(time);
  }

  const candle = {
    time,
    open: Number(x.open ?? x.o),
    high: Number(x.high ?? x.h),
    low: Number(x.low ?? x.l),
    close: Number(x.close ?? x.c)
  };

  if (
    !Number.isFinite(candle.time) ||
    candle.time <= 0 ||
    ![
      candle.open,
      candle.high,
      candle.low,
      candle.close
    ].every(Number.isFinite) ||
    candle.high < Math.max(
      candle.open,
      candle.close,
      candle.low
    ) ||
    candle.low > Math.min(
      candle.open,
      candle.close,
      candle.high
    )
  ) {
    return null;
  }

  return candle;
}

function findCandleArray(payload) {
  const queue = [payload];
  const seen = new Set();

  const keys = [
    "candles",
    "data",
    "history",
    "results",
    "result",
    "items",
    "records"
  ];

  while (queue.length) {
    const node = queue.shift();

    if (
      !node ||
      typeof node !== "object" ||
      seen.has(node)
    ) {
      continue;
    }

    seen.add(node);

    if (Array.isArray(node)) {
      const validCount = node
        .slice(0, 10)
        .filter(normalizeCandle).length;

      if (validCount > 0) return node;

      continue;
    }

    for (const key of keys) {
      if (
        node[key] &&
        typeof node[key] === "object"
      ) {
        queue.push(node[key]);
      }
    }
  }

  return [];
}

function dedupeAndSort(rows) {
  const byTime = new Map();

  for (const row of rows) {
    const candle = normalizeCandle(row);

    if (candle) {
      byTime.set(candle.time, candle);
    }
  }

  return [...byTime.values()].sort(
    (a, b) => a.time - b.time
  );
}

function aggregateCandles(source, seconds) {
  const grouped = new Map();

  for (const candle of source) {
    const bucket =
      Math.floor(candle.time / seconds) * seconds;

    const existing = grouped.get(bucket);

    if (!existing) {
      grouped.set(bucket, {
        time: bucket,
        open: candle.open,
        high: candle.high,
        low: candle.low,
        close: candle.close
      });
    } else {
      existing.high = Math.max(
        existing.high,
        candle.high
      );

      existing.low = Math.min(
        existing.low,
        candle.low
      );

      existing.close = candle.close;
    }
  }

  const out = [...grouped.values()].sort(
    (a, b) => a.time - b.time
  );

  // Discard a leading partial bucket.
  if (
    out.length > 1 &&
    source.length &&
    source[0].time % seconds !== 0
  ) {
    out.shift();
  }

  return out;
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

  const params = new URL(request.url).searchParams;

  const symbol =
    (params.get("symbol") || "EURUSD_otc").trim();

  const tf = Number(
    params.get("tf") || BASE_TF
  );

  const requestedLimit = Number(
    params.get("limit") || MAX_CANDLES
  );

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
      error: "Unsupported timeframe. Use tf=30 or tf=60.",
      supportedTimeframes: [...SUPPORTED_TF]
    }, 400);
  }

  if (
    !Number.isFinite(requestedLimit) ||
    requestedLimit <= 0
  ) {
    return json({
      success: false,
      error: "Invalid candle limit."
    }, 400);
  }

  const limit = Math.min(
    MAX_CANDLES,
    Math.max(30, Math.floor(requestedLimit))
  );

  const upstream = new URL(
    "https://otcharts.com/v1/candles"
  );

  upstream.searchParams.set("venue", "otc");
  upstream.searchParams.set("symbol", symbol);
  upstream.searchParams.set("tf", String(BASE_TF));

  // Request enough 30-second candles to build 1-minute history.
  upstream.searchParams.set(
    "limit",
    String(
      tf === 60
        ? Math.min(MAX_CANDLES, limit * 2 + 2)
        : limit
    )
  );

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
      payload = JSON.parse(raw);
    } catch {
      return json({
        success: false,
        error: "OTCharts returned invalid JSON.",
        upstreamStatus: response.status,
        responsePreview: raw.slice(0, 800)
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
        providerDetails: payload
      }, 502);
    }

    const rawCandles = findCandleArray(payload);
    const normalized = dedupeAndSort(rawCandles);

    if (!normalized.length) {
      return json({
        success: false,
        error:
          `OTCharts returned no usable OHLC candles for ${symbol}.`,
        symbol,
        responseKeys:
          payload && typeof payload === "object"
            ? Object.keys(payload)
            : [],
        responsePreview:
          JSON.stringify(payload).slice(0, 1000)
      }, 502);
    }

    const built =
      tf === BASE_TF
        ? normalized
        : aggregateCandles(normalized, tf);

    const candles = built.slice(-limit);

    if (!candles.length) {
      return json({
        success: false,
        error:
          `No ${tf}-second candles could be built for ${symbol}.`,
        symbol,
        upstreamCount: normalized.length
      }, 502);
    }

    return json({
      success: true,
      symbol,
      timeframe: tf,
      interval: `${tf}s`,
      scannerTimeframe: BASE_TF,
      scannerInterval: `${BASE_TF}s`,
      candleSource:
        tf === BASE_TF
          ? "otcharts_historical_30s"
          : "otcharts_30s_aggregated_60s",
      historicalContextTimeframe: BASE_TF,
      requestedLimit: limit,
      upstreamCount: normalized.length,
      count: candles.length,
      candles,
      firstCandleTime: candles[0].time,
      lastCandleTime: candles[candles.length - 1].time,
      serverTime: Date.now()
    });
  } catch (err) {
    return json({
      success: false,
      error:
        err?.message ||
        "OTCharts connection failed.",
      type: err?.name || "NetworkError",
      symbol
    }, 502);
  }
}
