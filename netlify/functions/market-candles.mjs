// APEXSCAN PRO — Twelve Data real-market candle history.
// Configure TWELVE_DATA_API_KEY in Netlify environment variables.
//
// v18: mode=usage reports plan/quota attached to actual Netlify key.
// History supports up to 5,000 candles and short CDN caching.
// v16: optional `before` Unix seconds allows paging into older history.

const MAX_CANDLES = 5000;

const TF_MAP = new Map([
  [60, "1min"], [300, "5min"], [900, "15min"],
  [1800, "30min"], [3600, "1h"], [7200, "2h"],
  [14400, "4h"], [28800, "8h"], [86400, "1day"]
]);

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control":
        "public, max-age=0, s-maxage=20, stale-while-revalidate=60"
    }
  });
}

function toUnixUTC(v) {
  if (v == null || v === "") return NaN;

  if (typeof v === "number" || /^\d+(\.\d+)?$/.test(String(v))) {
    let n = Number(v);
    if (n >= 1e17) n /= 1e9;
    else if (n >= 1e14) n /= 1e6;
    else if (n >= 1e11) n /= 1e3;
    return Math.floor(n);
  }

  let s = String(v).trim();

  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    s += "T00:00:00Z";
  } else if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(s)) {
    s = s.replace(" ", "T") + "Z";
  }

  return Math.floor(Date.parse(s) / 1000);
}

function normalize(v) {
  if (!v || typeof v !== "object") return null;

  const time = toUnixUTC(v.datetime ?? v.time ?? v.timestamp);

  const c = {
    time,
    open: Number(v.open),
    high: Number(v.high),
    low: Number(v.low),
    close: Number(v.close)
  };

  const vol = Number(v.volume);

  if (v.volume != null && v.volume !== "" &&
      Number.isFinite(vol) && vol >= 0) {
    c.volume = vol;
  }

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
  const mode = (p.get("mode") || "candles").toLowerCase();

  // Diagnostic endpoint: reports the plan/quota for the key Netlify uses.
  if (mode === "usage") {
    try {
      const u = new URL("https://api.twelvedata.com/api_usage");
      u.searchParams.set("apikey", key);

      const usageRes = await fetch(u, {
        signal: AbortSignal.timeout(12000),
        headers: { Accept: "application/json" }
      });

      const usage = await usageRes.json().catch(() => ({}));

      if (!usageRes.ok || usage.code || usage.status === "error") {
        return json({
          success: false,
          diagnostic: true,
          error: usage.message ||
            `Twelve Data usage check failed (HTTP ${usageRes.status})`,
          upstreamStatus: usageRes.status,
          details: usage
        }, 502);
      }

      return json({
        success: true,
        diagnostic: true,
        provider: "Twelve Data",
        plan: usage.plan_category || "unknown",
        currentMinuteUsage: usage.current_usage ?? null,
        minuteLimit: usage.plan_limit ?? null,
        dailyUsage: usage.daily_usage ?? null,
        dailyLimit: usage.plan_daily_limit ?? null,
        serverTime: Date.now(),
        note:
          usage.plan_category === "basic" ||
          Number(usage.plan_daily_limit) === 800
            ? "Netlify is still using a Basic/free API key. Update TWELVE_DATA_API_KEY to the key attached to Grow, then redeploy."
            : "This key reports a paid plan. Any 429 is likely a per-minute limit or endpoint-specific quota."
      });
    } catch (err) {
      return json({
        success: false,
        diagnostic: true,
        error: err?.message || "Twelve Data usage check failed"
      }, 502);
    }
  }

  if (mode !== "candles") {
    return json({
      success: false,
      error: "Unsupported mode. Use mode=candles or mode=usage."
    }, 400);
  }

  const symbol = (p.get("symbol") || "EUR/USD").trim().toUpperCase();
  const tf = Number(p.get("tf") || 60);
  const interval = TF_MAP.get(tf);

  const limit = Math.min(
    MAX_CANDLES,
    Math.max(30, Math.floor(Number(p.get("limit")) || 300))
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
      error: tf === 30
        ? "Twelve Data does not provide 30-second candles. Request 60 (1min) and build sub-minute candles from live ticks."
        : "Unsupported Twelve Data timeframe.",
      supportedTimeframes: [...TF_MAP.keys()]
    }, 400);
  }

  const url = new URL("https://api.twelvedata.com/time_series");

  url.searchParams.set("symbol", symbol);
  url.searchParams.set("interval", interval);
  url.searchParams.set("outputsize", String(limit));
  url.searchParams.set("timezone", "UTC");
  url.searchParams.set("order", "ASC");

  if (exchange) {
    url.searchParams.set("exchange", exchange);
  }

  const before = Math.floor(Number(p.get("before")) || 0);

  if (before > 946684800 && before < Date.now() / 1000) {
    url.searchParams.set(
      "end_date",
      new Date((before - 1) * 1000)
        .toISOString()
        .slice(0, 19)
        .replace("T", " ")
    );
  }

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
        error:
          (res.status === 429 || payload.code === 429) &&
          (payload.message || "").toLowerCase().includes("daily")
            ? "Twelve Data reports the 800/day Basic quota. Netlify is likely still using the Basic API key; replace TWELVE_DATA_API_KEY with the Grow key and redeploy."
            : payload.message ||
              payload.error ||
              `Twelve Data HTTP ${res.status}`,
        upstreamStatus: res.status,
        symbol,
        timeframe: tf,
        details: payload
      }, res.status === 429 || payload.code === 429 ? 429 : 502);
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

    const nowSec = Math.floor(Date.now() / 1000);
    const last = candles.at(-1);

    if (tf < 86400 && last.time + tf > nowSec) {
      last.forming = true;
    }

    const lastClosed = last.forming ? candles.at(-2) : last;

    let gaps = 0;

    for (let i = 1; i < candles.length; i++) {
      if (candles[i].time - candles[i - 1].time > tf) gaps++;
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
        duplicates: Math.max(0, raw.length - invalid - seen.size),
        gaps,
        hasVolume: candles.some(c => c.volume != null)
      },
      firstCandleTime: candles[0].time,
      lastCandleTime: last.time,
      lastClosedTime: lastClosed ? lastClosed.time : null,
      lastCandleForming: !!last.forming,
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
