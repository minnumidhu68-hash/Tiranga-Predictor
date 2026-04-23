import { Router } from "express";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";

const router = Router();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function findBridgeScript(): string | null {
  const candidates = [
    // Built server: dist/index.mjs → dist/../bridge/wingo_bridge.py
    path.resolve(__dirname, "../bridge/wingo_bridge.py"),
    // Running from src/: src/../bridge/wingo_bridge.py
    path.resolve(__dirname, "../../bridge/wingo_bridge.py"),
    // CWD-relative (dev server running from artifact root)
    path.resolve(process.cwd(), "bridge/wingo_bridge.py"),
    // One level up from CWD
    path.resolve(process.cwd(), "../bridge/wingo_bridge.py"),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

router.get("/download/bridge", (_req, res) => {
  const scriptPath = findBridgeScript();

  if (!scriptPath) {
    res.status(404).json({ error: "Script not found" });
    return;
  }

  const content = fs.readFileSync(scriptPath, "utf-8");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="wingo_bridge.py"');
  res.send(content);
});

router.get("/download/extension", (_req, res) => {
  res.status(404).json({ error: "Extension download not available in this version. Use the Termux bridge instead." });
});

export default router;
