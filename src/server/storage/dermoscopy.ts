import "server-only";

import sharp from "sharp";

/*
  Deterministic synthetic dermoscopy renderer for the demo dataset.

  Two callers share it so a lesion looks like the SAME lesion everywhere:
   - scripts/seed.ts renders the bytes it uploads to object storage;
   - scan-image-fallback.ts re-renders them in-process when the stored object
     is missing (hosted storage that was never populated) or a 1×1 stub.

  Identity lives in `seed` (the lesion id): outline harmonics, skin tone, hairs
  and glare are drawn from it alone, so every scan in a series is recognisably
  the same mole on the same skin — which is what makes the compare/overlay view
  meaningful. Only the recorded metrics evolve the picture: it grows, darkens
  and loses border definition exactly as the numbers in the timeline do.

  Prototype-only: this fabricates illustrative imagery for synthetic lesions. A
  real clinical deployment must never synthesize a stand-in for a missing image.
*/

export type RiskLabel = "BENIGN" | "INCONCLUSIVE" | "SUSPICIOUS" | "MALIGNANT";

export type DermoscopySpec = {
  /** Lesion identity — the same seed always yields the same lesion. */
  seed: string;
  label: RiskLabel;
  /** Recorded diameter; sets on-screen size against the optics' field of view. */
  diameterMm?: number;
  /** 0–1, from border_irregularity_score. */
  irregularity?: number;
  /** 0–1, from color_variation_score. */
  variegation?: number;
  /** 0–1, from asymmetry_score. */
  asymmetry?: number;
  /** Contact dermatoscope (10× field) or a wider clinical overview photo. */
  view?: "DERMOSCOPIC" | "CLINICAL";
  size?: number;
  format?: "webp" | "png";
};

/* Contact dermatoscopes show a ~14 mm field; a clinical overview frames ~32 mm. */
const FIELD_MM = { DERMOSCOPIC: 14, CLINICAL: 32 } as const;

const DEFAULTS: Record<RiskLabel, { d: number; irr: number; varg: number; asym: number }> = {
  BENIGN: { d: 4.2, irr: 0.15, varg: 0.15, asym: 0.15 },
  INCONCLUSIVE: { d: 5.4, irr: 0.4, varg: 0.35, asym: 0.35 },
  SUSPICIOUS: { d: 7, irr: 0.62, varg: 0.6, asym: 0.55 },
  MALIGNANT: { d: 9.4, irr: 0.85, varg: 0.85, asym: 0.75 },
};

