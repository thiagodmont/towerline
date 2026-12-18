import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ImageResponse } from "next/og";

const fonts = () => [
  { name: "Archivo", data: readFileSync(join(process.cwd(), "assets/fonts/Archivo-800.ttf")), weight: 800 as const },
  { name: "Archivo", data: readFileSync(join(process.cwd(), "assets/fonts/Archivo-500.ttf")), weight: 500 as const },
];

const LINES = ["#8e44ad", "#d81b60", "#00879a"];
const BRANCHES = ["#f2b90f", "#3a6fd8", "#2e9e62", "#e0522b"];

/**
 * The social card, in the site's world: project lines merge into the black queue line on the left, which branches
 * into the four targets at the bottom; the title is set beside it.
 */
export function socialImage({
  title,
  kicker,
  subtitle,
  width = 1200,
  height = 630,
}: {
  title: string;
  kicker?: string;
  subtitle?: string;
  width?: number;
  height?: number;
}) {
  const lineX = 230;
  const mergeY = 200;
  const branchY = height - 172;
  return new ImageResponse(
    <div style={{ display: "flex", width: "100%", height: "100%", background: "#ffffff", position: "relative" }}>
      {/* biome-ignore lint/a11y/noSvgWithoutTitle: drawn into a PNG by next/og, where a <title> would print as text. */}
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} style={{ position: "absolute", inset: 0 }}>
        <path d={`M0 60 H${lineX - 140} L${lineX} ${mergeY}`} stroke={LINES[0]} strokeWidth="18" fill="none" />
        <path d={`M0 ${mergeY} H${lineX}`} stroke={LINES[1]} strokeWidth="18" fill="none" />
        <path d={`M0 340 H${lineX - 140} L${lineX} ${mergeY}`} stroke={LINES[2]} strokeWidth="18" fill="none" />
        {BRANCHES.map((color, i) => (
          <rect key={color} x={lineX} y={branchY + i * 34 - 9} width={width - lineX} height="18" fill={color} />
        ))}
        <rect x={lineX - 22} y={mergeY} width="44" height={branchY + 3 * 34 - mergeY + 9} rx="0" fill="#111111" />
        <circle cx={lineX} cy={mergeY} r="34" fill="#ffffff" stroke="#111111" strokeWidth="11" />
      </svg>
      <div
        style={{
          position: "absolute",
          left: lineX + 90,
          top: 70,
          right: 60,
          display: "flex",
          flexDirection: "column",
          fontFamily: "Archivo",
          color: "#111111",
        }}
      >
        <div
          style={{
            fontSize: title.length > 40 ? 68 : 84,
            fontWeight: 800,
            lineHeight: 0.95,
            letterSpacing: "-0.035em",
            display: "flex",
          }}
        >
          {title}
        </div>
        {subtitle ? (
          <div
            style={{ fontSize: 30, fontWeight: 500, lineHeight: 1.35, marginTop: 26, maxWidth: 760, display: "flex" }}
          >
            {subtitle}
          </div>
        ) : null}
        <div style={{ fontSize: 28, fontWeight: 500, marginTop: 30, display: "flex", color: "#4d4d4d" }}>
          {kicker ?? "towerline.dev"}
        </div>
      </div>
    </div>,
    { width, height, fonts: fonts() },
  );
}

/**
 * The README's diagram: three projects' lines merge into the queue, which branches to the four targets, each named.
 * Drawn in the site's world, at 2x for sharp rendering on GitHub.
 */
export function routeDiagram() {
  const width = 1600;
  const height = 600;
  const qx1 = 560;
  const qx2 = 900;
  const y = 300;
  const projects = [
    { name: "storefront", color: LINES[0], y: 120 },
    { name: "mobile-app", color: LINES[1], y: 300 },
    { name: "billing", color: LINES[2], y: 480 },
  ];
  const targets = [
    { name: "local", note: "this machine", color: BRANCHES[0], y: 75 },
    { name: "GitHub", note: "GitHub's machines", color: BRANCHES[1], y: 225 },
    { name: "Instabox", note: "a Linux box per job", color: BRANCHES[2], y: 375 },
    { name: "Boat", note: "a Linux box per job", color: BRANCHES[3], y: 525 },
  ];
  const label = {
    fontFamily: "Archivo",
    fontWeight: 800,
    fontSize: 34,
    color: "#111111",
    position: "absolute" as const,
  };
  const note = {
    fontFamily: "Archivo",
    fontWeight: 500,
    fontSize: 24,
    color: "#4d4d4d",
    position: "absolute" as const,
  };
  return new ImageResponse(
    <div style={{ display: "flex", width: "100%", height: "100%", background: "#ffffff", position: "relative" }}>
      {/* biome-ignore lint/a11y/noSvgWithoutTitle: drawn into a PNG by next/og, where a <title> would print as text. */}
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} style={{ position: "absolute", inset: 0 }}>
        {projects.map((p) => (
          <path
            key={p.name}
            d={`M40 ${p.y} H${qx1 - 180 - Math.abs(p.y - y) + 180 > 0 ? qx1 - Math.abs(p.y - y) : 40} L${qx1} ${y}`}
            stroke={p.color}
            strokeWidth="20"
            fill="none"
            strokeLinecap="round"
          />
        ))}
        {targets.map((t) => (
          <path
            key={t.name}
            d={`M${qx2} ${y} L${qx2 + Math.abs(t.y - y)} ${t.y} H${width - 60}`}
            stroke={t.color}
            strokeWidth="20"
            fill="none"
            strokeLinecap="round"
          />
        ))}
        <rect x={qx1} y={y - 28} width={qx2 - qx1} height="56" fill="#111111" />
        <circle cx={qx1} cy={y} r="40" fill="#ffffff" stroke="#111111" strokeWidth="12" />
        <circle cx={qx2} cy={y} r="40" fill="#ffffff" stroke="#111111" strokeWidth="12" />
        {targets.map((t) => (
          <circle key={t.name} cx={width - 60} cy={t.y} r="22" fill="#ffffff" stroke="#111111" strokeWidth="8" />
        ))}
        {projects.map((p) => (
          <circle key={p.name} cx={40} cy={p.y} r="22" fill="#ffffff" stroke="#111111" strokeWidth="8" />
        ))}
      </svg>
      {projects.map((p) => (
        <div key={p.name} style={{ ...label, left: 80, top: p.y - 64, display: "flex" }}>
          {p.name}
        </div>
      ))}
      <div style={{ ...label, left: qx1 + 70, top: y + 46, display: "flex" }}>one queue</div>
      <div style={{ ...note, left: qx1 + 70, top: y + 88, display: "flex" }}>each job where it fits</div>
      {targets.map((t) => (
        <div
          key={t.name}
          style={{ position: "absolute", right: 110, top: t.y - 66, display: "flex", alignItems: "baseline", gap: 14 }}
        >
          <div style={{ ...label, position: "relative", display: "flex" }}>{t.name}</div>
          <div style={{ ...note, position: "relative", display: "flex" }}>{t.note}</div>
        </div>
      ))}
    </div>,
    { width, height, fonts: fonts() },
  );
}
