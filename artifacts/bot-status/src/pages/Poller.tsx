import { useEffect, useRef, useState } from "react";

type LogEntry = {
  ts: string;
  kind: "info" | "ok" | "warn" | "err";
  msg: string;
};

type Settings = {
  apiBase: string;
  bearer: string;
  webhookUrl: string;
  secret: string;
  typeId: number;
};

const STORAGE_KEY = "wingoPollerSettings_v1";

const DEFAULTS: Settings = {
  apiBase: "https://api.ar-lottery01.com",
  bearer: "",
  webhookUrl: "",
  secret: "",
  typeId: 1,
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
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {}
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

async function fetchLatest(apiBase: string, bearer: string, typeId: number): Promise<{ period: string; number: number } | null> {
  const url = apiBase.replace(/\/$/, "") + "/api/webapi/GetNoaverageEmerdList";
  const body = { pageSize: 10, pageNo: 1, typeId, language: 0 };
  const headers: Record<string, string> = {
    "Content-Type": "application/json;charset=UTF-8",
    Accept: "application/json, text/plain, */*",
  };
  if (bearer) headers["Authorization"] = `Bearer ${bearer}`;

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`API HTTP ${res.status}`);
  const data: any = await res.json();
  const list: any[] = data?.data?.list ?? data?.data?.data ?? data?.list ?? [];
  if (!Array.isArray(list) || list.length === 0) return null;
  const item = list[0];
  const period = String(item.issueNumber ?? item.period ?? item.issue ?? "");
  const num = parseInt(String(item.number ?? item.num ?? item.openCode ?? ""), 10);
  if (!period || isNaN(num)) return null;
  return { period, number: num };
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

  // Wake lock to keep screen on while polling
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

  async function tick() {
    if (!runningRef.current) return;
    try {
      const latest = await fetchLatest(settings.apiBase, settings.bearer, settings.typeId);
      if (!latest) {
        log("warn", "No results returned by API");
        return;
      }
      setLastResult(latest);
      if (latest.period === lastPeriodRef.current) {
        log("info", `Same period \`${latest.period}\` — skipping`);
        return;
      }
      log("ok", `New result: #${latest.number} (${colorOf(latest.number)}, ${sizeOf(latest.number)}) period ${latest.period}`);
      try {
        const data = await postWebhook(settings.webhookUrl, settings.secret, latest.period, latest.number);
        log("ok", `Webhook ✓ ${data?.won === null ? "saved" : data?.won ? "WIN" : "LOSS"}`);
      } catch (e: any) {
        log("err", `Webhook failed: ${e.message}`);
      }
      setLastPeriod(latest.period);
    } catch (e: any) {
      log("err", `Poll error: ${e.message}`);
    }
  }

  // Polling loop — aligned to minute boundaries
  useEffect(() => {
    if (!running) return;
    let cancelled = false;
    let timer: any;

    const schedule = () => {
      if (cancelled || !runningRef.current) return;
      const now = Date.now();
      // run at 5s past each minute (after the round closes)
      const sec = new Date(now).getSeconds();
      const ms = new Date(now).getMilliseconds();
      let wait;
      if (sec < 5) {
        wait = (5 - sec) * 1000 - ms;
      } else {
        wait = (65 - sec) * 1000 - ms;
      }
      setNextTickIn(Math.ceil(wait / 1000));
      timer = setTimeout(async () => {
        await tick();
        schedule();
      }, wait);
    };

    // Initial immediate fetch
    tick().finally(schedule);

    // Countdown ticker
    const countdown = setInterval(() => {
      setNextTickIn((n) => (n > 0 ? n - 1 : 0));
    }, 1000);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      clearInterval(countdown);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, settings.apiBase, settings.bearer, settings.webhookUrl, settings.secret, settings.typeId]);

  async function start() {
    if (!settings.apiBase || !settings.bearer) {
      log("err", "Set API base + bearer token first");
      return;
    }
    if (!settings.webhookUrl || !settings.secret) {
      log("err", "Set webhook URL + secret first");
      return;
    }
    setRunning(true);
    log("ok", "Poller started");
    await requestWakeLock();
  }

  function stop() {
    setRunning(false);
    releaseWakeLock();
    log("info", "Poller stopped");
  }

  // Re-acquire wake lock when tab becomes visible again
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
          <h1 style={{ fontSize: "22px", fontWeight: 700, margin: 0 }}>Tiranga Wingo 1-Min Poller</h1>
        </div>

        <p style={{ color: "#8b949e", fontSize: "13px", lineHeight: 1.6, marginTop: 0 }}>
          Open this page on your phone (any device with a working Tiranga IP). It calls the
          Tiranga API every minute using your token and forwards each result to your bot.
          Keep the tab open.
        </p>

        <div style={{
          background: "#161b22",
          border: "1px solid #30363d",
          borderRadius: "12px",
          padding: "20px",
          marginBottom: "16px",
        }}>
          <div style={{ marginBottom: "14px" }}>
            <label style={labelStyle}>API Base URL</label>
            <input style={inputStyle} value={settings.apiBase} onChange={(e) => update({ apiBase: e.target.value })} disabled={running} />
          </div>

          <div style={{ marginBottom: "14px" }}>
            <label style={labelStyle}>Bearer Token (userInfo.sign)</label>
            <input style={inputStyle} value={settings.bearer} onChange={(e) => update({ bearer: e.target.value })} placeholder="1268D5E965DFEE..." disabled={running} />
          </div>

          <div style={{ marginBottom: "14px" }}>
            <label style={labelStyle}>Game Type ID (1 = Wingo 1-min)</label>
            <input style={inputStyle} type="number" value={settings.typeId} onChange={(e) => update({ typeId: Number(e.target.value) || 1 })} disabled={running} />
          </div>

          <div style={{ marginBottom: "14px" }}>
            <label style={labelStyle}>Webhook URL</label>
            <input style={inputStyle} value={settings.webhookUrl} onChange={(e) => update({ webhookUrl: e.target.value })} placeholder="https://your-bot.replit.app/api/webhook/result" disabled={running} />
          </div>

          <div style={{ marginBottom: "16px" }}>
            <label style={labelStyle}>Webhook Secret (from /webhook in Telegram bot)</label>
            <input style={inputStyle} value={settings.secret} onChange={(e) => update({ secret: e.target.value })} disabled={running} />
          </div>

          <div style={{ display: "flex", gap: "10px" }}>
            {!running ? (
              <button onClick={start} style={{
                flex: 1,
                background: "#238636",
                border: "none",
                color: "white",
                padding: "12px",
                borderRadius: "8px",
                fontWeight: 600,
                fontSize: "14px",
                cursor: "pointer",
              }}>▶ Start Polling</button>
            ) : (
              <button onClick={stop} style={{
                flex: 1,
                background: "#da3633",
                border: "none",
                color: "white",
                padding: "12px",
                borderRadius: "8px",
                fontWeight: 600,
                fontSize: "14px",
                cursor: "pointer",
              }}>■ Stop</button>
            )}
          </div>
        </div>

        {running && (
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
              <div style={{ fontSize: "24px", fontWeight: 700, color: "#3fb950" }}>{nextTickIn}s</div>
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
            <div style={{ color: "#484f58", fontSize: "13px" }}>Nothing yet. Hit Start.</div>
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
