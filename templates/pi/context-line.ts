import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * pi-footer 的上下文行：后端 | 点阵进度条 当前/窗口 百分比 | 实际触发 token。
 * 进度条用点阵（每格竖排三点），未用段留暗点，已用段亮点，扫光只在已用段内流动。
 * 百分比按原始模型窗口；阈值按扣除输出预留后的有效窗口换算成 token。
 */
const STATUS_KEY = "ctx-line";
const BACKEND_KEY = "__piContextBackend";
const BAR_WIDTH = 15;
// 扫光沿用 advisor 行的 ice 高光，3s 从左到右扫过已用段。
const SWEEP_MS = 3000;
// 盲文满格 U+28FF：一格 2 列 × 4 行，四行墨迹居中且横向点距是单列字形的一半。
const DOT_GLYPH = "\u28ff";
// 盲文不走终端那套过暗前景色钳制，轨道色可以压得很低。
const DOT_TRACK: Rgb = [62, 70, 98];
const DOT_SWEEP: Rgb = [255, 255, 255];
const DOT_RAMP: ReadonlyArray<Rgb> = [
  [72, 178, 226],
  [120, 214, 242],
  [168, 232, 248]
];
const DEFAULT_MAGIC_THRESHOLD = 65;
const DEFAULT_BILLION_THRESHOLD = 75;
const MAX_OUTPUT_RESERVE_RATIO = 0.25;

const ICON = "\ue225";
const FLAG = "\uf024";

type Backend = "magic" | "billion";
type Rgb = readonly [number, number, number];

const RESET = "\x1b[0m";
// footer 其他行已占用蓝/青/紫/粉/橙，后端名用没出现过的草绿和淺黄区分。
const MAGIC_COLOR: Rgb = [166, 227, 161];
const BILLION_COLOR: Rgb = [249, 226, 175];
const TEXT: Rgb = [192, 202, 245];
const MUTED: Rgb = [110, 118, 150];
const SEP: Rgb = [200, 200, 210];
const SOFT_RED: Rgb = [200, 110, 130];
const RED: Rgb = [247, 118, 142];

// 热力按「离阈值多近」取色：起点绿，接近阈值转红。
const HEAT: ReadonlyArray<readonly [number, Rgb]> = [
  [0, [158, 206, 106]],
  [0.55, [224, 175, 104]],
  [0.8, [255, 158, 100]],
  [1, [247, 118, 142]]
];

interface Threshold {
  tokens: number;
  label: string;
}
interface LineData {
  backend: Backend;
  percent: number;
  tokens: number | undefined;
  window: number;
  threshold: Threshold;
}

export default function contextLine(pi: ExtensionAPI): void {
  let lastLine: string | undefined;
  let drawFrame: (() => void) | undefined;

  const update = (ctx: ExtensionContext): void => {
    if (!ctx.hasUI) return;
    try {
      const data = readLineData(ctx);
      if (!data) {
        drawFrame = undefined;
        return;
      }
      drawFrame = () => {
        try {
          const line = formatLine(data);
          if (line === lastLine) return;
          ctx.ui.setStatus(STATUS_KEY, line);
          lastLine = line;
        } catch {
          // 帧回调在 footer 定时器里，抛错会刷屏并把输入框冲掉。停掉这一帧，等下一次上下文更新再画。
          drawFrame = undefined;
        }
      };
      drawFrame();
    } catch {
      // 配置或模型数据异常时保留上一行，不能因为状态栏影响会话。
    }
  };

  pi.events.on("pi-footer:frame", () => drawFrame?.());
  pi.on("session_start", (_event, ctx) => update(ctx));
  pi.on("context", (_event, ctx) => update(ctx));
  pi.on("turn_end", (_event, ctx) => update(ctx));
  pi.on("agent_end", (_event, ctx) => update(ctx));
  pi.on("model_select", (_event, ctx) => update(ctx));
  pi.on("session_compact", (_event, ctx) => update(ctx));
  pi.on("session_tree", (_event, ctx) => update(ctx));
  pi.on("session_shutdown", (_event, ctx) => {
    drawFrame = undefined;
    lastLine = undefined;
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
  });
}

