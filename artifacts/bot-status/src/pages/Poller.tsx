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
  autoStart: boolean;
};

const STORAGE_KEY = "wingoPollerSettings_v3";
const SEEN_KEY = "wingoPollerLastPeriod_v1";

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
  autoStart: false,
};

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULTS;
    return { ...DEFAULTS, ...JSON.parse(raw) };
  } catch { return DEFAULTS; }
}
function saveSettings(s: Settings) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); } catch {}
}
function loadSeen(): string | null {
  try { return localStorage.getItem(SEEN_KEY); } catch { return null; }
}
function saveSeen(p: string) {
  try { localStorage.setItem(SEEN_KEY, p); } catch {}
}

// Read URL params from the Telegram one-tap link: ?w=&s=&g=
function paramsFromUrl(): Partial<Settings> {
  const out: Partial<Settings> = {};
  try {
    const q = new URLSearchParams(window.location.search);
    const w = q.get("w"); if (w) out.webhookUrl = w;
    const s = q.get("s"); if (s) out.secret = s;
    const g = q.get("g"); if (g) out.game = g;
    if (q.get("autostart") === "1") out.autoStart = true;
  } catch {}
  return out;
}

function nowStr() { return new Date().toLocaleTimeString(); }
function colorOf(num: number): string {
  if (num === 0) return "Red+Violet";
  if (num === 5) return "Green+Violet";
  return num % 2 === 0 ? "Red" : "Green";
}
function sizeOf(num: number): string { return num >= 5 ? "Big" : "Small"; }

function extractList(data: any): { period: string; number: number }[] {
  const candidates: any[] = [
    Array.isArray(data?.list) ? data.list : null,
    Array.isArray(data?.data?.list) ? data.data.list : null,
    Array.isArray(data) ? data : null,
  ];
  let arr: any[] = [];
  for (const c of candidates) { if (c) { arr = c; break; } }
  if (arr.length === 0) {
    const single =
      data?.current ?? data?.data?.current ??
      (data && typeof data === "object" ? data : null);
    if (single) arr = [single];
  }
  const out: { period: string; number: number }[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const period = String(
      item.issueNumber ?? item.issue ?? item.period ?? item.periodNum ?? item.no ?? item.id ?? ""
    );
    const numRaw =
      item.number ?? item.num ?? item.openCode ?? item.result ??
      item.winNumber ?? item.premium ?? item.win;
    const number = parseInt(String(numRaw), 10);
    if (period && !isNaN(number) && number >= 0 && number <= 9) {
      out.push({ period, number });
    }
  }
  return out;
}

async function fetchHistory(drawBase: string, game: string): Promise<{ period: string; number: number }[]> {
  const ts = Date.now();
  const urls = [
    `${drawBase.replace(/\/$/, "")}/WinGo/${game}/GetHistoryIssuePage.json?ts=${ts}`,
    `${drawBase.replace(/\/$/, "")}/WinGo/${game}.json?ts=${ts}`,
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
      const list = extractList(data);
      if (list.length > 0) return list;
      lastErr = new Error("Empty payload");
    } catch (e: any) { lastErr = e; }
  }
  if (lastErr) throw lastErr;
  return [];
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

// ── Background-survival: silent audio loop keeps the tab alive on mobile ─────
function startSilentAudio(): () => void {
  try {
    const AC: any = (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!AC) return () => {};
    const ctx = new AC();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    gain.gain.value = 0.0001; // effectively silent
    osc.frequency.value = 1;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    return () => {
      try { osc.stop(); } catch {}
      try { ctx.close(); } catch {}
    };
  } catch { return () => {}; }
}

