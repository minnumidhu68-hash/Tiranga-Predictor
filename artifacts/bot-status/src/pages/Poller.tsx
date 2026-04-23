import { useEffect, useRef, useState } from "react";

type LogEntry = {
  ts: string;
  kind: "info" | "ok" | "warn" | "err";
  msg: string;
};

type Settings = {
  drawBase: string;
  game: string;
  webhookUrl: string;
  secret: string;
};

const STORAGE_KEY = "wingoPollerSettings_v2";

const GAME_OPTIONS = [
  { label: "Wingo 1-Min", value: "WinGo_1M" },
  { label: "Wingo 3-Min", value: "WinGo_3M" },
  { label: "Wingo 5-Min", value: "WinGo_5M" },
  { label: "Wingo 10-Min", value: "WinGo_10M" },
];

const DEFAULTS: Settings = {
  drawBase: "https://draw.ar-lottery01.com",
  game: "WinGo_1M",
  webhookUrl: "",
  secret: "",
};

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULTS;
    return { ...DEFAULTS, ...JSON.parse(raw) };
  } catch {
    return DEFAULTS;
  }
}

function saveSettings(s: Settings) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); } catch {}
}

function nowStr() {
  return new Date().toLocaleTimeString();
}

function colorOf(num: number): string {
  if (num === 0) return "Red+Violet";
  if (num === 5) return "Green+Violet";
  return num % 2 === 0 ? "Red" : "Green";
}

function sizeOf(num: number): string {
  return num >= 5 ? "Big" : "Small";
}

// Pulls period + number out of whatever shape draw.ar-lottery01.com returns
function extractLatest(data: any): { period: string; number: number } | null {
  // Try common shapes first
  const candidates: any[] = [
    data?.current,
    data?.data?.current,
    Array.isArray(data?.list) ? data.list[0] : null,
    Array.isArray(data?.data?.list) ? data.data.list[0] : null,
    Array.isArray(data) ? data[0] : null,
    data,
  ];
  for (const item of candidates) {
    if (!item || typeof item !== "object") continue;
    const period = String(
      item.issueNumber ?? item.issue ?? item.period ?? item.periodNum ?? item.no ?? item.id ?? ""
    );
    const numRaw =
      item.number ?? item.num ?? item.openCode ?? item.result ??
      item.winNumber ?? item.premium ?? item.win;
    const number = parseInt(String(numRaw), 10);
    if (period && !isNaN(number) && number >= 0 && number <= 9) {
      return { period, number };
    }
  }
  return null;
}

