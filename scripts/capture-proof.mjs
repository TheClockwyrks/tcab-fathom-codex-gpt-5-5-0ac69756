import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve("dist");
const proof = path.resolve("proof");
const videoTmp = path.join(proof, ".video");
const base = "/sub/path/";

fs.mkdirSync(proof, { recursive: true });
fs.rmSync(videoTmp, { recursive: true, force: true });
fs.mkdirSync(videoTmp, { recursive: true });

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!url.pathname.startsWith(base)) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  const rel = url.pathname.slice(base.length) || "index.html";
  const file = path.join(root, rel);
  if (!file.startsWith(root)) {
    res.writeHead(403);
    res.end("forbidden");
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end(`missing ${rel}`);
      return;
    }
    const ext = path.extname(file);
    const types = {
      ".html": "text/html",
      ".js": "text/javascript",
      ".css": "text/css",
      ".png": "image/png"
    };
    res.writeHead(200, { "content-type": types[ext] ?? "application/octet-stream" });
    res.end(data);
  });
});

function listen(port) {
  return new Promise((resolve) => server.listen(port, resolve));
}

async function openPage(browser, recordVideo = false) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1,
    ...(recordVideo ? { recordVideo: { dir: videoTmp, size: { width: 1280, height: 720 } } } : {})
  });
  const page = await context.newPage();
  const errors = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", (r) => {
    if (r.status() >= 400) errors.push(`${r.status()} ${r.url()}`);
  });
  await page.goto("http://localhost:8080/sub/path/", { waitUntil: "networkidle" });
  await page.waitForFunction(() => Boolean(window.__fathom));
  return { page, context, errors };
}

function setupGame() {
  return (o) => {
    const g = window.__fathom.state;
    const center = (c, r) => ({ x: 64 + c * 32 + 16, y: 80 + r * 32 + 16 });
    g.newGame();
    g.screen = "play";
    g.countdown = 0;
    g.score = o.score ?? 320;
    g.depth = o.depth ?? 1;
    g.lives = o.lives ?? 3;
    g.brightness = o.brightness ?? 0.72;
    g.holdGlow = 1;
    Object.assign(g.player, { ...center(o.pc ?? 13, o.pr ?? 16), dir: "right", desired: "right" });
    for (const p of g.predators) {
      p.released = true;
      p.mode = "wander";
      p.releaseAt = 0;
      p.mark = 0;
    }
    const lantern = g.predators.find((p) => p.kind === "lantern");
    Object.assign(lantern, { ...center(9, 16), dir: "right", desired: "right", mode: "chase", mark: 1.5, fix: { c: 13, r: 16 } });
    const gloam = g.predators.find((p) => p.kind === "gloam");
    Object.assign(gloam, { ...center(10, 14), dir: "down", desired: "down", mode: "wander", mark: 1.5 });
    const flare = g.predators.find((p) => p.kind === "flare");
    Object.assign(flare, { ...center(22, 12), dir: "left", desired: "left", mode: "wander", flareTimer: 1.5 });
    g.drifters = [{ ...center(21, 16), dir: "left", desired: "left", speed: 64, eaten: false }];
    g.firePlayerSonar();
    Object.assign(g, o.extra ?? {});
  };
}

async function assertClean(errors, label) {
  if (errors.length) throw new Error(`${label} had browser errors:\n${errors.join("\n")}`);
}

await listen(8080);
const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });

try {
  {
    const { page, context, errors } = await openPage(browser);
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(proof, "title.png") });
    await context.close();
    await assertClean(errors, "title");
  }

  {
    const { page, context, errors } = await openPage(browser);
    await page.evaluate(setupGame(), {});
    await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(900);
    await page.screenshot({ path: path.join(proof, "gameplay.png") });
    await context.close();
    await assertClean(errors, "gameplay");
  }

  {
    const { page, context, errors } = await openPage(browser);
    await page.evaluate(() => {
      const g = window.__fathom.state;
      g.newGame();
      g.screen = "gameover";
      g.score = 2460;
      g.depth = 3;
      g.lives = 0;
    });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(proof, "game-over.png") });
    await context.close();
    await assertClean(errors, "game-over");
  }

  {
    const { page, context, errors } = await openPage(browser, true);
    await page.evaluate(setupGame(), { pc: 5, pr: 16, brightness: 0.35 });
    await page.keyboard.press("Space");
    await page.waitForTimeout(4200);
    const video = page.video();
    await context.close();
    fs.copyFileSync(await video.path(), path.join(proof, "sonar.webm"));
    await assertClean(errors, "sonar");
  }

  {
    const { page, context, errors } = await openPage(browser, true);
    await page.evaluate(() => {
      const g = window.__fathom.state;
      const center = (c, r) => ({ x: 64 + c * 32 + 16, y: 80 + r * 32 + 16 });
      g.newGame();
      g.screen = "play";
      g.countdown = 0;
      g.brightness = 1;
      g.holdGlow = 1;
      Object.assign(g.player, { ...center(15, 16), dir: "right", desired: "right" });
      const lantern = g.predators.find((p) => p.kind === "lantern");
      Object.assign(lantern, { ...center(11, 16), released: true, mode: "chase", dir: "right", desired: "right", fix: { c: 15, r: 16 }, mark: 1.5, releaseAt: 0 });
      for (const p of g.predators.filter((p) => p.kind !== "lantern")) p.releaseAt = 99;
    });
    await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(1700);
    await page.keyboard.press("Shift");
    await page.keyboard.press("ArrowUp");
    await page.waitForTimeout(3400);
    const video = page.video();
    await context.close();
    fs.copyFileSync(await video.path(), path.join(proof, "hunt.webm"));
    await assertClean(errors, "hunt");
  }
} finally {
  await browser.close();
  server.close();
}
