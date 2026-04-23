import { Link } from "wouter";

export default function HomePage() {
  return (
    <div style={{
      minHeight: "100vh",
      background: "#0d1117",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      fontFamily: "system-ui, -apple-system, sans-serif",
      color: "#e6edf3",
      padding: "20px",
    }}>
      <div style={{
        background: "#161b22",
        border: "1px solid #30363d",
        borderRadius: "16px",
        padding: "48px 40px",
        maxWidth: "440px",
        width: "100%",
        textAlign: "center",
      }}>
        <div style={{ fontSize: "48px", marginBottom: "12px" }}>🤖</div>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", marginBottom: "16px" }}>
          <span style={{ display: "inline-block", width: "10px", height: "10px", background: "#3fb950", borderRadius: "50%" }} />
          <span style={{ color: "#3fb950", fontWeight: 600, fontSize: "14px" }}>Bot Online</span>
        </div>

        <h1 style={{ fontSize: "24px", fontWeight: 700, margin: "0 0 12px" }}>Wingo Prediction Bot</h1>

        <p style={{ color: "#8b949e", fontSize: "14px", lineHeight: 1.7, margin: "0 0 24px" }}>
          Analysing Wingo 1-Min patterns in real time.<br />
          Open Telegram to get your predictions.
        </p>

        <Link href="/poller" style={{
          display: "inline-block",
          background: "#238636",
          color: "white",
          textDecoration: "none",
          padding: "12px 24px",
          borderRadius: "8px",
          fontWeight: 600,
          fontSize: "14px",
          marginBottom: "24px",
        }}>
          📡 Open Tiranga Poller
        </Link>

        <div style={{
          background: "#0d1117",
          border: "1px solid #30363d",
          borderRadius: "10px",
          padding: "16px",
          marginBottom: "16px",
          textAlign: "left",
        }}>
          <div style={{ fontSize: "12px", color: "#8b949e", marginBottom: "8px", fontWeight: 600, letterSpacing: "0.05em", textTransform: "uppercase" }}>Strategy</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px 16px", fontSize: "13px", color: "#c9d1d9" }}>
            <span>🔄 Alternating</span>
            <span>📈 Streak</span>
            <span>👥 Pair (BBSS)</span>
            <span>🔺 Triple (BBBSSS)</span>
          </div>
        </div>

        <div style={{
          background: "#0d1117",
          border: "1px solid #30363d",
          borderRadius: "10px",
          padding: "16px",
          marginBottom: "24px",
          textAlign: "left",
        }}>
          <div style={{ fontSize: "12px", color: "#8b949e", marginBottom: "8px", fontWeight: 600, letterSpacing: "0.05em", textTransform: "uppercase" }}>Martingale Recovery</div>
          <div style={{ display: "flex", gap: "8px", justifyContent: "center", flexWrap: "wrap" }}>
            {["L1 ₹3", "L2 ₹11", "L3 ₹25", "L4 ₹61"].map((label, i) => (
              <span key={i} style={{
                background: "#161b22",
                border: "1px solid #30363d",
                borderRadius: "6px",
                padding: "4px 12px",
                fontSize: "13px",
                color: "#c9d1d9",
              }}>{label}</span>
            ))}
          </div>
        </div>

        <p style={{ color: "#484f58", fontSize: "12px", margin: 0 }}>Running 24/7 on Replit</p>
      </div>
    </div>
  );
}
