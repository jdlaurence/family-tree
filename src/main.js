import config from "../config.js";
import { gate } from "./gate.js";
import { loadFamily, FamilyDataError, directLine } from "./data.js";
import { computeLayout } from "./layout.js";
import { renderTree } from "./tree.js";
import { createZoom } from "./zoom.js";
import { createPanel } from "./panel.js";
import { createSearch } from "./search.js";
import { createMap } from "./map.js";
import { formatSpan } from "./dates.js";

const $ = (sel) => document.querySelector(sel);
const isNarrow = () => window.matchMedia("(max-width: 760px)").matches;

async function boot() {
  document.title = config.siteTitle;
  $("#gate-title").textContent = config.siteTitle;
  $("#site-title").textContent = config.siteTitle;

  await gate(config, $("#gate"));

  let family;
  try {
    family = await loadFamily(config.dataFile);
  } catch (e) {
    showError(e);
    return;
  }
  if (family.title) { document.title = family.title; $("#site-title").textContent = family.title; }
  if (family.warnings.length) console.warn("family.yaml warnings:\n" + family.warnings.map(w => " • " + w.message).join("\n"));

  const svg = $("#tree");
  const viewport = $("#viewport");
  const tooltip = $("#tooltip");
  const panelEl = $("#panel");
  const app = $("#app");

  let layout;
  try {
    layout = computeLayout(family);
  } catch (e) {
    showError(new FamilyDataError([{ id: null, message: e.message }]));
    return;
  }

  const mapEl = $("#map");
  let view = "tree"; // or "map"
  let mapShown = false;

  const zoom = createZoom(svg, viewport);
  const tree = renderTree(viewport, family, layout, {
    onSelect: (id) => { if (!zoom.wasDrag()) select(id, { center: true }); },
    onHover: (id, g) => hover(id, g),
  });
  // The map needs at least one place with coordinates in family.yaml; without any, the site is just the tree.
  const map = family.places.length ? createMap(mapEl, family, {
    onPlace: (place) => selectPlace(place),
    onHover: (info, dot) => (info ? showTip(info.title, info.sub, info.note, dot.getBoundingClientRect()) : hover(null)),
    onBackground: () => select(null),
    obstacles: () => [$(".toolbar"), $("#legend")].filter(n => !n.hidden).map(n => n.getBoundingClientRect()),
  }) : null;
  const panel = createPanel(panelEl, family, {
    onClose: () => select(null),
    onNavigate: (id) => select(id, { center: true }),
    onPlace: (place) => { if (place) selectPlace(place, { center: true }); },
  });
  createSearch($("#search"), $("#search-results"), family, (id) => select(id, { center: true }));

  $("#count").textContent = `${family.list.length} ${family.list.length === 1 ? "person" : "people"}`;
  const activeZoom = () => (view === "map" ? map.zoom : zoom);
  $("#zoom-in").addEventListener("click", () => activeZoom().zoomBy(1.4));
  $("#zoom-out").addEventListener("click", () => activeZoom().zoomBy(1 / 1.4));
  $("#zoom-fit").addEventListener("click", () => (view === "map" ? map.fitAll() : fitAll()));
  $("#view-tree").addEventListener("click", () => setView("tree"));
  $("#view-map").addEventListener("click", () => setView("map"));
  $("#views").hidden = !map;
  svg.addEventListener("click", (e) => { if (!e.target.closest(".person") && !zoom.wasDrag()) select(null); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && (panel.current || panel.place)) select(null); });
  window.addEventListener("hashchange", () => route(readHash()));
  window.addEventListener("resize", () => updateInset());

  app.hidden = false;
  requestAnimationFrame(() => {
    updateInset();
    const start = readHash();
    fitAll(false);
    if (start.view === "map") setView("map", { person: start.id });
    else if (start.id) {
      select(start.id);          // opens the panel first, so the visible area is known
      focusOn(start.id, false);
    } else if (config.rootPersonId && family.people.has(config.rootPersonId)) {
      const pos = layout.positions.get(config.rootPersonId);
      zoom.centerOn(pos.x, pos.y + layout.metrics.nodeH / 2, 1, false);
    }
    showHint();
  });

  // ── behaviours ───────────────────────────────────────────────────────────────
  function fitAll(animate = true) { zoom.fit(layout.bounds, isNarrow() ? 24 : 56, animate); }

  /** The address says which view is open and who is selected: #lois-laurence, #map, #map/lois-laurence. */
  function readHash() {
    const hash = decodeURIComponent(location.hash.slice(1));
    const onMap = Boolean(map) && (hash === "map" || hash.startsWith("map/"));
    const id = onMap ? hash.slice(4) : hash;
    return { view: onMap ? "map" : "tree", id: family.people.has(id) ? id : null };
  }

  function writeHash(id = panel.current) {
    const hash = view === "map" ? (id ? `#map/${id}` : "#map") : (id ? `#${id}` : "");
    if (hash !== location.hash) history.replaceState(null, "", hash || location.pathname + location.search);
  }

  function route({ view: next, id }) {
    if (next !== view) setView(next, { person: id });
    else if (id) select(id, { center: true });
    else if (panel.current) select(null);
  }

  /** Switch between the tree and the map, keeping whoever is selected. */
  async function setView(next, { person = panel.current } = {}) {
    if (next === "map" && !map) next = "tree";
    view = next;
    const onMap = view === "map";
    hover(null);
    app.classList.toggle("on-map", onMap);
    svg.toggleAttribute("hidden", onMap);
    mapEl.toggleAttribute("hidden", !onMap);
    $("#legend").hidden = !onMap;
    $("#view-tree").setAttribute("aria-pressed", String(!onMap));
    $("#view-map").setAttribute("aria-pressed", String(onMap));
    const n = onMap ? map.placeCount : family.list.length;
    $("#count").textContent = onMap ? `${n} ${n === 1 ? "place" : "places"}` : `${n} ${n === 1 ? "person" : "people"}`;

    if (!onMap) {
      if (panel.place) select(null); // a place only makes sense on the map
      else if (person) select(person, { center: true });
      writeHash();
      return;
    }
    try { await map.load(); } catch (e) { showError(e); return; }
    if (view !== "map") return; // switched back while the coastline was loading
    updateInset();
    const first = !mapShown;
    mapShown = true;
    map.refresh();
    if (first) map.fitAll(false);
    if (person) select(person, { center: true, animate: !first });
    writeHash();
    showHint();
  }

  function updateInset() {
    const header = $("#topbar").getBoundingClientRect().height;
    const open = Boolean(panel.current || panel.place);
    const inset = isNarrow()
      ? { top: header, right: 0, bottom: open ? Math.round(window.innerHeight * 0.5) : 0, left: 0 }
      : { top: header, right: open ? panelEl.getBoundingClientRect().width : 0, bottom: 0, left: 0 };
    zoom.setInset(inset);
    map?.zoom.setInset(inset);
    map?.refresh(); // names on the map keep clear of the panel
  }

  function select(id, { center = false, keepHash = false, animate = true } = {}) {
    if (!id) {
      panel.hide();
      tree.highlight(null);
      map?.selectPerson(null);
      app.classList.remove("panel-open");
      if (!keepHash) writeHash(null);
      updateInset();
      return;
    }
    const line = directLine(family, id);
    panel.show(id);
    app.classList.add("panel-open");
    tree.highlight(line, id);
    map?.selectPerson(id, line);
    writeHash(id);
    updateInset();
    if (center) { if (view === "map") map.focusPerson(id, animate); else focusOn(id); }
    hover(null);
  }

  /** Open a place in the panel. From the tree this also turns to the map. */
  async function selectPlace(place, { center = false } = {}) {
    const turning = view !== "map";
    if (turning) await setView("map", { person: null });
    if (view !== "map") return;
    panel.showPlace(place);
    app.classList.add("panel-open");
    tree.highlight(null);
    map.selectPlace(place);
    writeHash(null);
    updateInset();
    if (center) map.focusPlace(place, !turning);
    hover(null);
  }

  // If the whole tree fits beside the panel, keep it all in view; otherwise bring this person into view.
  function focusOn(id, animate = true) {
    if (zoom.fits(layout.bounds, isNarrow() ? 24 : 56)) { fitAll(animate); return; }
    const pos = layout.positions.get(id);
    const cy = pos.y + layout.metrics.nodeH / 2;
    // Zoomed out too far to read names (a big tree fitted to the window): go to the person.
    if (zoom.scale < 0.6) zoom.centerOn(pos.x, cy, 1, animate);
    else zoom.ensureVisible(pos.x, cy, isNarrow() ? 90 : 140, animate);
  }

  function hover(id, g) {
    if (!id || panel.current === id) { tooltip.hidden = true; return; }
    const p = family.people.get(id);
    const span = formatSpan(p.born, p.died, p.deceased);
    const bits = [span, p.birthName ? `née ${p.birthName}` : ""].filter(Boolean).join(" · ");
    showTip(p.name, bits, p.tagline, g.querySelector(".ring").getBoundingClientRect(), 60);
  }

  /** Show the tooltip above a spot on screen (or below it, when there is no room above). */
  function showTip(title, sub, note, spot, below = 0) {
    tooltip.querySelector(".tip-name").textContent = title;
    tooltip.querySelector(".tip-dates").textContent = sub;
    tooltip.querySelector(".tip-dates").hidden = !sub;
    tooltip.querySelector(".tip-tagline").textContent = note;
    tooltip.querySelector(".tip-tagline").hidden = !note;
    tooltip.hidden = false;
    const tw = tooltip.offsetWidth, th = tooltip.offsetHeight;
    let x = spot.left + spot.width / 2 - tw / 2;
    let y = spot.top - th - 12;
    if (y < 56) y = spot.bottom + 12 + below; // `below` clears the name printed under a person on the tree
    x = Math.max(8, Math.min(window.innerWidth - tw - 8, x));
    tooltip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }

  /** A one-time line of help for each view, the first time it is opened. */
  function showHint() {
    const hint = $("#hint");
    const onMap = view === "map";
    const key = onMap ? "family-tree:map-hinted" : "family-tree:hinted";
    try { if (localStorage.getItem(key)) return; } catch { /* ignore */ }
    hint.textContent = onMap
      ? "Each dot is a place in the family's story. Click one to see who was there."
      : "Drag to look around · scroll or pinch to zoom · click anyone to read about them";
    hint.classList.remove("fade");
    hint.hidden = false;
    const done = () => { hint.classList.add("fade"); try { localStorage.setItem(key, "1"); } catch { /* ignore */ } };
    setTimeout(done, 6000);
    (onMap ? mapEl : svg).addEventListener("pointerdown", done, { once: true });
  }
}

function showError(e) {
  const box = $("#error");
  const list = box.querySelector("ul");
  list.textContent = "";
  const problems = e instanceof FamilyDataError ? e.problems : [{ message: e.message || String(e) }];
  for (const p of problems) { const li = document.createElement("li"); li.textContent = p.message; list.appendChild(li); }
  box.hidden = false;
  console.error(e);
}

boot();