export default function PollerPage() {
  const [settings, setSettings] = useState<Settings>(() => {
    const merged = { ...loadSettings(), ...paramsFromUrl() };
    saveSettings(merged);
    return merged;
  });
  const [running, setRunning] = useState(false);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [lastPeriod, setLastPeriod] = useState<string | null>(() => loadSeen());
  const [lastResult, setLastResult] = useState<{ number: number; period: string } | null>(null);
  const [nextTickIn, setNextTickIn] = useState<number>(0);
  const [pollCount, setPollCount] = useState(0);
  const [forwardCount, setForwardCount] = useState(0);

  const wakeLockRef = useRef<any>(null);
  const audioStopRef = useRef<(() => void) | null>(null);
  const runningRef = useRef(false);
  const lastPeriodRef = useRef<string | null>(lastPeriod);

  useEffect(() => { runningRef.current = running; }, [running]);
  useEffect(() => {
    lastPeriodRef.current = lastPeriod;
    if (lastPeriod) saveSeen(lastPeriod);
  }, [lastPeriod]);

  const log = (kind: LogEntry["kind"], msg: string) => {
    setLogs((prev) => [{ ts: nowStr(), kind, msg }, ...prev].slice(0, 250));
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
        wakeLockRef.current?.addEventListener?.("release", () => {
          wakeLockRef.current = null;
        });
      }
    } catch {}
  }
  function releaseWakeLock() {
    try { wakeLockRef.current?.release?.(); } catch {}
    wakeLockRef.current = null;
  }

  async function tick() {
    setPollCount((n) => n + 1);
    try {
      const list = await fetchHistory(settings.drawBase, settings.game);
      if (list.length === 0) { log("warn", "No results returned"); return; }

      // Newest first. Find unseen ones since lastPeriod and forward in chronological order.
      setLastResult(list[0]!);

      const seen = lastPeriodRef.current;
      let unseen = list;
      if (seen) {
        const idx = list.findIndex((r) => r.period === seen);
        unseen = idx === -1 ? list : list.slice(0, idx);
      } else {
        // First-ever run: only forward the very latest, don't spam old history
        unseen = list.slice(0, 1);
      }

      if (unseen.length === 0) return;

      if (unseen.length > 1) {
        log("info", `Catching up ${unseen.length} missed periods…`);
      }

      // Forward oldest → newest so the bot processes them in order
      for (const r of [...unseen].reverse()) {
        log("ok", `New: #${r.number} (${colorOf(r.number)}, ${sizeOf(r.number)}) period ${r.period}`);
        try {
          const data = await postWebhook(settings.webhookUrl, settings.secret, r.period, r.number);
          setForwardCount((n) => n + 1);
          const verdict = data?.won === null ? "saved" : data?.won === true ? "WIN ✓" : data?.won === false ? "loss" : "ok";
          log("ok", `Webhook → ${verdict}`);
        } catch (e: any) {
          log("err", `Webhook failed: ${e.message}`);
          // bail out so we don't lose order
          return;
        }
        setLastPeriod(r.period);
        lastPeriodRef.current = r.period;
      }
    } catch (e: any) {
      log("err", `Poll error: ${e.message}`);
    }
  }

  useEffect(() => {
    if (!running) return;
    let cancelled = false;
    let timer: any;

    const schedule = () => {
      if (cancelled || !runningRef.current) return;
      const now = new Date();
      const sec = now.getSeconds();
      const ms = now.getMilliseconds();
      // poll 5s past each minute — gives the API time to publish the round
      const wait = (sec < 5 ? (5 - sec) : (65 - sec)) * 1000 - ms;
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
    audioStopRef.current = startSilentAudio();
    await requestWakeLock();
    // Register service worker so phone can install as PWA
    try {
      if ("serviceWorker" in navigator) {
        await navigator.serviceWorker.register("/poller-sw.js");
      }
    } catch {}
    // Ask for notification permission so we can buzz on errors
    try {
      if ("Notification" in window && Notification.permission === "default") {
        Notification.requestPermission().catch(() => {});
      }
    } catch {}
  }

  function stop() {
    setRunning(false);
    releaseWakeLock();
    try { audioStopRef.current?.(); } catch {}
    audioStopRef.current = null;
    log("info", "Poller stopped");
  }

  async function testFetch() {
    log("info", "Test fetch...");
    try {
      const list = await fetchHistory(settings.drawBase, settings.game);
      if (list.length > 0) {
        const latest = list[0]!;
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
    log("info", "Test webhook (fake number 0)...");
    try {
      const data = await postWebhook(settings.webhookUrl, settings.secret, `test_${Date.now()}`, 0);
      log("ok", `Webhook → ${JSON.stringify(data)}`);
    } catch (e: any) {
      log("err", `Webhook failed: ${e.message}`);
    }
  }

  // Re-acquire wake lock + immediately catch up after returning to foreground
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState !== "visible") return;
      if (!runningRef.current) return;
      if (!wakeLockRef.current) requestWakeLock();
      // Catch up missed rounds while screen was off
      tick();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.drawBase, settings.game, settings.webhookUrl, settings.secret]);

  // Auto-start when ?autostart=1 is in the URL and config is present
  useEffect(() => {
    if (settings.autoStart && settings.webhookUrl && settings.secret && !running) {
      start();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
            display: "inline-block", width: "12px", height: "12px",
            background: running ? "#3fb950" : "#8b949e",
            borderRadius: "50%",
            boxShadow: running ? "0 0 12px #3fb950" : "none",
          }} />
          <h1 style={{ fontSize: "22px", fontWeight: 700, margin: 0 }}>Tiranga Wingo Poller</h1>
        </div>

        <p style={{ color: "#8b949e", fontSize: "13px", lineHeight: 1.6, marginTop: 0 }}>
          Polls the public Tiranga draw feed every minute and sends new periods to your bot.
          Add to home screen for the longest background life.
        </p>

        <div style={{
          background: "#161b22", border: "1px solid #30363d",
          borderRadius: "12px", padding: "20px", marginBottom: "16px",
        }}>
          <div style={{ marginBottom: "14px" }}>
            <label style={labelStyle}>Draw Feed Base</label>
            <input style={inputStyle} value={settings.drawBase}
              onChange={(e) => update({ drawBase: e.target.value })} disabled={running} />
          </div>

          <div style={{ marginBottom: "14px" }}>
            <label style={labelStyle}>Game</label>
            <select style={{ ...inputStyle, fontFamily: "system-ui" }}
              value={settings.game}
              onChange={(e) => update({ game: e.target.value })} disabled={running}>
              {GAME_OPTIONS.map((g) => <option key={g.value} value={g.value}>{g.label}</option>)}
            </select>
          </div>

          <div style={{ marginBottom: "14px" }}>
            <label style={labelStyle}>Webhook URL</label>
            <input style={inputStyle} value={settings.webhookUrl}
              onChange={(e) => update({ webhookUrl: e.target.value })}
              placeholder="https://your-bot.replit.app/api/webhook/result" disabled={running} />
          </div>

          <div style={{ marginBottom: "16px" }}>
            <label style={labelStyle}>Webhook Secret</label>
            <input style={inputStyle} value={settings.secret}
              onChange={(e) => update({ secret: e.target.value })} disabled={running} />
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
            background: "#161b22", border: "1px solid #30363d",
            borderRadius: "12px", padding: "16px", marginBottom: "16px",
            display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px",
          }}>
            <div>
              <div style={{ fontSize: "11px", color: "#8b949e", textTransform: "uppercase", letterSpacing: "0.05em" }}>Next poll</div>
              <div style={{ fontSize: "22px", fontWeight: 700, color: running ? "#3fb950" : "#484f58" }}>
                {running ? `${nextTickIn}s` : "—"}
              </div>
              <div style={{ fontSize: "11px", color: "#8b949e", marginTop: "6px" }}>
                {pollCount} polls · {forwardCount} sent
              </div>
            </div>
            {lastResult && (
              <div style={{ textAlign: "right" }}>
                <div style={{ fontSize: "11px", color: "#8b949e", textTransform: "uppercase", letterSpacing: "0.05em" }}>Last Result</div>
                <div style={{ fontSize: "22px", fontWeight: 700 }}>
                  #{lastResult.number} <span style={{ fontSize: "12px", color: "#8b949e" }}>({sizeOf(lastResult.number)})</span>
                </div>
                <div style={{ fontSize: "11px", color: "#8b949e", fontFamily: "monospace" }}>{lastResult.period}</div>
              </div>
            )}
          </div>
        )}

        <div style={{
          background: "#161b22", border: "1px solid #30363d",
          borderRadius: "12px", padding: "16px",
          maxHeight: "360px", overflowY: "auto",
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
                  <span style={{ color: "#c9d1d9", flex: 1, wordBreak: "break-word" }}>{l.msg}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <p style={{ color: "#484f58", fontSize: "11px", textAlign: "center", marginTop: "16px", lineHeight: 1.6 }}>
          Browser tab must stay open. For phone-off 24/7, use Termux Bridge.
        </p>
      </div>
    </div>
  );
}
