import "./style.css";

const STAGE_W = 1280;
const STAGE_H = 720;
const TILE = 32;
const COLS = 36;
const ROWS = 18;
const OX = 64;
const OY = 80;
const STEP = 1 / 120;

const colors = {
  fog: "#03060c",
  floor: "#0a1422",
  wall: "#16293d",
  rim: "#24506b",
  player: "#46f0e0",
  plankton: "#b8f5c8",
  sonar: "#5ef2ff",
  lantern: "#ffd166",
  gloam: "#c46bff",
  flare: "#ff7a59",
  ink: "#0b0a1f",
  text: "#e6edf3",
  dim: "#8a94a6",
  orange: "#ff9a3d"
};

type Dir = "up" | "down" | "left" | "right" | "none";
type Screen = "title" | "how" | "countdown" | "play" | "pause" | "clear" | "gameover";
type PredatorKind = "lantern" | "gloam" | "flare";
type Mode = "wander" | "chase" | "search" | "den";

interface TilePos {
  c: number;
  r: number;
}

interface Mover {
  x: number;
  y: number;
  dir: Dir;
  desired: Dir;
  speed: number;
}

interface Predator extends Mover {
  kind: PredatorKind;
  mode: Mode;
  released: boolean;
  releaseAt: number;
  fix: TilePos;
  linger: number;
  mark: number;
  alert: number;
  pingTimer: number;
  lastPing: number;
  searchTimer: number;
  cornerSlow: number;
  flareTimer: number;
  flarePhase: number;
  flareAge: number;
}

interface Drifter extends Mover {
  eaten: boolean;
}

interface Pulse {
  origin: TilePos;
  tiles: Map<string, { dist: number; from: Dir }>;
  age: number;
  color: string;
  maxDist: number;
  source: "player" | "gloam";
  owner?: Predator;
  reveal: boolean;
  orange?: boolean;
}

interface Ink {
  x: number;
  y: number;
  age: number;
}

interface Alert {
  x: number;
  y: number;
  age: number;
  color: string;
}

const canvas = document.querySelector<HTMLCanvasElement>("#game");
if (!canvas) throw new Error("Missing canvas");
const context = canvas.getContext("2d");
if (!context) throw new Error("Canvas 2D is unavailable");
const ctx: CanvasRenderingContext2D = context;
ctx.imageSmoothingEnabled = false;

const modules = import.meta.glob("../assets/**/*.png", { eager: true, query: "?url", import: "default" }) as Record<string, string>;
const images = new Map<string, HTMLImageElement>();

function asset(folder: string, frame: number): HTMLImageElement {
  const key = `../assets/${folder}/${frame}.png`;
  const url = modules[key];
  if (!url) throw new Error(`Missing asset ${key}`);
  let img = images.get(key);
  if (!img) {
    img = new Image();
    img.src = url;
    images.set(key, img);
  }
  return img;
}

const dirs: Record<Exclude<Dir, "none">, { dc: number; dr: number; x: number; y: number; opposite: Dir }> = {
  up: { dc: 0, dr: -1, x: 0, y: -1, opposite: "down" },
  down: { dc: 0, dr: 1, x: 0, y: 1, opposite: "up" },
  left: { dc: -1, dr: 0, x: -1, y: 0, opposite: "right" },
  right: { dc: 1, dr: 0, x: 1, y: 0, opposite: "left" }
};
const dirList: Exclude<Dir, "none">[] = ["up", "right", "down", "left"];

const gate = { c: 17, r: 6 };
const denTiles = new Set<string>();
for (let r = 7; r <= 9; r++) for (let c = 15; c <= 20; c++) denTiles.add(key(c, r));

function key(c: number, r: number) {
  return `${c},${r}`;
}

function center(c: number, r: number) {
  return { x: OX + c * TILE + TILE / 2, y: OY + r * TILE + TILE / 2 };
}

function tileAt(x: number, y: number): TilePos {
  return {
    c: Math.max(0, Math.min(COLS - 1, Math.floor((x - OX) / TILE))),
    r: Math.max(0, Math.min(ROWS - 1, Math.floor((y - OY) / TILE)))
  };
}

function isCenter(m: Mover, eps = 1.25) {
  const t = tileAt(m.x, m.y);
  const p = center(t.c, t.r);
  return Math.abs(m.x - p.x) < eps && Math.abs(m.y - p.y) < eps;
}

function snap(m: Mover) {
  const t = tileAt(m.x, m.y);
  const p = center(t.c, t.r);
  m.x = p.x;
  m.y = p.y;
}

class AudioBus {
  ctx?: AudioContext;
  muted = false;

  unlock() {
    if (!this.ctx) {
      const Ctor = window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (Ctor) this.ctx = new Ctor();
    }
    void this.ctx?.resume();
  }

  tone(freq: number, dur: number, type: OscillatorType, gain = 0.05) {
    if (this.muted || !this.ctx) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(gain, now + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    osc.connect(g).connect(this.ctx.destination);
    osc.start(now);
    osc.stop(now + dur + 0.02);
  }

  eat() { this.tone(660, 0.08, "triangle", 0.04); }
  sonar() { this.tone(280, 0.18, "sine", 0.06); }
  ink() { this.tone(90, 0.16, "sawtooth", 0.035); }
  alert() { this.tone(880, 0.22, "square", 0.045); }
  caught() { this.tone(70, 0.45, "sawtooth", 0.07); }
  descend() { this.tone(180, 0.35, "triangle", 0.055); }
}

class Game {
  wall: boolean[][] = [];
  remembered: boolean[][] = [];
  lit: boolean[][] = [];
  plankton = new Set<string>();
  player: Mover = { ...center(17, 16), dir: "left", desired: "left", speed: 128 };
  predators: Predator[] = [];
  drifters: Drifter[] = [];
  pulses: Pulse[] = [];
  inks: Ink[] = [];
  alerts: Alert[] = [];
  screen: Screen = "title";
  menu = 0;
  pauseMenu = 0;
  gameOverMenu = 0;
  score = 0;
  lives = 3;
  depth = 1;
  brightness = 0;
  holdGlow = 0;
  sonarCd = 0;
  inkCd = 0;
  countdown = 2.4;
  clearTimer = 0;
  spawnDrifter = 12;
  time = 0;
  accumulator = 0;
  last = performance.now();
  keys = new Set<string>();
  audio = new AudioBus();
  started = false;

