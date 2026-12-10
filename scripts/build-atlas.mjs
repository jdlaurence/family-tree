#!/usr/bin/env node
// Builds vendor/atlas.json, the coastlines, lakes and rivers drawn behind the map.
//
// The site never runs this; the finished file is committed. Run it again only if the family
// turns up somewhere new and the coast there looks too rough when zoomed in: detail is kept
// near the places listed in family.yaml and thinned out everywhere else, which is what keeps
// the file small.
//
//   node scripts/build-atlas.mjs            (downloads Natural Earth into a temp folder)
//   node scripts/build-atlas.mjs <folder>   (reuses .geojson files already in <folder>)
//
// Source: Natural Earth 1:10m physical vectors (naturalearthdata.com), public domain.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseFamily } from "../src/data.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cache = process.argv[2] ? resolve(process.argv[2]) : join(tmpdir(), "family-tree-natural-earth");
const SOURCE = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/";

// The plate: North America, the North Atlantic and Europe, in a Mercator projection. One plate unit
// is a hundredth of a degree of longitude (src/map.js uses the same numbers to place the
// dots). The outlines are stored as whole numbers GRAIN times finer than that, about 50 m.
const PLATE = { west: -138, east: 62, south: -2, north: 76 };
const UNIT = 100;
const GRAIN = 20;
const MARGIN = 1; // degrees of extra coast kept outside the frame, so no cut edge shows

const mercator = (lat) => (Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) * 180) / Math.PI;
const project = ([lon, lat]) => [(lon - PLATE.west) * UNIT, (mercator(PLATE.north) - mercator(lat)) * UNIT];

// How much a line may be straightened, in plate units, given the distance to the nearest
// family place: fine within a degree, then coarser with distance.
const NEAR = 1 * UNIT, FINE = 0.0012 * UNIT, COARSE = 0.05 * UNIT, SLOPE = 0.0025;
const tolerance = (d) => Math.min(COARSE, FINE + Math.max(0, d - NEAR) * SLOPE);
// Within this distance of a family place the source data's corners are rounded off, because
// the map can be zoomed in far enough there to see that the coast is made of straight pieces.
const ROUNDED = 0.7 * UNIT;

async function load(name) {
  const file = join(cache, `${name}.geojson`);
  if (!existsSync(file)) {
    mkdirSync(cache, { recursive: true });
    process.stdout.write(`  downloading ${name}…\n`);
    const res = await fetch(SOURCE + `${name}.geojson`);
    if (!res.ok) throw new Error(`Could not download ${name} (HTTP ${res.status}).`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  return JSON.parse(readFileSync(file, "utf8")).features.filter(f => f.geometry);
}

const family = parseFamily(readFileSync(join(root, "family.yaml"), "utf8"));
const anchors = family.places.map(p => project([p.lon, p.lat]));
if (!anchors.length) { console.error('✗ family.yaml has no "places:" yet, so there is nothing to build a map around.'); process.exit(1); }
const distance = ([x, y]) => { let best = Infinity; for (const [ax, ay] of anchors) best = Math.min(best, Math.hypot(x - ax, y - ay)); return best; };

const box = { w: PLATE.west - MARGIN, e: PLATE.east + MARGIN, s: PLATE.south - MARGIN, n: PLATE.north + MARGIN };
const inside = ([lon, lat]) => lon >= box.w && lon <= box.e && lat >= box.s && lat <= box.n;

/** Sutherland–Hodgman: clip a closed ring to the box. */
function clipRing(ring) {
  const edges = [
    [p => p[0] >= box.w, (a, b) => [box.w, a[1] + ((b[1] - a[1]) * (box.w - a[0])) / (b[0] - a[0])]],
    [p => p[0] <= box.e, (a, b) => [box.e, a[1] + ((b[1] - a[1]) * (box.e - a[0])) / (b[0] - a[0])]],
    [p => p[1] >= box.s, (a, b) => [a[0] + ((b[0] - a[0]) * (box.s - a[1])) / (b[1] - a[1]), box.s]],
    [p => p[1] <= box.n, (a, b) => [a[0] + ((b[0] - a[0]) * (box.n - a[1])) / (b[1] - a[1]), box.n]],
  ];
  let out = ring;
  for (const [keep, cut] of edges) {
    const src = out; out = [];
    for (let i = 0; i < src.length; i++) {
      const a = src[i], b = src[(i + 1) % src.length];
      if (keep(a)) { out.push(a); if (!keep(b)) out.push(cut(a, b)); }
      else if (keep(b)) out.push(cut(a, b));
    }
    if (out.length < 3) return [];
  }
  return out;
}

/** Split a line wherever it leaves the box. */
function clipLine(line) {
  const parts = []; let run = [];
  for (const p of line) { if (inside(p)) run.push(p); else { if (run.length > 1) parts.push(run); run = []; } }
  if (run.length > 1) parts.push(run);
  return parts;
}

/** Douglas–Peucker with a tolerance that varies from point to point. Keeps both ends. */
function simplify(pts) {
  const tol = pts.map(p => tolerance(distance(p)));
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop();
    if (j - i < 2) continue;
    const [ax, ay] = pts[i], [bx, by] = pts[j];
    const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1e-9;
    let worst = 0, at = -1;
    for (let m = i + 1; m < j; m++) {
      const off = Math.abs((pts[m][0] - ax) * dy - (pts[m][1] - ay) * dx) / len;
      const score = off / tol[m];
      if (score > worst) { worst = score; at = m; }
    }
    if (worst > 1) { keep[at] = 1; stack.push([i, at], [at, j]); }
  }
  return pts.filter((_, i) => keep[i]);
}

/**
 * Chaikin corner-cutting, applied only to corners near a family place: each such corner is
 * replaced by two points a quarter of the way along its two sides. Twice over gives a curve.
 */
function round(pts, closed) {
  for (let pass = 0; pass < 2; pass++) {
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const ends = !closed && (i === 0 || i === pts.length - 1);
      if (ends || distance(p) > ROUNDED) { out.push(p); continue; }
      const a = pts[(i - 1 + pts.length) % pts.length], b = pts[(i + 1) % pts.length];
      out.push([p[0] + (a[0] - p[0]) / 4, p[1] + (a[1] - p[1]) / 4], [p[0] + (b[0] - p[0]) / 4, p[1] + (b[1] - p[1]) / 4]);
    }
    pts = out;
  }
  return pts;
}

