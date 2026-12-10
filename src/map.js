// The map: an atlas plate from the Pacific coast to eastern Europe, with a dot for every place in the family's
// story and a line for every move someone made between two of them.
//
// The plate (coast, lakes, rivers, graticule) is drawn once and moved by the zoom transform.
// Dots, lines and labels are drawn in screen pixels on top, so they keep their size at any
// zoom; places too close together to tell apart merge into one dot until you zoom in.
import { createZoom } from "./zoom.js";

const NS = "http://www.w3.org/2000/svg";
const el = (tag, attrs = {}, parent = null) => {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) n.setAttribute(k, v);
  if (parent) parent.appendChild(n);
  return n;
};

const mercator = (lat) => (Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) * 180) / Math.PI;
const rad = Math.PI / 180;

const LABEL_FONT = '500 13.5px Fraunces, "Iowan Old Style", Georgia, serif';
const LEG_STEP = 520;      // ms between the legs of a journey as it draws itself
const LEG_DRAW = 700;      // ms each leg takes to draw
const CLOSE_UP = 12;       // how far "show me this person" may zoom in
const NEIGHBOURHOOD = 1.2; // zoom for a single place: wide enough to see where in the world it is

export function createMap(svg, family, handlers = {}) {
  const places = family.places.filter(p => p.people.length || p.note);
  let atlas = null;          // { west, north, unit, grain, width, height, land, lakes, rivers }
  let loading = null;
  let selection = null;      // { person, line: Set, since } | { place } | null
  let clusters = [];
  let links = [];            // lines between clusters: { a, b, people: Set, moves, el }
  let home = new Map();      // place → the cluster it is currently part of
  let marks = new Map();     // cluster key → its elements on screen, { el, text }
  let signature = "";
  let base = null;           // the transform the overlay was last laid out for

  const world = el("g", { class: "map-world" }, svg);
  const overlay = el("g", { class: "map-overlay" }, svg);
  const gMoves = el("g", { class: "map-moves" }, overlay);
  const gLegs = el("g", { class: "map-legs" }, overlay);
  const gPlaces = el("g", { class: "map-places" }, overlay);

  const zoom = createZoom(svg, world, { minK: 0.02, maxK: 16, maxFitK: 16, smooth: true, onChange: () => draw() });

  // ── Projection ───────────────────────────────────────────────────────────────
  const project = (lon, lat) => [(lon - atlas.west) * atlas.unit, (mercator(atlas.north) - mercator(lat)) * atlas.unit];
  const weight = (n) => (n ? 3.2 + 1.45 * Math.sqrt(n) : 2.6); // dot radius for n people

  /** Fetch the coastline and draw the plate. Safe to call more than once. */
  function load() {
    loading ??= fetch("vendor/atlas.json")
      .then(res => { if (!res.ok) throw new Error(`Could not load the map's coastline (HTTP ${res.status}).`); return res.json(); })
      .then(data => {
        atlas = data;
        for (const p of places) [p.x, p.y] = project(p.lon, p.lat);
        drawPlate();
      });
    return loading;
  }

  function drawPlate() {
    const { width: W, height: H } = atlas;
    const defs = el("defs", {}, world);
    el("rect", { x: 0, y: 0, width: W, height: H }, el("clipPath", { id: "plate-clip" }, defs));
    const plate = el("g", { "clip-path": "url(#plate-clip)" }, world);

    // Graticule every ten degrees; land is painted over it, so it only shows at sea.
    let grid = "";
    for (let lon = Math.ceil(atlas.west / 10) * 10; lon < atlas.west + W / atlas.unit; lon += 10) grid += `M${project(lon, 0)[0]} 0V${H}`;
    for (let lat = -80; lat <= 80; lat += 10) { const y = project(0, lat)[1]; if (y > 0 && y < H) grid += `M0 ${y}H${W}`; }
    el("path", { class: "graticule", d: grid }, plate);

    // The outlines are stored `grain` times finer than plate units.
    const fine = el("g", { transform: `scale(${1 / atlas.grain})` }, plate);
    // The engraver's trick: soft, wide strokes under the land read as shallows along the coast.
    el("path", { class: "shore shore-far", d: atlas.land }, fine);
    el("path", { class: "shore shore-near", d: atlas.land }, fine);
    el("path", { class: "land", d: atlas.land, "fill-rule": "evenodd" }, fine);
    el("path", { class: "rivers", d: atlas.rivers }, fine);
    el("path", { class: "lakes", d: atlas.lakes, "fill-rule": "evenodd" }, fine);

    const [sx, sy] = project(-44, 31);
    const sea = el("text", { class: "sea-name", x: sx, y: sy, "text-anchor": "middle" }, plate);
    sea.textContent = "Atlantic Ocean";

    el("rect", { class: "plate-frame", x: 0, y: 0, width: W, height: H }, world);
    el("rect", { class: "plate-frame outer", x: -60, y: -60, width: W + 120, height: H + 120 }, world);
  }

  // ── Clusters ─────────────────────────────────────────────────────────────────
  /** Merge places whose dots would touch at zoom k. Returns clusters in plate coordinates. */
  function clusterAt(k) {
    let list = places.map(p => {
      const w = p.people.length + 0.5;
      return { members: [p], people: new Set(p.people), w, x: p.x, y: p.y, lon: p.lon, lat: p.lat, r: weight(p.people.length) };
    });
    for (;;) {
      let best = null, bestGap = 0;
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        const gap = Math.hypot(a.x - b.x, a.y - b.y) * k - (a.r + b.r + 5);
        if (gap < bestGap) { bestGap = gap; best = [i, j]; }
      }
      if (!best) break;
      const [i, j] = best, a = list[i], b = list[j], w = a.w + b.w;
      const people = new Set([...a.people, ...b.people]);
      const merged = {
        members: [...a.members, ...b.members], people, w,
        x: (a.x * a.w + b.x * b.w) / w, y: (a.y * a.w + b.y * b.w) / w,
        lon: (a.lon * a.w + b.lon * b.w) / w, lat: (a.lat * a.w + b.lat * b.w) / w,
        r: weight(people.size),
      };
      list = list.filter((_, n) => n !== i && n !== j);
      list.push(merged);
    }
    for (const c of list) {
      c.members.sort((a, b) => b.people.length - a.people.length || a.key.localeCompare(b.key));
      c.key = c.members.map(p => p.key).sort().join("|");
      c.label = clusterName(c);
    }
    return list.sort((a, b) => b.people.size - a.people.size || a.key.localeCompare(b.key));
  }

  /** "Jersey City" for one place; "New Jersey & New York" for several. */
  function clusterName(c) {
    if (c.members.length === 1) return c.members[0].name;
    const tally = new Map();
    for (const p of c.members) { const area = p.area || p.name; tally.set(area, (tally.get(area) ?? 0) + p.people.length + 0.5); }
    const areas = [...tally].sort((a, b) => b[1] - a[1]).map(([name]) => name);
    if (areas.length === 1) return areas[0];
    if (areas.length === 2) return `${areas[0]} & ${areas[1]}`;
    return `${areas[0]} & nearby`;
  }

  // ── Drawing the overlay ──────────────────────────────────────────────────────
  function draw() {
    if (!atlas || svg.hasAttribute("hidden")) return;
    const t = zoom.transform;
    // A pan moves everything by the same amount: slide the overlay instead of redoing it.
    if (base && base.k === t.k) { overlay.setAttribute("transform", `translate(${t.tx - base.tx} ${t.ty - base.ty})`); return; }
    base = { ...t };
    overlay.removeAttribute("transform");
    svg.classList.toggle("far", t.k < 0.3);

    clusters = clusterAt(t.k);
    for (const c of clusters) { c.sx = t.tx + t.k * c.x; c.sy = t.ty + t.k * c.y; }
    home = new Map();
    for (const c of clusters) for (const p of c.members) home.set(p, c);
    const next = clusters.map(c => c.key).join("‖");
    if (next !== signature) { signature = next; build(); }
    for (const c of clusters) Object.assign(c, marks.get(c.key));
    position();
  }

  /** Recreate the dots and lines (the set of clusters changed). */
  function build() {
    const focused = document.activeElement?.closest?.(".place")?.dataset.key;
    gPlaces.textContent = "";
    gMoves.textContent = "";
    marks = new Map();

    // One line per pair of clusters, however many moves run between them. A line remembers
    // one place at each end; `home` says which cluster that place is in right now.
    const pairs = new Map();
    for (const m of family.moves) {
      const a = home.get(m.a), b = home.get(m.b);
      if (!a || !b || a === b) continue;
      const [first, second] = a.key < b.key ? [m.a, m.b] : [m.b, m.a];
      const key = `${home.get(first).key}→${home.get(second).key}`;
      if (!pairs.has(key)) pairs.set(key, { a: first, b: second, people: new Set(), moves: [] });
      const link = pairs.get(key);
      link.moves.push(m);
      for (const id of m.people) link.people.add(id);
    }
    links = [...pairs.values()];
    for (const link of links) {
      link.el = el("path", { class: "move", "stroke-width": Math.min(3.2, 1.1 + 0.45 * (link.people.size - 1)) }, gMoves);
    }

    for (const c of clusters) {
      const single = c.members.length === 1 ? c.members[0] : null;
      const cls = ["place"];
      if (!single) cls.push("cluster");
      if (single?.region) cls.push("region");
      if (!c.people.size) cls.push("storied");
      const g = el("g", { class: cls.join(" "), tabindex: 0, role: "button", "data-key": c.key, "aria-label": describe(c).title + ", " + describe(c).sub }, gPlaces);
      el("circle", { class: "hit", r: Math.max(c.r + 7, 14) }, g);
      if (!single) el("circle", { class: "ring", r: c.r + 4 }, g);
      el("circle", { class: "dot", r: c.r }, g);
      const text = el("text", { class: "place-name" }, g);
      text.textContent = c.label;
      marks.set(c.key, { el: g, text });

      const act = () => { if (single) handlers.onPlace?.(single); else lookCloser(c); };
      g.addEventListener("click", (e) => { e.stopPropagation(); if (!zoom.wasDrag()) act(); });
      g.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); act(); } });
      g.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") handlers.onHover?.(describe(c), g.querySelector(".dot")); });
      g.addEventListener("pointerleave", () => handlers.onHover?.(null));
      g.addEventListener("focus", () => handlers.onHover?.(describe(c), g.querySelector(".dot")));
      g.addEventListener("blur", () => handlers.onHover?.(null));
      if (focused === c.key) g.focus({ preventScroll: true });
    }
  }

  /** What the tooltip says about a dot. */
  function describe(c) {
    const n = c.people.size;
    const who = `${n} ${n === 1 ? "person" : "people"}`;
    if (c.members.length > 1) return { title: c.label, sub: `${c.members.length} places, ${who}`, note: "Click to look closer" };
    const p = c.members[0];
    if (!n) return { title: p.name, sub: p.area, note: "A place from before the tree begins" };
    return { title: p.name, sub: [p.area, who].filter(Boolean).join(", "), note: p.region ? "Only the region is recorded" : "" };
  }

  /** Move the dots, lines and labels to where the current zoom puts them. */
  function position() {
    for (const c of clusters) c.el.setAttribute("transform", `translate(${c.sx} ${c.sy})`);
    for (const link of links) link.el.setAttribute("d", curve(home.get(link.a), home.get(link.b)));
    placeLabels();
    paint();
    drawLegs();
  }

  /**
   * The line between two clusters: a curve through the midpoint of the great circle between
   * them, lifted a little more so that short hops bend too. Always computed west-to-east so
   * that a line and its return trip coincide.
   */
  function curve(from, to) {
    const flip = from.sx > to.sx || (from.sx === to.sx && from.sy > to.sy);
    const [a, b] = flip ? [to, from] : [from, to];
    const [x, y] = geodesicMid(a, b);
    const mx = base.tx + base.k * x, my = base.ty + base.k * y;
    const len = Math.hypot(b.sx - a.sx, b.sy - a.sy) || 1;
    const lift = Math.min(0.07 * len, 9);
    const px = mx + ((b.sy - a.sy) / len) * lift, py = my - ((b.sx - a.sx) / len) * lift;
    const cx = 2 * px - (a.sx + b.sx) / 2, cy = 2 * py - (a.sy + b.sy) / 2;
    const f = (n) => n.toFixed(1);
    return `M${f(from.sx)} ${f(from.sy)}Q${f(cx)} ${f(cy)} ${f(to.sx)} ${f(to.sy)}`;
  }

  /** Plate position of the point halfway along the great circle from a to b. */
  function geodesicMid(a, b) {
    const v = (c) => [Math.cos(c.lat * rad) * Math.cos(c.lon * rad), Math.cos(c.lat * rad) * Math.sin(c.lon * rad), Math.sin(c.lat * rad)];
    const p = v(a), q = v(b);
    const m = [p[0] + q[0], p[1] + q[1], p[2] + q[2]];
    const lon = Math.atan2(m[1], m[0]) / rad, lat = Math.atan2(m[2], Math.hypot(m[0], m[1])) / rad;
    return project(lon, lat);
  }

  // ── Labels ───────────────────────────────────────────────────────────────────
  const ruler = document.createElement("canvas").getContext("2d");
  const measure = (text) => { ruler.font = LABEL_FONT; return ruler.measureText(text).width; };

  /** Put each name beside its dot, on whichever side is free; hide it if no side is. */
  function placeLabels() {
    const v = zoom.visible;
    const onScreen = clusters.filter(c => c.sx > v.x && c.sx < v.x + v.w && c.sy > v.y && c.sy < v.y + v.h);
    const pool = onScreen.length ? onScreen : clusters;
    const midX = pool.reduce((s, c) => s + c.sx * c.w, 0) / pool.reduce((s, c) => s + c.w, 0);
    const taken = clusters.map(c => ({ x0: c.sx - c.r - 2, y0: c.sy - c.r - 2, x1: c.sx + c.r + 2, y1: c.sy + c.r + 2, owner: c }));
    // Controls floating over the map (the zoom buttons, the key) are in the way too.
    const frame = svg.getBoundingClientRect();
    for (const r of handlers.obstacles?.() ?? []) taken.push({ x0: r.left - frame.left, y0: r.top - frame.top, x1: r.right - frame.left, y1: r.bottom - frame.top, owner: null });
    const inView = (c) => c.sx > v.x && c.sx < v.x + v.w && c.sy > v.y && c.sy < v.y + v.h;
    // A name is in the way if it covers a dot or another name, or runs off the edge of the window.
    const hits = (box, owner) => (inView(owner) && (box.x0 < v.x + 4 || box.x1 > v.x + v.w - 4))
      || taken.some(t => t.owner !== owner && box.x0 < t.x1 && box.x1 > t.x0 && box.y0 < t.y1 && box.y1 > t.y0);
    const sides = {
      right: (c, w) => ({ x: c.r + 7, y: 4.5, anchor: "start", x0: c.sx + c.r + 5, x1: c.sx + c.r + 9 + w, y0: c.sy - 8, y1: c.sy + 8 }),
      left: (c, w) => ({ x: -c.r - 7, y: 4.5, anchor: "end", x0: c.sx - c.r - 9 - w, x1: c.sx - c.r - 5, y0: c.sy - 8, y1: c.sy + 8 }),
      below: (c, w) => ({ x: 0, y: c.r + 16, anchor: "middle", x0: c.sx - w / 2 - 2, x1: c.sx + w / 2 + 2, y0: c.sy + c.r + 3, y1: c.sy + c.r + 20 }),
      above: (c, w) => ({ x: 0, y: -c.r - 7, anchor: "middle", x0: c.sx - w / 2 - 2, x1: c.sx + w / 2 + 2, y0: c.sy - c.r - 21, y1: c.sy - c.r - 4 }),
    };
    for (const c of clusters) {
      const w = measure(c.label);
      const outward = c.sx < midX ? ["left", "right"] : ["right", "left"]; // names point away from the middle, where the lines run
      const order = [...outward, "below", "above"];
      let chosen = null;
      for (const side of order) {
        const box = sides[side](c, w);
        if (!hits(box, c)) { chosen = { side, box }; break; }
      }
      // The biggest dots always get their name, even if it has to sit on something.
      if (!chosen && c === clusters[0]) chosen = { side: outward[0], box: sides[outward[0]](c, w) };
      c.text.toggleAttribute("hidden", !chosen);
      c.el.classList.toggle("unnamed", !chosen);
      if (!chosen) continue;
      const { box } = chosen;
      c.text.setAttribute("x", box.x); c.text.setAttribute("y", box.y); c.text.setAttribute("text-anchor", box.anchor);
      taken.push({ ...box, owner: c });
    }
  }

  // ── Selection ────────────────────────────────────────────────────────────────
  /** Light up one person's places and their direct line's; dim the rest. */
  function selectPerson(id, line) {
    selection = id ? { person: family.people.get(id), line, since: performance.now() } : null;
    if (clusters.length) { paint(); drawLegs(); }
  }

  function selectPlace(place) {
    selection = place ? { place } : null;
    if (clusters.length) { paint(); drawLegs(); }
  }

  function paint() {
    const person = selection?.person, place = selection?.place;
    const own = new Set(person ? person.stops.map(s => s.place).filter(Boolean) : []);
    for (const c of clusters) {
      const mine = c.members.some(p => own.has(p));
      c.el.classList.toggle("own", mine);
      c.el.classList.toggle("selected", Boolean(place && c.members.includes(place)));
      c.el.classList.toggle("dim", Boolean(person) && !mine && ![...c.people].some(id => selection.line.has(id)));
    }
    for (const link of links) {
      let lit = true;
      if (person) lit = [...link.people].some(id => selection.line.has(id));
      else if (place) lit = link.moves.some(m => m.a === place || m.b === place);
      link.el.classList.toggle("dim", !lit);
      link.el.classList.toggle("lit", Boolean(place) && lit);
    }
  }

  /** The selected person's own journey, drawn leg by leg in the order they lived it. */
  function drawLegs() {
    gLegs.textContent = "";
    const person = selection?.person;
    if (!person) return;
    const route = [];
    for (const s of person.stops) {
      const c = s.place && home.get(s.place);
      if (c && route[route.length - 1] !== c) route.push(c);
    }
    const elapsed = performance.now() - selection.since;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (let i = 1; i < route.length; i++) {
      const path = el("path", { class: "leg", d: curve(route[i - 1], route[i]), pathLength: 1 }, gLegs);
      const delay = (i - 1) * LEG_STEP - elapsed;
      if (!still && delay + LEG_DRAW > 0) { path.classList.add("drawing"); path.style.animationDelay = `${Math.round(delay)}ms`; }
    }
  }

  // ── Moving the view ──────────────────────────────────────────────────────────
  const padding = () => (svg.clientWidth < 760 ? 44 : 96);
  const boundsOf = (list) => {
    const xs = list.map(p => p.x), ys = list.map(p => p.y);
    const x = Math.min(...xs), y = Math.min(...ys);
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
  };

  function fitAll(animate = true) {
    if (!atlas) return;
    const peopled = places.filter(p => p.people.length);
    // Frame the lines as well as the dots: the long ones rise well north of either end.
    const crests = family.moves.map(m => { const [x, y] = geodesicMid(m.a, m.b); return { x, y }; });
    zoom.fit(boundsOf([...(peopled.length ? peopled : places), ...crests]), padding(), animate);
  }

  /** Bring a person's whole journey into view. Returns false if none of their places is on the map. */
  function focusPerson(id, animate = true) {
    const stops = family.people.get(id)?.stops.map(s => s.place).filter(Boolean) ?? [];
    if (!atlas || !stops.length) return false;
    const b = boundsOf(stops);
    if (b.width || b.height) zoom.fit(b, padding() + 20, animate, CLOSE_UP);
    else focusPlace(stops[0], animate);
    return true;
  }

  /** Centre on one place, zooming in until it stands apart from its neighbours. */
  function focusPlace(place, animate = true) {
    if (!atlas) return;
    let k = Math.max(zoom.scale, NEIGHBOURHOOD);
    while (k < 16 && clusterAt(k).find(c => c.members.includes(place)).members.length > 1) k *= 1.3;
    zoom.centerOn(place.x, place.y, Math.min(16, k), animate);
  }

  /** Zoom in on a merged dot until its places separate. */
  function lookCloser(c) {
    handlers.onHover?.(null);
    zoom.fit(boundsOf(c.members), padding() + 30, true);
  }

  svg.addEventListener("click", (e) => { if (!e.target.closest(".place") && !zoom.wasDrag()) handlers.onBackground?.(); });
  document.fonts?.ready.then(() => { base = null; draw(); });

  return {
    load, zoom, fitAll, focusPerson, focusPlace, selectPerson, selectPlace,
    /** Redo the overlay from scratch (after the map is shown or the window changes). */
    refresh() { base = null; draw(); },
    get placeCount() { return places.length; },
  };
}