  constructor() {
    this.buildMaze();
    this.resetTrench(true);
    this.screen = "title";
    window.addEventListener("keydown", (e) => this.onKey(e));
    window.addEventListener("keyup", (e) => this.keys.delete(e.code));
    (window as typeof window & { __fathom?: unknown }).__fathom = {
      start: () => this.newGame(),
      gameOver: () => { this.screen = "gameover"; this.score = Math.max(this.score, 1240); },
      ping: () => this.firePlayerSonar(),
      ink: () => this.dropInk(),
      state: this
    };
    requestAnimationFrame((t) => this.frame(t));
  }

  buildMaze() {
    this.wall = Array.from({ length: ROWS }, () => Array.from({ length: COLS }, () => true));
    const openRows = [1, 3, 5, 7, 10, 12, 14, 16];
    const openCols = [1, 5, 9, 13, 17, 18, 22, 26, 30, 34];
    for (const r of openRows) for (let c = 1; c < COLS - 1; c++) this.wall[r][c] = false;
    for (const c of openCols) for (let r = 1; r < ROWS - 1; r++) this.wall[r][c] = false;
    this.wall[12][0] = false;
    this.wall[12][COLS - 1] = false;
    for (let r = 7; r <= 9; r++) for (let c = 15; c <= 20; c++) this.wall[r][c] = false;
    this.wall[gate.r][gate.c] = false;
    this.wall[6][18] = true;
    this.wall[10][16] = false;
    this.wall[10][19] = false;
  }

  resetVisibility() {
    this.remembered = Array.from({ length: ROWS }, () => Array.from({ length: COLS }, () => false));
    this.lit = Array.from({ length: ROWS }, () => Array.from({ length: COLS }, () => false));
  }

  resetTrench(refill: boolean) {
    this.player = { ...center(17, 16), dir: "left", desired: "left", speed: 128 };
    this.brightness = 0;
    this.holdGlow = 0;
    this.sonarCd = 0;
    this.inkCd = 0;
    this.pulses = [];
    this.inks = [];
    this.alerts = [];
    this.drifters = [];
    this.spawnDrifter = 10;
    this.predators = [
      this.makePred("lantern", 0, 16, 8),
      this.makePred("gloam", 5, 17, 8),
      this.makePred("flare", 10, 18, 8)
    ];
    if (refill) {
      this.resetVisibility();
      this.plankton.clear();
      for (let r = 0; r < ROWS; r++) {
        for (let c = 0; c < COLS; c++) {
          if (!this.wall[r][c] && !denTiles.has(key(c, r)) && key(c, r) !== key(gate.c, gate.r) && !(r === 12 && (c === 0 || c === COLS - 1))) {
            this.plankton.add(key(c, r));
          }
        }
      }
    }
    this.countdown = 2.4;
    this.screen = "countdown";
  }

  makePred(kind: PredatorKind, releaseAt: number, c: number, r: number): Predator {
    const p = center(c, r);
    return {
      kind,
      x: p.x,
      y: p.y,
      dir: "up",
      desired: "up",
      speed: 64,
      mode: "den",
      released: false,
      releaseAt,
      fix: { c: gate.c, r: gate.r },
      linger: 0,
      mark: 0,
      alert: 0,
      pingTimer: kind === "gloam" ? 2.5 : 0,
      lastPing: -10,
      searchTimer: 0,
      cornerSlow: 0,
      flareTimer: kind === "flare" ? 3.5 : 0,
      flarePhase: 0,
      flareAge: 0
    };
  }

  newGame() {
    this.audio.unlock();
    this.score = 0;
    this.lives = 3;
    this.depth = 1;
    this.started = true;
    this.resetTrench(true);
  }

  onKey(e: KeyboardEvent) {
    this.audio.unlock();
    this.keys.add(e.code);
    const move = this.dirFromCode(e.code);
    const confirm = e.code === "Enter" || e.code === "Space";
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space"].includes(e.code)) e.preventDefault();
    if (e.code === "KeyM") this.audio.muted = !this.audio.muted;

    if (this.screen === "title") {
      if (move === "up" || move === "down") this.menu = (this.menu + (move === "down" ? 1 : 1) + 2) % 2;
      if (confirm) this.menu === 0 ? this.newGame() : (this.screen = "how");
      return;
    }
    if (this.screen === "how") {
      if (confirm || e.code === "Escape") this.screen = "title";
      return;
    }
    if (this.screen === "gameover") {
      if (move === "up" || move === "down") this.gameOverMenu = (this.gameOverMenu + 1) % 2;
      if (confirm) this.gameOverMenu === 0 ? this.newGame() : (this.screen = "title");
      return;
    }
    if (this.screen === "pause") {
      if (move === "up") this.pauseMenu = (this.pauseMenu + 2) % 3;
      if (move === "down") this.pauseMenu = (this.pauseMenu + 1) % 3;
      if (confirm) {
        if (this.pauseMenu === 0) this.screen = "play";
        if (this.pauseMenu === 1) this.newGame();
        if (this.pauseMenu === 2) this.screen = "title";
      }
      if (e.code === "Escape" || e.code === "KeyP") this.screen = "play";
      return;
    }
    if (this.screen === "play" || this.screen === "countdown") {
      if (move !== "none") this.player.desired = move;
      if (e.code === "Space") this.firePlayerSonar();
      if (e.code === "ShiftLeft" || e.code === "ShiftRight") this.dropInk();
      if (e.code === "Escape" || e.code === "KeyP") this.screen = "pause";
    }
  }