/** Simplify a closed ring; returns null if nothing worth drawing is left. */
function simplifyRing(ring) {
  const pts = ring.map(project);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of pts) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const size = Math.hypot(maxX - minX, maxY - minY);
  if (size < 2.5 * tolerance(distance([(minX + maxX) / 2, (minY + maxY) / 2]))) return null; // an islet too small to see here
  // Cut the ring at its two extreme points so each half has fixed ends.
  let far = 0, farD = -1;
  for (let i = 1; i < pts.length; i++) { const d = Math.hypot(pts[i][0] - pts[0][0], pts[i][1] - pts[0][1]); if (d > farD) { farD = d; far = i; } }
  const a = simplify(pts.slice(0, far + 1)), b = simplify([...pts.slice(far), pts[0]]);
  const out = [...a, ...b.slice(1, -1)];
  return out.length >= 3 ? round(out, true) : null;
}

/** Whole-number relative path data: "M12 40l3-2 5 1…". */
function pathData(lines, closed) {
  let d = "", count = 0;
  for (const line of lines) {
    let px = Math.round(line[0][0] * GRAIN), py = Math.round(line[0][1] * GRAIN);
    let seg = `M${px} ${py}`, n = 1;
    for (let i = 1; i < line.length; i++) {
      const x = Math.round(line[i][0] * GRAIN), y = Math.round(line[i][1] * GRAIN);
      const dx = x - px, dy = y - py;
      if (!dx && !dy) continue;
      seg += `${n === 1 ? "l" : dx < 0 ? "" : " "}${dx}${dy < 0 ? "" : " "}${dy}`;
      px = x; py = y; n++;
    }
    if (n < (closed ? 3 : 2)) continue;
    d += seg + (closed ? "z" : "");
    count += n;
  }
  return { d, count };
}

const rings = (features) => features.flatMap(f => (f.geometry.type === "Polygon" ? [f.geometry.coordinates] : f.geometry.coordinates).flat());
const lines = (features) => features.flatMap(f => (f.geometry.type === "LineString" ? [f.geometry.coordinates] : f.geometry.coordinates));
const touchesBox = (ring) => ring.some(inside);

console.log("Building vendor/atlas.json");

const land = rings(await load("ne_10m_land")).filter(touchesBox).map(clipRing).filter(r => r.length).map(simplifyRing).filter(Boolean);

// Lakes: the big ones anywhere, smaller ones only near the family's places.
const lakes = (await load("ne_10m_lakes"))
  .filter(f => f.properties.scalerank <= 1 || rings([f]).some(r => r.some(p => inside(p) && distance(project(p)) < 2.5 * UNIT)))
  .flatMap(f => rings([f])).filter(touchesBox).map(clipRing).filter(r => r.length).map(simplifyRing).filter(Boolean);

// Rivers: the great ones anywhere, lesser ones only where they pass near a family place.
const rivers = (await load("ne_10m_rivers_lake_centerlines"))
  .filter(f => f.properties.scalerank <= 4 || lines([f]).some(l => l.some(p => inside(p) && distance(project(p)) < 1.5 * UNIT)))
  .flatMap(f => lines([f])).flatMap(clipLine).map(l => simplify(l.map(project))).filter(l => l.length > 1).map(l => round(l, false));

const out = {
  about: "Coastlines, lakes and rivers from Natural Earth 1:10m (public domain), simplified by scripts/build-atlas.mjs.",
  west: PLATE.west, north: PLATE.north, unit: UNIT, grain: GRAIN,
  width: Math.round((PLATE.east - PLATE.west) * UNIT),
  height: Math.round((mercator(PLATE.north) - mercator(PLATE.south)) * UNIT),
};
for (const [name, shapes, closed] of [["land", land, true], ["lakes", lakes, true], ["rivers", rivers, false]]) {
  const { d, count } = pathData(shapes, closed);
  out[name] = d;
  console.log(`  ${name}: ${shapes.length} shapes, ${count} points, ${(d.length / 1024).toFixed(0)} KB`);
}
const file = join(root, "vendor", "atlas.json");
writeFileSync(file, JSON.stringify(out) + "\n");
console.log(`✓ wrote vendor/atlas.json (${(readFileSync(file).length / 1024).toFixed(0)} KB)`);