function readLineData(ctx: ExtensionContext): LineData | undefined {
  const usage = ctx.getContextUsage();
  const window = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
  if (window <= 0) return undefined;

  const maxTokens = ctx.model?.maxTokens ?? 0;
  const reserve = Math.min(
    maxTokens > 0 ? maxTokens : MAX_OUTPUT_RESERVE_RATIO * window,
    MAX_OUTPUT_RESERVE_RATIO * window
  );
  const capacity = Math.max(1, window - reserve);

  const tokens =
    typeof usage?.tokens === "number" && usage.tokens > 0 ? usage.tokens : undefined;
  const percent =
    tokens === undefined ? 0 : Math.max(0, Math.min(100, (tokens / window) * 100));
  const backend = currentBackend();
  const threshold = resolveThreshold(ctx, backend, capacity);

  return { backend, percent, tokens, window, threshold };
}

function formatLine({ backend, percent, tokens, window, threshold }: LineData): string {
  // 保留小数，点阵按半格精度表现填充边缘。
  const used = (percent / 100) * BAR_WIDTH;
  const mark = Math.max(
    1,
    Math.min(BAR_WIDTH, Math.round((threshold.tokens / window) * BAR_WIDTH))
  );
  const over = tokens !== undefined && tokens >= threshold.tokens;
  const sep = `${fg(SEP)} | ${RESET}`;

  const usage =
    tokens === undefined
      ? `${fg(MUTED)}--/${formatTokens(window)}${RESET}`
      : `${fg(TEXT)}${formatTokens(tokens)}${fg(MUTED)}/${formatTokens(window)} ` +
        `${fg(fillColor(Math.max(used - 1, 0), mark))}${Math.round(percent)}%${RESET}`;
  return (
    `${fg(backend === "billion" ? BILLION_COLOR : MAGIC_COLOR)}${ICON} ${backend}${RESET}` +
    sep +
    `${renderBar(used, mark)} ${usage}` +
    sep +
    `${fg(over ? RED : SOFT_RED)}${FLAG} ${threshold.label}${RESET}`
  );
}

export function renderBar(used: number, mark: number, now = Date.now()): string {
  const phase = (now % SWEEP_MS) / SWEEP_MS;
  const head = phase * Math.max(1, used - 1);
  let out = "";
  for (let index = 0; index < BAR_WIDTH; index += 1) {
    const fill = Math.max(0, Math.min(1, used - index));
    const ramp = index >= mark ? RED : rampColor(DOT_RAMP, index / Math.max(1, mark - 1));
    // 点阵始终满格：填充深度只通过颜色，边缘格按小数比例向轨道色靠。
    const ink = mixColor(DOT_TRACK, ramp, fill);
    const distance = Math.abs(index - head);
    const glow = fill > 0 && distance <= 2.2 ? ((2.2 - distance) / 2.2) * fill : 0;
    out += `${fg(mixColor(ink, DOT_SWEEP, glow))}${DOT_GLYPH}`;
  }
  return `${out}${RESET}`;
}

function rampColor(stops: ReadonlyArray<Rgb>, t: number): Rgb {
  const scaled = Math.max(0, Math.min(1, t)) * (stops.length - 1);
  const index = Math.min(stops.length - 2, Math.floor(scaled));
  return mixColor(stops[index] ?? stops[0], stops[index + 1] ?? stops[0], scaled - index);
}