  dirFromCode(code: string): Dir {
    if (code === "ArrowUp" || code === "KeyW") return "up";
    if (code === "ArrowDown" || code === "KeyS") return "down";
    if (code === "ArrowLeft" || code === "KeyA") return "left";
    if (code === "ArrowRight" || code === "KeyD") return "right";
    return "none";
  }

  frame(now: number) {
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    this.accumulator += dt;
    while (this.accumulator >= STEP) {
      this.update(STEP);
      this.accumulator -= STEP;
    }
    this.draw();
    requestAnimationFrame((t) => this.frame(t));
  }

  update(dt: number) {
    this.time += dt;
    this.alerts = this.alerts.filter((a) => (a.age += dt) < 0.55);
    this.inks = this.inks.filter((i) => (i.age += dt) < 3);
    this.pulses = this.pulses.filter((p) => {
      p.age += dt;
      this.processPulse(p);
      return p.age < 1.65;
    });
    if (this.sonarCd > 0) this.sonarCd -= dt;
    if (this.inkCd > 0) this.inkCd -= dt;
    if (this.holdGlow > 0) this.holdGlow -= dt;
    else this.brightness *= Math.pow(0.5, dt / 0.9);

    if (this.screen === "countdown") {
      this.computeLight();
      this.countdown -= dt;
      if (this.countdown <= 0) this.screen = "play";
      return;
    }
    if (this.screen === "clear") {
      this.clearTimer -= dt;
      if (this.clearTimer <= 0) {
        this.depth += 1;
        this.audio.descend();
        this.resetTrench(true);
      }
      return;
    }
    if (this.screen !== "play") return;

    this.movePlayer(dt);
    this.eatThings();
    this.updateDrifters(dt);
    this.updatePredators(dt);
    this.computeLight();
    this.checkCaught();
    if (this.plankton.size === 0) {
      this.score += 500;
      this.clearTimer = 2.0;
      this.screen = "clear";
    }
  }

  openFor(c: number, r: number, who: "player" | "predator") {
    if (r < 0 || r >= ROWS) return false;
    if (c < 0 || c >= COLS) return false;
    if (this.wall[r][c]) return false;
    if (who === "player" && (denTiles.has(key(c, r)) || key(c, r) === key(gate.c, gate.r))) return false;
    return true;
  }

  neighbor(c: number, r: number, dir: Dir, who: "player" | "predator"): TilePos | null {
    if (dir === "none") return null;
    let nc = c + dirs[dir].dc;
    const nr = r + dirs[dir].dr;
    if (r === 12 && dir === "left" && c === 0) nc = COLS - 1;
    if (r === 12 && dir === "right" && c === COLS - 1) nc = 0;
    if (!this.openFor(nc, nr, who)) return null;
    return { c: nc, r: nr };
  }

  canMoveFrom(c: number, r: number, dir: Dir, who: "player" | "predator") {
    return this.neighbor(c, r, dir, who) !== null;
  }

  movePlayer(dt: number) {
    this.applyMover(this.player, dt, "player", undefined);
  }

  applyMover(m: Mover, dt: number, who: "player" | "predator", target?: TilePos) {
    const t = tileAt(m.x, m.y);
    if (m.desired !== "none" && m.dir !== "none" && dirs[m.dir as Exclude<Dir, "none">].opposite === m.desired) {
      m.dir = m.desired;
    }
    if (isCenter(m)) {
      snap(m);
      const at = tileAt(m.x, m.y);
      if (target) {
        const nd = this.nextDir(at, target, who, m.dir);
        if (nd !== "none") m.desired = nd;
      }
      if (m.desired !== "none" && this.canMoveFrom(at.c, at.r, m.desired, who)) m.dir = m.desired;
      else if (m.dir !== "none" && !this.canMoveFrom(at.c, at.r, m.dir, who)) m.dir = "none";
    }
    if (m.dir === "none") return;
    const d = dirs[m.dir];
    m.x += d.x * m.speed * dt;
    m.y += d.y * m.speed * dt;
    if (t.r === 12 && m.x < OX - TILE / 2) m.x = OX + (COLS - 0.5) * TILE;
    if (t.r === 12 && m.x > OX + (COLS - 0.5) * TILE) m.x = OX - TILE / 2;
  }

  nextDir(from: TilePos, target: TilePos, who: "player" | "predator", current: Dir): Dir {
    const q: TilePos[] = [from];
    const prev = new Map<string, { from: string; dir: Dir }>();
    const seen = new Set([key(from.c, from.r)]);
    while (q.length) {
      const here = q.shift()!;
      if (here.c === target.c && here.r === target.r) break;
      for (const d of dirList) {
        const n = this.neighbor(here.c, here.r, d, who);
        if (!n) continue;
        const k = key(n.c, n.r);
        if (seen.has(k)) continue;
        seen.add(k);
        prev.set(k, { from: key(here.c, here.r), dir: d });
        q.push(n);
      }
    }
    let k = key(target.c, target.r);
    if (!prev.has(k)) return current !== "none" ? current : "up";
    let step = prev.get(k)!;
    while (step.from !== key(from.c, from.r)) {
      k = step.from;
      step = prev.get(k)!;
    }
    return step.dir;
  }

  options(m: Mover, who: "player" | "predator") {
    const t = tileAt(m.x, m.y);
    return dirList.filter((d) => this.canMoveFrom(t.c, t.r, d, who));
  }