async function fetchLatest(drawBase: string, game: string): Promise<{ period: string; number: number } | null> {
  const ts = Date.now();
  // primary feed = the same one the Tiranga site polls
  const urls = [
    `${drawBase.replace(/\/$/, "")}/WinGo/${game}.json?ts=${ts}`,
    `${drawBase.replace(/\/$/, "")}/WinGo/${game}/GetHistoryIssuePage.json?ts=${ts}`,
  ];
  let lastErr: Error | null = null;
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json, text/plain, */*" },
        cache: "no-store",
      });
      if (!res.ok) { lastErr = new Error(`HTTP ${res.status}`); continue; }
      const data = await res.json();
      const latest = extractLatest(data);
      if (latest) return latest;
      lastErr = new Error("Empty payload");
    } catch (e: any) {
      lastErr = e;
    }
  }
  if (lastErr) throw lastErr;
  return null;
}

async function postWebhook(webhookUrl: string, secret: string, period: string, number: number) {
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret, period, number }),
  });
  const text = await res.text();
  let data: any = null;
  try { data = JSON.parse(text); } catch {}
  if (!res.ok) throw new Error(data?.error || `Webhook HTTP ${res.status}`);
  return data;
}

export default function PollerPage() {
  const [settings, setSettings] = useState<Settings>(() => loadSettings());
  const [running, setRunning] = useState(false);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [lastPeriod, setLastPeriod] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<{ number: number; period: string } | null>(null);
  const [nextTickIn, setNextTickIn] = useState<number>(0);
  const wakeLockRef = useRef<any>(null);
  const runningRef = useRef(false);
  const lastPeriodRef = useRef<string | null>(null);

  useEffect(() => { runningRef.current = running; }, [running]);
  useEffect(() => { lastPeriodRef.current = lastPeriod; }, [lastPeriod]);

  const log = (kind: LogEntry["kind"], msg: string) => {
    setLogs((prev) => [{ ts: nowStr(), kind, msg }, ...prev].slice(0, 200));
  };

  const update = (patch: Partial<Settings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      saveSettings(next);
      return next;
    });
  };

  async function requestWakeLock() {
    try {
      const nav: any = navigator;
      if (nav.wakeLock?.request) {
        wakeLockRef.current = await nav.wakeLock.request("screen");
        log("info", "Screen wake-lock acquired");
      }
    } catch (e: any) {
      log("warn", `Wake-lock failed: ${e.message}`);
    }
  }
  function releaseWakeLock() {
    try { wakeLockRef.current?.release?.(); } catch {}
    wakeLockRef.current = null;
  }

  async function tick(silent = false) {
    try {
      const latest = await fetchLatest(settings.drawBase, settings.game);
      if (!latest) {
        if (!silent) log("warn", "No results returned");
        return;
      }
      setLastResult(latest);
      if (latest.period === lastPeriodRef.current) {
        if (!silent) log("info", `Same period \`${latest.period}\` — skipping`);
        return;
      }
      log("ok", `New result: #${latest.number} (${colorOf(latest.number)}, ${sizeOf(latest.number)}) period ${latest.period}`);
      try {
        const data = await postWebhook(settings.webhookUrl, settings.secret, latest.period, latest.number);
        log("ok", `Webhook ✓ ${data?.won === null ? "saved" : data?.won === true ? "WIN" : data?.won === false ? "LOSS" : "ok"}`);
      } catch (e: any) {
        log("err", `Webhook failed: ${e.message}`);
      }
      setLastPeriod(latest.period);
      lastPeriodRef.current = latest.period;
    } catch (e: any) {
      log("err", `Poll error: ${e.message}`);
    }
  }

  // Round duration in seconds based on game choice
  const roundSeconds = (() => {
    const m = settings.game.match(/(\d+)M$/);
    return m ? Number(m[1]) * 60 : 60;
  })();

  useEffect(() => {
    if (!running) return;
    let cancelled = false;
    let timer: any;

    const schedule = () => {
      if (cancelled || !runningRef.current) return;
      const now = new Date();
      const sec = now.getSeconds();
      const ms = now.getMilliseconds();

      let wait: number;
      if (roundSeconds === 60) {
        // Wingo 1-min: poll 5s past each minute
        wait = (sec < 5 ? (5 - sec) : (65 - sec)) * 1000 - ms;
      } else {
        // Longer rounds: poll every minute on the 5s mark — cheap & catches it fast
        wait = (sec < 5 ? (5 - sec) : (65 - sec)) * 1000 - ms;
      }
      setNextTickIn(Math.ceil(wait / 1000));
      timer = setTimeout(async () => {
        await tick();
        schedule();
      }, wait);
    };

    tick().finally(schedule);

    const countdown = setInterval(() => {
      setNextTickIn((n) => (n > 0 ? n - 1 : 0));
    }, 1000);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      clearInterval(countdown);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, settings.drawBase, settings.game, settings.webhookUrl, settings.secret]);

  async function start() {
    if (!settings.webhookUrl || !settings.secret) {
      log("err", "Set webhook URL + secret first");
      return;
    }
    setRunning(true);
    log("ok", `Poller started (${settings.game})`);
    await requestWakeLock();
  }

  function stop() {
    setRunning(false);
    releaseWakeLock();
    log("info", "Poller stopped");
  }

  async function testFetch() {
    log("info", "Test fetch...");
    try {
      const latest = await fetchLatest(settings.drawBase, settings.game);
      if (latest) {
        setLastResult(latest);
        log("ok", `Fetched #${latest.number} (${colorOf(latest.number)}, ${sizeOf(latest.number)}) period ${latest.period}`);
      } else {
        log("warn", "Got empty response from feed");
      }
    } catch (e: any) {
      log("err", `Fetch failed: ${e.message}`);
    }
  }

  async function testWebhook() {
    if (!settings.webhookUrl || !settings.secret) {
      log("err", "Set webhook URL + secret first");
      return;
    }
    log("info", "Test webhook (sends fake number 0)...");
    try {
      const data = await postWebhook(settings.webhookUrl, settings.secret, `test_${Date.now()}`, 0);
      log("ok", `Webhook ✓ ${JSON.stringify(data)}`);
    } catch (e: any) {
      log("err", `Webhook failed: ${e.message}`);
    }
  }

  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === "visible" && running && !wakeLockRef.current) {
        requestWakeLock();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [running]);

  const inputStyle: React.CSSProperties = {
    width: "100%",
    background: "#0d1117",
    border: "1px solid #30363d",
    borderRadius: "8px",
    padding: "10px 12px",
    color: "#e6edf3",
    fontSize: "13px",
    fontFamily: "ui-monospace, monospace",
    boxSizing: "border-box",
  };
  const labelStyle: React.CSSProperties = {
    display: "block",
    fontSize: "12px",
    color: "#8b949e",
    fontWeight: 600,
    letterSpacing: "0.05em",
    textTransform: "uppercase",
    marginBottom: "6px",
  };

  return (
    <div style={{
      minHeight: "100vh",
      background: "#0d1117",
      color: "#e6edf3",
      fontFamily: "system-ui, -apple-system, sans-serif",
      padding: "20px",
    }}>
      <div style={{ maxWidth: "560px", margin: "0 auto" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "20px" }}>
          <span style={{
            display: "inline-block",
            width: "12px",
            height: "12px",
            background: running ? "#3fb950" : "#8b949e",
            borderRadius: "50%",
            boxShadow: running ? "0 0 12px #3fb950" : "none",
          }} />
          <h1 style={{ fontSize: "22px", fontWeight: 700, margin: 0 }}>Tiranga Wingo Poller</h1>
        </div>

        <p style={{ color: "#8b949e", fontSize: "13px", lineHeight: 1.6, marginTop: 0 }}>
          Open this page on a phone with a Tiranga-allowed IP. It pulls the public draw feed
          every round and forwards each new period to your bot. No token needed — the draw
          feed is public.
        </p>

        <div style={{
          background: "#161b22",
          border: "1px solid #30363d",
          borderRadius: "12px",
          padding: "20px",
          marginBottom: "16px",
        }}>
          <div style={{ marginBottom: "14px" }}>
            <label style={labelStyle}>Draw Feed Base</label>
            <input style={inputStyle} value={settings.drawBase} onChange={(e) => update({ drawBase: e.target.value })} disabled={running} />
          </div>

          <div style={{ marginBottom: "14px" }}>
            <label style={labelStyle}>Game</label>
            <select
              style={{ ...inputStyle, fontFamily: "system-ui" }}
              value={settings.game}
              onChange={(e) => update({ game: e.target.value })}
              disabled={running}
            >
              {GAME_OPTIONS.map((g) => (
                <option key={g.value} value={g.value}>{g.label}</option>
              ))}
            </select>
          </div>

          <div style={{ marginBottom: "14px" }}>
            <label style={labelStyle}>Webhook URL</label>
            <input style={inputStyle} value={settings.webhookUrl} onChange={(e) => update({ webhookUrl: e.target.value })} placeholder="https://your-bot.replit.app/api/webhook/result" disabled={running} />
          </div>

          <div style={{ marginBottom: "16px" }}>
            <label style={labelStyle}>Webhook Secret (from Telegram bot)</label>
            <input style={inputStyle} value={settings.secret} onChange={(e) => update({ secret: e.target.value })} disabled={running} />
          </div>

          <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
            {!running ? (
              <button onClick={start} style={{
                flex: 1, minWidth: "140px",
                background: "#238636", border: "none", color: "white",
                padding: "12px", borderRadius: "8px", fontWeight: 600, fontSize: "14px", cursor: "pointer",
              }}>▶ Start Polling</button>
            ) : (
              <button onClick={stop} style={{
                flex: 1, minWidth: "140px",
                background: "#da3633", border: "none", color: "white",
                padding: "12px", borderRadius: "8px", fontWeight: 600, fontSize: "14px", cursor: "pointer",
              }}>■ Stop</button>
            )}
            <button onClick={testFetch} style={{
              background: "#21262d", border: "1px solid #30363d", color: "#e6edf3",
              padding: "12px 14px", borderRadius: "8px", fontWeight: 600, fontSize: "13px", cursor: "pointer",
            }}>Test fetch</button>
            <button onClick={testWebhook} style={{
              background: "#21262d", border: "1px solid #30363d", color: "#e6edf3",
              padding: "12px 14px", borderRadius: "8px", fontWeight: 600, fontSize: "13px", cursor: "pointer",
            }}>Test webhook</button>
          </div>
        </div>

        {(running || lastResult) && (
          <div style={{
            background: "#161b22",
            border: "1px solid #30363d",
            borderRadius: "12px",
            padding: "16px",
            marginBottom: "16px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}>
            <div>
              <div style={{ fontSize: "11px", color: "#8b949e", textTransform: "uppercase", letterSpacing: "0.05em" }}>Next poll in</div>
              <div style={{ fontSize: "24px", fontWeight: 700, color: running ? "#3fb950" : "#484f58" }}>
                {running ? `${nextTickIn}s` : "—"}
              </div>
            </div>
            {lastResult && (
              <div style={{ textAlign: "right" }}>
                <div style={{ fontSize: "11px", color: "#8b949e", textTransform: "uppercase", letterSpacing: "0.05em" }}>Last Result</div>
                <div style={{ fontSize: "20px", fontWeight: 700 }}>
                  #{lastResult.number} <span style={{ fontSize: "12px", color: "#8b949e" }}>({sizeOf(lastResult.number)})</span>
                </div>
                <div style={{ fontSize: "11px", color: "#8b949e", fontFamily: "monospace" }}>{lastResult.period}</div>
              </div>
            )}
          </div>
        )}

        <div style={{
          background: "#161b22",
          border: "1px solid #30363d",
          borderRadius: "12px",
          padding: "16px",
          maxHeight: "360px",
          overflowY: "auto",
        }}>
          <div style={{ fontSize: "12px", color: "#8b949e", fontWeight: 600, letterSpacing: "0.05em", textTransform: "uppercase", marginBottom: "10px" }}>
            Activity Log
          </div>
          {logs.length === 0 ? (
            <div style={{ color: "#484f58", fontSize: "13px" }}>Nothing yet. Hit Test fetch first.</div>
          ) : (
            <div style={{ fontFamily: "ui-monospace, monospace", fontSize: "12px", lineHeight: 1.6 }}>
              {logs.map((l, i) => (
                <div key={i} style={{ display: "flex", gap: "8px" }}>
                  <span style={{ color: "#484f58" }}>{l.ts}</span>
                  <span style={{
                    color:
                      l.kind === "ok" ? "#3fb950" :
                      l.kind === "err" ? "#f85149" :
                      l.kind === "warn" ? "#d29922" : "#8b949e",
                  }}>
                    {l.kind === "ok" ? "✓" : l.kind === "err" ? "✗" : l.kind === "warn" ? "!" : "·"}
                  </span>
                  <span style={{ color: "#c9d1d9", flex: 1 }}>{l.msg}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