function hashString(value: string) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < value.length; i += 1) {
    h = Math.imul(h ^ value.charCodeAt(i), 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const fade = (t: number) => t * t * (3 - 2 * t);

function smoothstep(edge0: number, edge1: number, x: number) {
  return fade(clamp01((x - edge0) / (edge1 - edge0)));
}

type Rgb = [number, number, number];

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

/* Tiling value-noise octaves — cheap, seedable, and smooth enough for skin. */
function makeFbm(rand: () => number, octaves = 4, base = 24) {
  const layers: Array<{ g: Float32Array; n: number; amp: number }> = [];
  let amp = 1;
  for (let o = 0; o < octaves; o += 1) {
    const n = Math.min(base << o, 256);
    const g = new Float32Array(n * n);
    for (let i = 0; i < g.length; i += 1) g[i] = rand();
    layers.push({ g, n, amp });
    amp *= 0.5;
  }
  const norm = layers.reduce((sum, layer) => sum + layer.amp, 0);

  return (u: number, v: number) => {
    let sum = 0;
    for (const { g, n, amp: a } of layers) {
      const x = u * n;
      const y = v * n;
      const xi = Math.floor(x);
      const yi = Math.floor(y);
      const fx = fade(x - xi);
      const fy = fade(y - yi);
      const x0 = ((xi % n) + n) % n;
      const y0 = ((yi % n) + n) % n;
      const x1 = (x0 + 1) % n;
      const y1 = (y0 + 1) % n;
      const top = lerp(g[y0 * n + x0]!, g[y0 * n + x1]!, fx);
      const bottom = lerp(g[y1 * n + x0]!, g[y1 * n + x1]!, fx);
      sum += a * lerp(top, bottom, fy);
    }
    return sum / norm;
  };
}

/*
  Everything that makes this lesion *this* lesion, derived from the seed only so
  it is identical across the whole scan series.
*/
function lesionIdentity(seed: string) {
  const rand = mulberry32(hashString(`${seed}|identity`));

  // Low harmonics give the lobed outline of a real naevus. Weights are fixed;
  // border irregularity only scales them, so the outline evolves rather than
  // being redrawn.
  const harmonics = [2, 3, 4, 5, 6, 7].map((k) => ({
    k,
    weight: (0.14 + rand() * 0.16) / Math.sqrt(k),
    phase: rand() * Math.PI * 2,
  }));

  const globules = Array.from({ length: 22 }, () => {
    const angle = rand() * Math.PI * 2;
    const dist = Math.sqrt(rand());
    return { angle, dist, size: 0.04 + rand() * 0.08, dark: 0.3 + rand() * 0.4 };
  });

  const hairs = Array.from({ length: 6 }, () => ({
    x0: rand(),
    y0: rand(),
    x2: rand(),
    y2: rand(),
    bow: (rand() * 2 - 1) * 0.28,
    thickness: 0.0011 + rand() * 0.0011,
    shade: 40 + rand() * 34,
  }));

  return {
    harmonics,
    globules,
    hairs,
    stretchAxis: rand() * Math.PI,
    spikeAxis: rand() * Math.PI * 2,
    /* Melanin axis, not per-channel jitter — keeps every tone plausible. */
    tone: 0.2 + rand() * 0.65,
    offsetX: (rand() * 2 - 1) * 0.05,
    offsetY: (rand() * 2 - 1) * 0.05,
    coreAngle: rand() * Math.PI * 2,
    coreDist: 0.2 + rand() * 0.3,
    networkFreq: 7 + rand() * 4,
    networkPhase: rand() * Math.PI * 2,
    glare: [
      { x: 0.2 + rand() * 0.22, y: 0.18 + rand() * 0.2, r: 0.3, a: 0.085 },
      { x: 0.66 + rand() * 0.16, y: 0.7 + rand() * 0.14, r: 0.2, a: 0.05 },
    ],
  };
}

function radiusTable(
  id: ReturnType<typeof lesionIdentity>,
  radius: number,
  irregularity: number,
  asymmetry: number,
  spikes: number,
) {
  const steps = 720;
  const table = new Float32Array(steps);
  for (let i = 0; i < steps; i += 1) {
    const theta = (i / steps) * Math.PI * 2;
    let scale = 1;
    for (const { k, weight, phase } of id.harmonics) {
      scale += weight * irregularity * Math.sin(k * theta + phase);
    }
    scale *= 1 + asymmetry * 0.2 * Math.cos(2 * (theta - id.stretchAxis));
    if (spikes > 0) {
      const lobe = Math.cos(3 * (theta - id.spikeAxis));
      scale += spikes * 0.26 * Math.pow(Math.max(0, lobe), 10);
    }
    table[i] = radius * Math.max(0.4, scale);
  }
  return table;
}

function renderPixels(spec: Required<Omit<DermoscopySpec, "format">>) {
  const { seed, label, diameterMm, irregularity, variegation, asymmetry, view, size } = spec;
  const id = lesionIdentity(seed);

  const skinFbm = makeFbm(mulberry32(hashString(`${seed}|skin`)), 4, 10);
  const textureFbm = makeFbm(mulberry32(hashString(`${seed}|texture`)), 3, 80);
  const pigmentFbm = makeFbm(mulberry32(hashString(`${seed}|pigment`)), 4, 8);
  const detailFbm = makeFbm(mulberry32(hashString(`${seed}|detail`)), 3, 28);

  const pxPerMm = size / FIELD_MM[view];
  const radius = Math.min(size * 0.42, (diameterMm / 2) * pxPerMm);
  const cx = size * (0.5 + id.offsetX);
  const cy = size * (0.5 + id.offsetY);
  const radii = radiusTable(
    id,
    radius,
    irregularity,
    asymmetry,
    label === "MALIGNANT" ? 1 : label === "SUSPICIOUS" ? 0.45 : 0,
  );

  /* Mediterranean skin, light-to-deep along one melanin axis. */
  const skinLight: Rgb = [240, 209, 183];
  const skinDeep: Rgb = [198, 154, 118];
  const skinBase = mixRgb(skinLight, skinDeep, id.tone);

  /* Pigment palette: tan → mid brown → near-black, plus atypical structures. */
  const tan: Rgb = [168, 116, 78];
  const brown: Rgb = [108, 67, 42];
  const dark: Rgb = [46, 27, 18];
  const veil: Rgb = [110, 122, 138];
  const regression: Rgb = [216, 202, 194];
  const erythema: Rgb = [168, 92, 78];

  const veilStrength = Math.max(0, variegation - 0.5) * 2;
  const networkStrength = (1 - irregularity) * (view === "DERMOSCOPIC" ? 0.55 : 0.2);
  const networkFreq = (Math.PI * 2 * id.networkFreq) / Math.max(28, radius);
  const edge = radius * (0.028 + irregularity * 0.055);
  const globuleCount = Math.min(
    id.globules.length,
    5 + Math.round(variegation * 12 + irregularity * 4),
  );

  /* Eccentric hyperpigmented core — the "dark blotch" of an atypical lesion. */
  const coreX = cx + Math.cos(id.coreAngle) * radius * id.coreDist * variegation;
  const coreY = cy + Math.sin(id.coreAngle) * radius * id.coreDist * variegation;

  const data = new Uint8ClampedArray(size * size * 3);
  const half = size / 2;
  const maxDist = Math.hypot(half, half);

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const v = y / size;

      /* --- skin: mottling, erythema, fine texture, criss-cross furrows --- */
      const mottle = skinFbm(u * 1.3, v * 1.3) - 0.5;
      const blush = skinFbm(u * 0.7 + 0.4, v * 0.7 + 0.8) - 0.5;
      const grain = textureFbm(u, v) - 0.5;
      // Skin lines: sine sets warped hard by noise so they read as irregular
      // furrows rather than a woven grid.
      const furrow =
        Math.sin((u + v) * size * 0.13 + mottle * 26 + grain * 4) * 0.6 +
        Math.sin((u - v) * size * 0.11 + blush * 22 - grain * 3) * 0.4;
      let color: Rgb = [
        skinBase[0] + mottle * 18 + blush * 14 + grain * 16 + furrow * 3,
        skinBase[1] + mottle * 15 + blush * 4 + grain * 14 + furrow * 2.5,
        skinBase[2] + mottle * 12 + blush * 2 + grain * 13 + furrow * 2.2,
      ];

      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      const theta = Math.atan2(dy, dx);
      const idx = Math.floor(((theta + Math.PI * 2) % (Math.PI * 2)) / ((Math.PI * 2) / 720));
      const rEdge = radii[idx % 720]!;

      /* Ragged margin — a slow wobble on the cut-off, never a clean circle. */
      const margin = rEdge * (1 + (detailFbm(u * 1.5, v * 1.5) - 0.5) * irregularity * 0.16);
      const inside = 1 - smoothstep(margin - edge, margin + edge, dist);

      if (inside > 0.002) {
        const radial = clamp01(dist / Math.max(1, margin));
        const pig = pigmentFbm(u * 2.4, v * 2.4);
        const fine = detailFbm(u * 5, v * 5);
        const evenness = 1 - variegation;

        /* Benign lesions darken evenly toward the centre; atypical ones blotch. */
        let density = clamp01(
          lerp(0.94 - radial * 0.4, pig * 1.15, variegation * 0.8) +
            (fine - 0.5) * variegation * 0.4,
        );
        const core =
          (1 - smoothstep(radius * 0.15, radius * 0.62, Math.hypot(x - coreX, y - coreY))) *
          variegation;
        density = clamp01(density + core * 0.35);

        let pigment: Rgb =
          density < 0.5 ? mixRgb(tan, brown, density * 2) : mixRgb(brown, dark, (density - 0.5) * 2);

        /* Structures only atypical lesions show. */
        if (veilStrength > 0) {
          const veilMask = clamp01((pigmentFbm(u * 1.7 + 0.31, v * 1.7 + 0.77) - 0.55) * 4.5);
          pigment = mixRgb(pigment, veil, veilMask * veilStrength * 0.5);
          const regressionMask = clamp01((detailFbm(u * 2.1 + 0.6, v * 2.1 + 0.2) - 0.66) * 5);
          pigment = mixRgb(pigment, regression, regressionMask * veilStrength * 0.4);
        }

        /* Reticular pigment network — the hallmark of an ordinary naevus. */
        if (networkStrength > 0) {
          const gx = Math.abs(Math.sin(x * networkFreq + id.networkPhase));
          const gy = Math.abs(Math.sin(y * networkFreq * 0.94 - id.networkPhase));
          const mesh = clamp01(1 - Math.min(gx, gy) * 2.6) * networkStrength * evenness;
          pigment = mixRgb(pigment, dark, mesh * 0.42 * (1 - radial * 0.4));
        }

        for (let g = 0; g < globuleCount; g += 1) {
          const globule = id.globules[g]!;
          const gx = cx + Math.cos(globule.angle) * globule.dist * radius * 0.8;
          const gy = cy + Math.sin(globule.angle) * globule.dist * radius * 0.8;
          const gr = radius * globule.size;
          const gd = Math.hypot(x - gx, y - gy);
          if (gd < gr * 1.6) {
            const soft = 1 - smoothstep(gr * 0.45, gr * 1.5, gd);
            pigment = mixRgb(pigment, dark, soft * globule.dark);
          }
        }

        color = mixRgb(color, pigment, inside * 0.97);
      } else if (label === "MALIGNANT" || label === "SUSPICIOUS") {
        /* Faint inflammatory halo just outside an atypical lesion. */
        const halo = (1 - smoothstep(rEdge, rEdge * 1.45, dist)) * 0.13;
        color = mixRgb(color, erythema, halo);
      }

      const i = (y * size + x) * 3;
      data[i] = color[0]!;
      data[i + 1] = color[1]!;
      data[i + 2] = color[2]!;
    }
  }

  /* --- hairs: thin terminal hairs, same ones in every scan of the series --- */
  const hairCount = view === "CLINICAL" ? 5 : 3;
  for (let h = 0; h < hairCount; h += 1) {
    const hair = id.hairs[h]!;
    const x0 = hair.x0 * size;
    const y0 = hair.y0 * size;
    const x2 = hair.x2 * size;
    const y2 = hair.y2 * size;
    const x1 = (x0 + x2) / 2 + hair.bow * size;
    const y1 = (y0 + y2) / 2 - hair.bow * size;
    const width = hair.thickness * size;
    const shade: Rgb = [hair.shade, hair.shade * 0.72, hair.shade * 0.58];
    const steps = Math.ceil(size * 2);
    const reach = Math.ceil(width * 2 + 1);
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const mt = 1 - t;
      const px = mt * mt * x0 + 2 * mt * t * x1 + t * t * x2;
      const py = mt * mt * y0 + 2 * mt * t * y1 + t * t * y2;
      // Hairs taper out at both ends rather than stopping mid-frame.
      const taper = Math.min(1, Math.sin(Math.PI * t) * 2.2);
      for (let oy = -reach; oy <= reach; oy += 1) {
        for (let ox = -reach; ox <= reach; ox += 1) {
          const qx = Math.round(px) + ox;
          const qy = Math.round(py) + oy;
          if (qx < 0 || qy < 0 || qx >= size || qy >= size) continue;
          const d = Math.hypot(Math.round(px) - px + ox, Math.round(py) - py + oy);
          const alpha = (1 - smoothstep(width * 0.5, width * 1.6, d)) * 0.62 * taper;
          if (alpha <= 0.004) continue;
          const i = (qy * size + qx) * 3;
          data[i] = lerp(data[i]!, shade[0], alpha);
          data[i + 1] = lerp(data[i + 1]!, shade[1], alpha);
          data[i + 2] = lerp(data[i + 2]!, shade[2], alpha);
        }
      }
    }
  }

  /* --- optics: contact-fluid glare, vignette, sensor grain --- */
  const grainRand = mulberry32(hashString(`${seed}|grain|${label}|${diameterMm}`));
  const vignetteStart = view === "DERMOSCOPIC" ? 0.6 : 0.75;
  const vignetteDepth = view === "DERMOSCOPIC" ? 0.3 : 0.12;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const i = (y * size + x) * 3;
      let r = data[i]!;
      let g = data[i + 1]!;
      let b = data[i + 2]!;

      for (const spot of id.glare) {
        const gd = Math.hypot(x - spot.x * size, y - spot.y * size);
        const a = (1 - smoothstep(spot.r * size * 0.2, spot.r * size, gd)) * spot.a;
        if (a > 0) {
          r = lerp(r, 255, a);
          g = lerp(g, 253, a);
          b = lerp(b, 247, a);
        }
      }

      const vd = Math.hypot(x - half, y - half) / maxDist;
      const shade = 1 - smoothstep(vignetteStart, 1, vd) * vignetteDepth;
      const noise = (grainRand() - 0.5) * 6;

      data[i] = r * shade + noise;
      data[i + 1] = g * shade + noise;
      data[i + 2] = b * shade + noise;
    }
  }

  return data;
}