  chooseWander(m: Mover, who: "player" | "predator") {
    const opts = this.options(m, who);
    const nonReverse = opts.filter((d) => m.dir === "none" || dirs[m.dir as Exclude<Dir, "none">].opposite !== d);
    const pool = nonReverse.length ? nonReverse : opts;
    return pool[Math.floor(Math.random() * pool.length)] ?? "none";
  }

  updateDrifters(dt: number) {
    this.spawnDrifter -= dt;
    if (this.spawnDrifter <= 0 && this.drifters.filter((d) => !d.eaten).length < 2) {
      this.drifters.push({ ...center(gate.c, gate.r), dir: "up", desired: "up", speed: 64, eaten: false });
      this.spawnDrifter = 25;
    }
    for (const d of this.drifters) {
      if (d.eaten) continue;
      if (isCenter(d)) d.desired = this.chooseWander(d, "predator");
      this.applyMover(d, dt, "predator");
    }
  }

  updatePredators(dt: number) {
    const scale = Math.min(1.4, 1 + 0.08 * (this.depth - 1));
    for (const p of this.predators) {
      if (!p.released) {
        p.releaseAt -= dt;
        if (p.releaseAt <= 0) {
          p.released = true;
          p.mode = "wander";
          p.x = center(gate.c, gate.r).x;
          p.y = center(gate.c, gate.r).y;
          p.dir = "up";
        } else continue;
      }
      p.mark = Math.max(0, p.mark - dt);
      p.alert = Math.max(0, p.alert - dt);
      if (p.cornerSlow > 0) p.cornerSlow = Math.max(0, p.cornerSlow - dt);
      if (p.kind === "gloam") this.updateGloam(p, dt, scale);
      else this.updateSightHunter(p, dt, scale);
    }
  }

  updateSightHunter(p: Predator, dt: number, scale: number) {
    const blinded = this.blinded(p);
    const canSee = !blinded && this.sightSense(p);
    if (canSee) {
      if (p.kind === "flare" && p.mode !== "chase") this.alert(p, colors.flare);
      p.mode = "chase";
      p.fix = tileAt(this.player.x, this.player.y);
      p.linger = 2;
      p.dir = this.nextDir(tileAt(p.x, p.y), p.fix, "predator", p.dir);
    } else if (blinded && p.mode === "chase") {
      p.mode = "wander";
      p.linger = 0;
      if (p.kind === "flare") p.flareTimer = 7;
    } else if (p.mode === "chase") {
      p.linger -= dt;
      if (p.linger <= 0 && this.sameTile(tileAt(p.x, p.y), p.fix)) {
        p.mode = "wander";
        if (p.kind === "flare") p.flareTimer = 7;
      }
    }
    if (p.kind === "flare") this.updateFlare(p, dt, blinded);
    p.speed = (p.kind === "lantern" && p.mode === "wander") ? 64 : 116 * scale;
    if (isCenter(p) && p.mode === "wander") p.desired = this.chooseWander(p, "predator");
    this.applyMover(p, dt, "predator", p.mode === "chase" ? p.fix : undefined);
  }

  updateGloam(p: Predator, dt: number, scale: number) {
    const dist = Math.hypot(p.x - this.player.x, p.y - this.player.y);
    const hearing = dist < TILE * 2.1;
    if (hearing) this.acquireGloam(p, tileAt(this.player.x, this.player.y));
    if (p.mode === "chase" && this.sameTile(tileAt(p.x, p.y), p.fix) && !hearing) {
      p.mode = "search";
      p.searchTimer = 0;
    }
    if (p.mode === "search") {
      p.searchTimer += dt;
      if (p.searchTimer > 1.2 && this.time - p.lastPing > 3) {
        this.fireGloamPing(p, true);
        p.searchTimer = -99;
      }
      if (p.searchTimer > 5) p.mode = "wander";
    }
    p.pingTimer -= dt;
    if (!hearing && p.pingTimer <= 0 && this.time - p.lastPing > 3) this.fireGloamPing(p, false);
    if (p.mode === "chase") {
      const cap = 134 * scale;
      p.speed = (p.cornerSlow > 0 ? 115 + (1 - p.cornerSlow / 2) * (cap - 115) : cap);
    } else p.speed = 116 * scale;
    if (isCenter(p) && p.mode === "wander") p.desired = this.chooseWander(p, "predator");
    const before = p.dir;
    this.applyMover(p, dt, "predator", p.mode === "chase" ? p.fix : undefined);
    if (before !== p.dir && before !== "none" && p.dir !== "none" && dirs[before as Exclude<Dir, "none">].opposite !== p.dir) p.cornerSlow = 2;
  }

  updateFlare(p: Predator, dt: number, blinded: boolean) {
    if (p.mode === "chase") {
      p.flarePhase = 0;
      return;
    }
    p.flareTimer -= dt;
    if (p.flareTimer <= 0 && p.flarePhase === 0) {
      p.flarePhase = 1;
      p.flareAge = 0;
      this.audio.alert();
    }
    if (p.flarePhase > 0) {
      p.flareAge += dt;
      if (p.flareAge > 0.5) {
        const inBloom = p.flareAge < 1.55;
        if (inBloom) {
          this.revealDisc(p.x, p.y, 192);
          if (!blinded && Math.hypot(p.x - this.player.x, p.y - this.player.y) <= 192) {
            p.mode = "chase";
            p.fix = tileAt(this.player.x, this.player.y);
            p.linger = 2;
            this.alert(p, colors.flare);
          }
        }
      }
      if (p.flareAge > 2.0) {
        p.flarePhase = 0;
        p.flareTimer = 7;
      }
    }
  }

  acquireGloam(p: Predator, fix: TilePos) {
    const fresh = p.mode !== "chase" || !this.sameTile(p.fix, fix);
    p.mode = "chase";
    p.fix = fix;
    if (fresh) this.alert(p, colors.gloam);
  }