function resolveThreshold(
  ctx: ExtensionContext,
  backend: Backend,
  capacity: number
): Threshold {
  if (backend === "billion") {
    const config = readConfig(billionConfigPath());
    const compress = config?.compress;
    const limit =
      compress && typeof compress === "object"
        ? (compress as Record<string, unknown>).maxContextLimit
        : undefined;
    const percent = parsePercent(limit) ?? DEFAULT_BILLION_THRESHOLD;
    const tokens = (capacity * percent) / 100;
    return { tokens, label: formatTokens(tokens) };
  }

  const config = readConfig(magicConfigPath());
  const modelKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
  const configured = resolveModelNumber(
    config?.execute_threshold_percentage,
    modelKey,
    DEFAULT_MAGIC_THRESHOLD
  );
  const percent =
    configured >= 20 && configured <= 90 ? configured : DEFAULT_MAGIC_THRESHOLD;
  const tokenOverride = resolveModelNumber(config?.execute_threshold_tokens, modelKey);

  if (tokenOverride > 0) {
    return { tokens: tokenOverride, label: formatTokens(tokenOverride) };
  }
  const tokens = (capacity * percent) / 100;
  return { tokens, label: formatTokens(tokens) };
}

function resolveModelNumber(
  value: unknown,
  modelKey: string | undefined,
  fallback?: number
): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const candidates = [modelKey ? record[modelKey] : undefined, record.default];
    for (const candidate of candidates) {
      if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
    }
  }
  return fallback ?? 0;
}

function parsePercent(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    const percent = value <= 1 ? value * 100 : value;
    return Math.max(1, Math.min(100, percent));
  }
  if (typeof value === "string") {
    const match = value.match(/(\d+(?:\.\d+)?)/);
    if (match) return Math.max(1, Math.min(100, Number(match[1])));
  }
  return undefined;
}

function currentBackend(): Backend {
  return (globalThis as Record<string, unknown>)[BACKEND_KEY] === "billion"
    ? "billion"
    : "magic";
}

function magicConfigPath(): string {
  return join(configHome(), "cortexkit", "magic-context.jsonc");
}

function billionConfigPath(): string {
  return (
    process.env.BILI_CONFIG_FILE ||
    join(configHome(), "billion-context", "billion-context.json")
  );
}

function configHome(): string {
  return process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
}

function readConfig(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(stripComments(readFileSync(path, "utf8")));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function stripComments(text: string): string {
  let result = "";
  let inString = false;
  let escaped = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];

    if (inString) {
      result += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') {
      inString = true;
      result += char;
      continue;
    }
    if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
      result += "\n";
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) {
        index += 1;
      }
      index += 1;
      continue;
    }
    result += char;
  }

  return result;
}

function formatTokens(value: number): string {
  if (value < 1000) return `${Math.round(value)}`;
  const thousands = value / 1000;
  return `${thousands >= 10 ? Math.round(thousands) : thousands.toFixed(1)}k`;
}

/** 百分比按当前填充离阈值刻度的比例取色，和边框流光无关。 */
function fillColor(position: number, mark: number): Rgb {
  const tick = Math.max(1, Math.min(BAR_WIDTH - 1, mark)) - 1;
  return heat(Math.max(0, Math.min(1, position / Math.max(1, tick))));
}

function heat(t: number): Rgb {
  for (let index = 0; index < HEAT.length - 1; index += 1) {
    const [start, from] = HEAT[index];
    const [end, to] = HEAT[index + 1];
    if (t <= end) return mixColor(from, to, (t - start) / (end - start));
  }
  return HEAT[HEAT.length - 1][1];
}

function mixColor(from: Rgb, to: Rgb, ratio: number): Rgb {
  return [
    Math.round(from[0] + (to[0] - from[0]) * ratio),
    Math.round(from[1] + (to[1] - from[1]) * ratio),
    Math.round(from[2] + (to[2] - from[2]) * ratio)
  ];
}

function fg(rgb: Rgb): string {
  return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
}
function bg(rgb: Rgb): string {
  return `\x1b[48;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
}

function underlineColor(rgb: Rgb): string {
  return `\x1b[58;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
}