/*
  The seed writes each scan's appearance into its object key, and the image proxy
  reads it back — so a deployment whose bucket was never populated still renders
  the same series as the one the seed uploaded. Identity comes from the
  `lesion_<id>` path segment, appearance from this filename.
*/
export function encodeDermoscopyHint(input: {
  index: number;
  label: RiskLabel;
  diameterMm: number;
  irregularity: number;
  variegation: number;
  asymmetry: number;
  view: "DERMOSCOPIC" | "CLINICAL";
}) {
  const pct = (value: number) => Math.round(clamp01(value) * 100);
  return [
    `s${String(input.index).padStart(2, "0")}`,
    input.label.toLowerCase(),
    `d${Math.round(input.diameterMm * 10)}`,
    `i${pct(input.irregularity)}`,
    `v${pct(input.variegation)}`,
    `a${pct(input.asymmetry)}`,
    input.view === "CLINICAL" ? "clin" : "derm",
  ].join("-");
}

export function decodeDermoscopyHint(objectKey: string): DermoscopySpec | null {
  const segments = objectKey.split("/");
  const lesionSegment = segments.find((segment) => segment.startsWith("lesion_"));
  const fileName = segments.at(-1);
  if (!lesionSegment || !fileName) return null;

  const label = (["benign", "inconclusive", "suspicious", "malignant"] as const).find((name) =>
    fileName.includes(`-${name}-`),
  );
  if (!label) return null;

  const num = (flag: string, scale: number) => {
    const match = new RegExp(`-${flag}(\\d+)(?:-|\\.)`).exec(fileName);
    return match ? Number(match[1]) / scale : undefined;
  };

  return {
    seed: lesionSegment,
    label: label.toUpperCase() as RiskLabel,
    diameterMm: num("d", 10),
    irregularity: num("i", 100),
    variegation: num("v", 100),
    asymmetry: num("a", 100),
    view: fileName.includes("-clin") ? "CLINICAL" : "DERMOSCOPIC",
  };
}

export async function renderDermoscopyImage(spec: DermoscopySpec) {
  const label = spec.label;
  const defaults = DEFAULTS[label];
  const size = spec.size ?? 640;
  const pixels = renderPixels({
    seed: spec.seed,
    label,
    diameterMm: spec.diameterMm ?? defaults.d,
    irregularity: clamp01(spec.irregularity ?? defaults.irr),
    variegation: clamp01(spec.variegation ?? defaults.varg),
    asymmetry: clamp01(spec.asymmetry ?? defaults.asym),
    view: spec.view ?? "DERMOSCOPIC",
    size,
  });

  const pipeline = sharp(Buffer.from(pixels.buffer), {
    raw: { width: size, height: size, channels: 3 },
  })
    // A touch of blur then re-sharpen reads as camera optics rather than
    // procedural noise.
    .blur(0.5)
    .sharpen({ sigma: 0.6 });

  const data =
    (spec.format ?? "webp") === "png"
      ? await pipeline.png().toBuffer()
      : await pipeline.webp({ quality: 86 }).toBuffer();

  return { data, width: size, height: size };
}