  alert(p: Predator, color: string) {
    p.alert = 0.55;
    p.mark = Math.max(p.mark, 0.7);
    this.alerts.push({ x: p.x, y: p.y, age: 0, color });
    this.audio.alert();
  }

  sightSense(p: Predator) {
    const range = 128 + 192 * this.brightness;
    if (Math.hypot(p.x - this.player.x, p.y - this.player.y) > range) return false;
    return this.lineOpen(p.x, p.y, this.player.x, this.player.y);
  }

  blinded(p: Predator) {
    for (const ink of this.inks) {
      if (Math.hypot(p.x - ink.x, p.y - ink.y) < 86 || this.segmentNearPoint(p.x, p.y, this.player.x, this.player.y, ink.x, ink.y) < 82) return true;
    }
    return false;
  }

  segmentNearPoint(ax: number, ay: number, bx: number, by: number, px: number, py: number) {
    const dx = bx - ax;
    const dy = by - ay;
    const denom = dx * dx + dy * dy || 1;
    const u = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / denom));
    return Math.hypot(ax + dx * u - px, ay + dy * u - py);
  }

  lineOpen(ax: number, ay: number, bx: number, by: number) {
    const steps = Math.max(4, Math.ceil(Math.hypot(ax - bx, ay - by) / 8));
    for (let i = 1; i < steps; i++) {
      const x = ax + (bx - ax) * (i / steps);
      const y = ay + (by - ay) * (i / steps);
      const t = tileAt(x, y);
      if (this.wall[t.r][t.c] && key(t.c, t.r) !== key(gate.c, gate.r)) return false;
    }
    return true;
  }

  computeLight() {
    this.lit = Array.from({ length: ROWS }, () => Array.from({ length: COLS }, () => false));
    const radius = 96 + 64 * this.brightness;
    const pt = tileAt(this.player.x, this.player.y);
    const reach = Math.ceil(radius / TILE) + 1;
    for (let r = Math.max(0, pt.r - reach); r <= Math.min(ROWS - 1, pt.r + reach); r++) {
      for (let c = Math.max(0, pt.c - reach); c <= Math.min(COLS - 1, pt.c + reach); c++) {
        const p = center(c, r);
        if (Math.hypot(p.x - this.player.x, p.y - this.player.y) <= radius && this.lineOpen(this.player.x, this.player.y, p.x, p.y)) {
          this.lit[r][c] = true;
          this.remember(c, r);
        }
      }
    }
    this.remember(pt.c, pt.r);
  }

  remember(c: number, r: number) {
    if (c < 0 || c >= COLS || r < 0 || r >= ROWS) return;
    this.remembered[r][c] = true;
    if (!this.wall[r][c]) {
      for (const d of dirList) {
        const n = { c: c + dirs[d].dc, r: r + dirs[d].dr };
        if (n.c >= 0 && n.c < COLS && n.r >= 0 && n.r < ROWS && this.wall[n.r][n.c]) this.remembered[n.r][n.c] = true;
      }
    }
  }

  revealDisc(x: number, y: number, radius: number) {
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        const p = center(c, r);
        if (Math.hypot(p.x - x, p.y - y) <= radius) {
          this.lit[r][c] = true;
          this.remember(c, r);
        }
      }
    }
  }

  firePlayerSonar() {
    if (this.screen !== "play" && this.screen !== "countdown") return;
    if (this.sonarCd > 0) return;
    this.sonarCd = 1.5;
    this.pulses.push(this.makePulse(tileAt(this.player.x, this.player.y), colors.sonar, "player", true));
    this.audio.sonar();
  }

  fireGloamPing(p: Predator, orange: boolean) {
    p.lastPing = this.time;
    p.pingTimer = 4;
    this.pulses.push(this.makePulse(tileAt(p.x, p.y), orange ? colors.orange : colors.gloam, "gloam", false, p, orange));
    this.audio.sonar();
  }

  makePulse(origin: TilePos, color: string, source: "player" | "gloam", reveal: boolean, owner?: Predator, orange?: boolean): Pulse {
    const maxDist = source === "player" ? Math.max(5, 9 - (this.depth - 1)) : 10;
    const q: TilePos[] = [origin];
    const seen = new Set([key(origin.c, origin.r)]);
    const tiles = new Map<string, { dist: number; from: Dir }>([[key(origin.c, origin.r), { dist: 0, from: "none" }]]);
    while (q.length) {
      const here = q.shift()!;
      const d0 = tiles.get(key(here.c, here.r))!.dist;
      if (d0 >= maxDist) continue;
      for (const d of dirList) {
        const n = this.neighbor(here.c, here.r, d, "predator");
        if (!n) continue;
        const k = key(n.c, n.r);
        if (seen.has(k)) continue;
        seen.add(k);
        tiles.set(k, { dist: d0 + 1, from: d });
        q.push(n);
      }
    }
    return { origin, tiles, age: 0, color, maxDist, source, owner, reveal, orange };
  }

  processPulse(p: Pulse) {
    const front = p.age * 12;
    for (const [k, v] of p.tiles) {
      if (v.dist <= front) {
        const [cs, rs] = k.split(",");
        const c = Number(cs);
        const r = Number(rs);
        if (p.reveal) this.remember(c, r);
      }
    }
    for (const pred of this.predators) {
      const t = tileAt(pred.x, pred.y);
      const item = p.tiles.get(key(t.c, t.r));
      if (!item || Math.abs(item.dist - front) > 0.18) continue;
      if (p.source === "player") {
        if (pred.kind !== "lantern") pred.mark = 1.5;
        if (pred.kind === "gloam") this.acquireGloam(pred, tileAt(this.player.x, this.player.y));
      }
    }
    if (p.source === "gloam" && p.owner) {
      const t = tileAt(this.player.x, this.player.y);
      const item = p.tiles.get(key(t.c, t.r));
      if (item && Math.abs(item.dist - front) < 0.18) this.acquireGloam(p.owner, t);
    }
  }

  dropInk() {
    if (this.screen !== "play" || this.inkCd > 0) return;
    this.inkCd = 8;
    this.inks.push({ x: this.player.x, y: this.player.y, age: 0 });
    for (const p of this.predators) {
      if ((p.kind === "lantern" || p.kind === "flare") && this.blinded(p)) p.mode = "wander";
    }
    this.audio.ink();
  }

  eatThings() {
    const t = tileAt(this.player.x, this.player.y);
    const k = key(t.c, t.r);
    if (this.plankton.delete(k)) {
      this.score += 10;
      this.brightness = Math.min(1, this.brightness + 0.34);
      this.holdGlow = 1;
      this.audio.eat();
    }
    for (const d of this.drifters) {
      if (!d.eaten && Math.hypot(d.x - this.player.x, d.y - this.player.y) < 20) {
        d.eaten = true;
        this.score += 200;
        this.audio.eat();
      }
    }
  }

  checkCaught() {
    for (const p of this.predators) {
      if (p.released && Math.hypot(p.x - this.player.x, p.y - this.player.y) < 22) {
        this.lives -= 1;
        this.audio.caught();
        if (this.lives <= 0) this.screen = "gameover";
        else this.resetTrench(false);
        return;
      }
    }
  }

  sameTile(a: TilePos, b: TilePos) {
    return a.c === b.c && a.r === b.r;
  }

  draw() {
    ctx.save();
    ctx.fillStyle = colors.fog;
    ctx.fillRect(0, 0, STAGE_W, STAGE_H);
    if (this.screen === "title") this.drawTitle();
    else if (this.screen === "how") this.drawHow();
    else {
      this.drawTrench();
      if (this.screen === "countdown") this.drawCountdown();
      if (this.screen === "pause") this.drawPause();
      if (this.screen === "clear") this.drawClear();
      if (this.screen === "gameover") this.drawGameOver();
    }
    ctx.restore();
  }

  drawTitle() {
    this.drawAtmosphere();
    this.text("FATHOM", 640, 210, 84, colors.text, "center");
    this.text("HUNT IN THE DARK", 640, 270, 22, colors.sonar, "center");
    const items = ["DIVE", "HOW TO PLAY"];
    items.forEach((item, i) => {
      const y = 380 + i * 58;
      if (this.menu === i) {
        this.glowText(`> ${item} <`, 640, y, 34, i === 0 ? colors.player : colors.lantern);
      } else this.text(item, 640, y, 30, colors.dim, "center");
    });
    this.text("M toggles audio  |  Arrow keys / WASD navigate", 640, 620, 18, colors.dim, "center");
  }

  drawAtmosphere() {
    ctx.save();
    ctx.globalAlpha = 0.55;
    for (let r = 2; r < 17; r++) {
      for (let c = 0; c < COLS; c++) {
        const x = OX + c * TILE;
        const y = OY + r * TILE;
        if (this.wall[r][c]) ctx.drawImage(asset("trench-walls", this.wallFrame(c, r)), x, y, TILE, TILE);
        else ctx.drawImage(asset("trench-walls", 16), x, y, TILE, TILE);
      }
    }
    ctx.fillStyle = "rgba(3,6,12,0.78)";
    ctx.fillRect(0, 0, STAGE_W, STAGE_H);
    ctx.restore();
  }

  drawHow() {
    this.drawAtmosphere();
    this.text("HOW TO PLAY", 640, 92, 44, colors.text, "center");
    const lines = [
      "Eat glowing plankton to clear each trench. Eating widens your Kindle vision,",
      "but the brighter you glow, the farther the Lanternjaw and Flarefish can see you.",
      "",
      "SPACE sends sonar through corridors and around corners. It maps the maze,",
      "but if the wavefront reaches the Gloamfin, it gives the hunter a sound fix.",
      "",
      "SHIFT drops ink. Ink blinds the Lanternjaw and Flarefish, but never the Gloamfin.",
      "",
      "Predators: amber bulb = Lanternjaw or bonus drifter, violet pings = Gloamfin,",
      "orange flare = Flarefish. Cut corners to shake sound. Go dim or ink to shake sight.",
      "",
      "Press Enter, Space, or Esc to return."
    ];
    lines.forEach((line, i) => this.text(line, 640, 165 + i * 34, i % 3 === 2 ? 8 : 20, i % 3 === 2 ? colors.fog : colors.dim, "center"));
  }

  drawTrench() {
    this.drawHud();
    const visionR = 192 + 128 * this.brightness;
    ctx.save();
    ctx.beginPath();
    ctx.arc(this.player.x, this.player.y, visionR, 0, Math.PI * 2);
    ctx.clip();
    this.drawMaze(false);
    this.drawPlankton();
    this.drawAmberLights();
    this.drawCreatures(false);
    ctx.restore();
    this.drawFlareDiscs();
    this.drawInks();
    this.drawSonar();
    this.drawAlerts();
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    const g = ctx.createRadialGradient(this.player.x, this.player.y, 8, this.player.x, this.player.y, visionR);
    g.addColorStop(0, "rgba(70,240,224,0.16)");
    g.addColorStop(0.65, "rgba(70,240,224,0.035)");
    g.addColorStop(1, "rgba(70,240,224,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(this.player.x, this.player.y, visionR, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    this.drawCreatures(true);
  }

  drawMaze(flareFull: boolean) {
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        const x = OX + c * TILE;
        const y = OY + r * TILE;
        const k = key(c, r);
        const lit = this.lit[r][c] || flareFull;
        const remembered = this.remembered[r][c];
        if (!lit && !remembered) {
          ctx.drawImage(asset("trench-walls", 17), x, y, TILE, TILE);
          continue;
        }
        const frame = k === key(gate.c, gate.r) ? 18 : this.wall[r][c] ? this.wallFrame(c, r) : 16;
        ctx.save();
        ctx.globalAlpha = lit ? 1 : 0.34;
        ctx.drawImage(asset("trench-walls", frame), x, y, TILE, TILE);
        ctx.restore();
      }
    }
  }

  wallFrame(c: number, r: number) {
    let n = 0;
    if (r > 0 && this.wall[r - 1][c]) n += 1;
    if (c < COLS - 1 && this.wall[r][c + 1]) n += 2;
    if (r < ROWS - 1 && this.wall[r + 1][c]) n += 4;
    if (c > 0 && this.wall[r][c - 1]) n += 8;
    return n;
  }

  drawPlankton() {
    for (const k of this.plankton) {
      const [cs, rs] = k.split(",");
      const c = Number(cs);
      const r = Number(rs);
      if (!this.remembered[r][c] && !this.lit[r][c]) continue;
      const p = center(c, r);
      const lit = this.lit[r][c];
      ctx.save();
      ctx.globalAlpha = lit ? 1 : 0.38;
      ctx.shadowColor = colors.plankton;
      ctx.shadowBlur = lit ? 12 : 3;
      ctx.fillStyle = colors.plankton;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  drawAmberLights() {
    const visionR = 192 + 128 * this.brightness;
    const drawMote = (x: number, y: number) => {
      if (Math.hypot(x - this.player.x, y - this.player.y) > visionR) return;
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      const g = ctx.createRadialGradient(x, y, 1, x, y, 22);
      g.addColorStop(0, "rgba(255,209,102,0.95)");
      g.addColorStop(0.35, "rgba(255,209,102,0.45)");
      g.addColorStop(1, "rgba(255,209,102,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(x, y, 22, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    };
    for (const d of this.drifters) if (!d.eaten) drawMote(d.x, d.y);
    const lantern = this.predators.find((p) => p.kind === "lantern");
    if (lantern?.released) drawMote(lantern.x, lantern.y);
  }

  drawCreatures(onTop: boolean) {
    this.drawSprite("glimmerfin", this.player.x, this.player.y, this.facingFrame(this.player.dir, this.player.dir !== "none", 0), true);
    for (const d of this.drifters) {
      if (d.eaten || !this.entityLit(d.x, d.y, true)) continue;
      this.drawSprite("lanternjaw", d.x, d.y, 8 + Math.floor(this.time * 8) % 8, true);
    }
    for (const p of this.predators) {
      if (!p.released) continue;
      const visible = this.predVisible(p);
      if (!visible && !onTop) continue;
      if (visible && onTop) continue;
      let folder = p.kind === "lantern" ? "lanternjaw" : p.kind === "gloam" ? "gloamfin" : "flarefish";
      let frame = this.facingFrame(p.dir, true, 0);
      if (p.kind === "lantern" && p.mode === "wander") frame = 8 + Math.floor(this.time * 8) % 8;
      this.drawSprite(folder, p.x, p.y, frame, true);
    }
  }

  predVisible(p: Predator) {
    if (p.alert > 0 || p.mark > 0) return true;
    if (this.entityLit(p.x, p.y, p.kind !== "lantern")) return true;
    return false;
  }

  entityLit(x: number, y: number, flareCounts: boolean) {
    const t = tileAt(x, y);
    if (this.lit[t.r]?.[t.c]) return true;
    if (flareCounts) {
      for (const p of this.predators) if (p.kind === "flare" && p.flarePhase > 0 && p.flareAge > 0.5 && p.flareAge < 1.55 && Math.hypot(x - p.x, y - p.y) <= 192) return true;
    }
    return false;
  }

  facingFrame(dir: Dir, moving: boolean, offset: number) {
    const open = moving ? Math.floor(this.time * 9) % 2 : 0;
    if (dir === "up") return 2 + open + offset;
    if (dir === "left") return 4 + open + offset;
    if (dir === "right") return 6 + open + offset;
    return open + offset;
  }

  drawSprite(folder: string, x: number, y: number, frame: number, shadow: boolean) {
    ctx.save();
    if (shadow) {
      ctx.shadowColor = folder === "glimmerfin" ? colors.player : folder === "gloamfin" ? colors.gloam : folder === "flarefish" ? colors.flare : colors.lantern;
      ctx.shadowBlur = 10;
    }
    ctx.drawImage(asset(folder, frame), Math.round(x - 16), Math.round(y - 16), 32, 32);
    ctx.restore();
  }

  drawFlareDiscs() {
    for (const p of this.predators) {
      if (p.kind !== "flare" || p.flarePhase === 0) continue;
      const age = p.flareAge;
      const frame = age < 0.5 ? Math.min(2, Math.floor(age / 0.5 * 3)) : age < 1.55 ? 3 + Math.min(2, Math.floor((age - 0.5) / 1.05 * 3)) : 6 + Math.min(1, Math.floor((age - 1.55) / 0.45 * 2));
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      const scale = 3;
      ctx.drawImage(asset("flare-bloom", frame), p.x - 64 * scale, p.y - 64 * scale, 128 * scale, 128 * scale);
      ctx.restore();
      if (age > 0.5 && age < 1.55) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(p.x, p.y, 192, 0, Math.PI * 2);
        ctx.clip();
        this.drawMaze(true);
        this.drawPlankton();
        ctx.restore();
      }
    }
  }

  drawInks() {
    for (const ink of this.inks) {
      const alpha = Math.max(0, 1 - ink.age / 3);
      ctx.save();
      const g = ctx.createRadialGradient(ink.x, ink.y, 5, ink.x, ink.y, 84);
      g.addColorStop(0, `rgba(11,10,31,${0.92 * alpha})`);
      g.addColorStop(0.7, `rgba(11,10,31,${0.65 * alpha})`);
      g.addColorStop(1, "rgba(11,10,31,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(ink.x, ink.y, 84, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  drawSonar() {
    for (const p of this.pulses) {
      const front = p.age * 12;
      for (const [k, v] of p.tiles) {
        const delta = front - v.dist;
        if (delta < 0 || delta > 1.8) continue;
        const [cs, rs] = k.split(",");
        const c = Number(cs);
        const r = Number(rs);
        const at = center(c, r);
        const alpha = 1 - delta / 1.8;
        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        ctx.strokeStyle = p.color;
        ctx.lineWidth = 2.5;
        ctx.globalAlpha = alpha;
        ctx.shadowColor = p.color;
        ctx.shadowBlur = 12;
        ctx.beginPath();
        if (v.from === "none") ctx.arc(at.x, at.y, 12 + delta * 6, 0, Math.PI * 2);
        else {
          const start = v.from === "right" ? -0.9 : v.from === "left" ? Math.PI - 0.9 : v.from === "down" ? 0.65 : -2.25;
          ctx.arc(at.x, at.y, 13 + delta * 3, start, start + 1.8);
        }
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  drawAlerts() {
    for (const a of this.alerts) {
      const t = a.age / 0.55;
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.strokeStyle = a.color;
      ctx.lineWidth = 5 * (1 - t);
      ctx.globalAlpha = 1 - t;
      ctx.shadowColor = a.color;
      ctx.shadowBlur = 22;
      ctx.beginPath();
      ctx.arc(a.x, a.y, 18 + t * 64, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }

  drawHud() {
    ctx.fillStyle = colors.fog;
    ctx.fillRect(0, 0, STAGE_W, 80);
    ctx.fillRect(0, 656, STAGE_W, 64);
    this.text(String(this.score).padStart(6, "0"), 72, 52, 44, colors.text, "left");
    this.text("KINDLE", 1196, 28, 18, colors.dim, "right");
    for (let i = 0; i < this.lives; i++) this.drawSprite("glimmerfin", 90 + i * 34, 688, 6, false);
    this.gauge(425, 681, 178, "SONAR", 1 - Math.max(0, this.sonarCd) / 1.5, colors.sonar);
    this.gauge(650, 681, 178, "INK", 1 - Math.max(0, this.inkCd) / 8, colors.player);
    this.text(`DEPTH ${this.depth}`, 1115, 694, 28, colors.text, "right");
    this.text(this.audio.muted ? "MUTED" : "AUDIO", 1196, 694, 16, this.audio.muted ? colors.dim : colors.sonar, "right");
  }

  gauge(x: number, y: number, w: number, label: string, pct: number, color: string) {
    this.text(label, x - 10, y + 13, 16, colors.dim, "right");
    ctx.strokeStyle = colors.rim;
    ctx.strokeRect(x, y, w, 14);
    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 10;
    ctx.fillRect(x + 2, y + 2, Math.max(0, w - 4) * Math.max(0, Math.min(1, pct)), 10);
    ctx.shadowBlur = 0;
  }

  drawCountdown() {
    const n = Math.max(1, Math.ceil(this.countdown));
    ctx.fillStyle = "rgba(3,6,12,0.42)";
    ctx.fillRect(0, 80, STAGE_W, 576);
    this.glowText(`DIVE ${n}`, 640, 368, 56, colors.player);
  }

  drawPause() {
    ctx.fillStyle = "rgba(3,6,12,0.72)";
    ctx.fillRect(0, 0, STAGE_W, STAGE_H);
    this.text("PAUSED", 640, 248, 52, colors.text, "center");
    ["RESUME", "RESTART", "QUIT TO MENU"].forEach((item, i) => {
      const color = this.pauseMenu === i ? colors.player : colors.dim;
      this.text(this.pauseMenu === i ? `> ${item} <` : item, 640, 335 + i * 48, 28, color, "center");
    });
  }

  drawClear() {
    ctx.fillStyle = "rgba(3,6,12,0.62)";
    ctx.fillRect(0, 80, STAGE_W, 576);
    this.glowText(`DEPTH ${this.depth} CLEARED`, 640, 340, 46, colors.plankton);
    this.text("+500  DESCENDING", 640, 392, 24, colors.dim, "center");
  }

  drawGameOver() {
    ctx.fillStyle = "rgba(3,6,12,0.82)";
    ctx.fillRect(0, 0, STAGE_W, STAGE_H);
    this.text("GAME OVER", 640, 210, 64, colors.flare, "center");
    this.text(`FINAL SCORE ${this.score}`, 640, 292, 30, colors.text, "center");
    this.text(`DEPTH REACHED ${this.depth}`, 640, 332, 24, colors.dim, "center");
    ["PLAY AGAIN", "MENU"].forEach((item, i) => {
      const color = this.gameOverMenu === i ? colors.player : colors.dim;
      this.text(this.gameOverMenu === i ? `> ${item} <` : item, 640, 420 + i * 50, 30, color, "center");
    });
  }

  text(s: string, x: number, y: number, size: number, color: string, align: CanvasTextAlign) {
    ctx.font = `${size}px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
    ctx.textAlign = align;
    ctx.textBaseline = "middle";
    ctx.fillStyle = color;
    ctx.shadowBlur = 0;
    ctx.fillText(s, x, y);
  }

  glowText(s: string, x: number, y: number, size: number, color: string) {
    ctx.save();
    ctx.shadowColor = color;
    ctx.shadowBlur = 22;
    this.text(s, x, y, size, color, "center");
    ctx.restore();
  }
}

new Game();
