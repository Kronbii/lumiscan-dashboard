import "server-only";

import {
  decodeDermoscopyHint,
  renderDermoscopyImage,
  type RiskLabel,
} from "@/server/storage/dermoscopy";

/*
  Demo placeholder generator. Seed scan-image rows can point at bytes that are
  absent (a hosted deployment whose bucket was never populated) or a 1×1 stub
  (older local seeds) — so lesion pictures would render blank. Rather than mirror
  image bytes between environments (the storage credentials are write-only), the
  image proxy re-renders the image in-process from the object key: the seed
  encodes lesion identity and the scan's recorded metrics into that key, so the
  fallback reproduces the same series the seed uploaded. Same key → same image
  everywhere.

  This is prototype-only behavior: it fabricates illustrative imagery for
  synthetic seed lesions. A real clinical deployment must NOT generate stand-in
  images — it should surface a genuine "image unavailable" state instead.
*/

const FALLBACK_LABELS: RiskLabel[] = ["BENIGN", "INCONCLUSIVE", "SUSPICIOUS", "MALIGNANT"];

function hashString(value: string) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < value.length; i += 1) {
    h = Math.imul(h ^ value.charCodeAt(i), 16777619);
  }
  return h >>> 0;
}

export async function renderScanImage(input: {
  seed: string;
  label?: string | null;
  webp: boolean;
}): Promise<Buffer> {
  const format = input.webp ? "webp" : "png";

  // Keys written by the demo seed carry the whole appearance of the scan.
  const hinted = decodeDermoscopyHint(input.seed);
  if (hinted) {
    return (await renderDermoscopyImage({ ...hinted, format })).data;
  }

  // Anything else (e.g. a real upload whose bytes went missing): keep lesion
  // identity stable from the key, and lean on the label if one was passed.
  const label =
    input.label && FALLBACK_LABELS.includes(input.label as RiskLabel)
      ? (input.label as RiskLabel)
      : FALLBACK_LABELS[hashString(input.seed) % FALLBACK_LABELS.length]!;
  const lesionSeed =
    input.seed.split("/").find((segment) => segment.startsWith("lesion_")) ?? input.seed;

  return (await renderDermoscopyImage({ seed: lesionSeed, label, format })).data;
}
