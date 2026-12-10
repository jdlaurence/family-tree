// Load, validate and normalize family.yaml into a graph the layout and renderer can use.
import yaml from "../vendor/js-yaml.mjs";
import { parseDate, sortKey } from "./dates.js";

export class FamilyDataError extends Error {
  constructor(problems) {
    super(problems.map(p => p.message).join("\n"));
    this.name = "FamilyDataError";
    this.problems = problems; // [{ id, message }]
  }
}

const ALLOWED_PERSON_KEYS = new Set([
  "id", "name", "birth_name", "nickname", "short_name", "gender", "born", "died", "deceased",
  "born_place", "died_place", "lived", "photo", "parents", "spouses", "tagline", "bio", "facts", "stories",
]);

/** Fetch and parse the YAML file. Throws FamilyDataError with readable problems. */
export async function loadFamily(url) {
  const res = await fetch(url, { cache: "no-cache" });
  if (!res.ok) throw new FamilyDataError([{ id: null, message: `Could not load ${url} (HTTP ${res.status}).` }]);
  return parseFamily(await res.text());
}

/** Pure: YAML text → normalized family. Used by the browser and by scripts/validate.mjs. */
export function parseFamily(text) {
  let doc;
  try {
    doc = yaml.load(text);
  } catch (e) {
    const where = e.mark ? ` (line ${e.mark.line + 1}, column ${e.mark.column + 1})` : "";
    throw new FamilyDataError([{ id: null, message: `The YAML could not be read${where}: ${e.reason || e.message}` }]);
  }
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.people)) {
    throw new FamilyDataError([{ id: null, message: 'The file must have a top-level "people:" list.' }]);
  }
  return normalize(doc);
}

function normalize(doc) {
  const errors = [];
  const warnings = [];
  const people = new Map();
  const list = [];
  const gazetteer = parsePlaces(doc.places, errors);

  // Pass 1: people
  doc.people.forEach((raw, index) => {
    if (!raw || typeof raw !== "object") {
      errors.push({ id: null, message: `Person #${index + 1} is not a block of fields.` });
      return;
    }
    const id = raw.id != null ? String(raw.id).trim() : "";
    const label = id || raw.name || `person #${index + 1}`;
    if (!id) errors.push({ id: null, message: `${label}: every person needs an "id".` });
    else if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) errors.push({ id, message: `${id}: ids must be lowercase letters, numbers and hyphens (e.g. "lois-laurence").` });
    if (people.has(id)) { errors.push({ id, message: `${id}: this id is used twice.` }); return; }
    if (!raw.name || !String(raw.name).trim()) errors.push({ id, message: `${label}: every person needs a "name".` });

    for (const key of Object.keys(raw)) {
      if (!ALLOWED_PERSON_KEYS.has(key)) warnings.push({ id, message: `${label}: unknown field "${key}" is ignored.` });
    }

    const born = parseDate(raw.born);
    const died = parseDate(raw.died);
    if (born?.invalid) errors.push({ id, message: `${label}: can't read born date "${born.raw}". Use 1965, 1965-03, 1965-03-12 or "c. 1932".` });
    if (died?.invalid) errors.push({ id, message: `${label}: can't read died date "${died.raw}". Use 1965, 1965-03, 1965-03-12 or "c. 1932".` });

    const parents = raw.parents == null ? [] : Array.isArray(raw.parents) ? raw.parents.map(String) : [String(raw.parents)];
    if (parents.length > 2) errors.push({ id, message: `${label}: a person can have at most two parents listed.` });

    const spouses = [];
    if (raw.spouses != null) {
      const arr = Array.isArray(raw.spouses) ? raw.spouses : [raw.spouses];
      for (const s of arr) {
        if (typeof s === "string") spouses.push({ id: s });
        else if (s && typeof s === "object" && s.id) {
          const entry = { id: String(s.id) };
          for (const k of ["married", "divorced", "widowed"]) {
            if (s[k] != null && s[k] !== "") {
              const d = parseDate(s[k]);
              if (d?.invalid) errors.push({ id, message: `${label}: can't read ${k} date "${d.raw}" for spouse ${s.id}.` });
              else entry[k] = d;
            }
          }
          spouses.push(entry);
        } else errors.push({ id, message: `${label}: each spouse needs an "id".` });
      }
    }

    const stories = [];
    if (raw.stories != null) {
      const arr = Array.isArray(raw.stories) ? raw.stories : [raw.stories];
      arr.forEach((st, i) => {
        if (typeof st === "string") stories.push({ title: "", text: st });
        else if (st && typeof st === "object") {
          const date = parseDate(st.date);
          if (date?.invalid) warnings.push({ id, message: `${label}: story #${i + 1} has an unreadable date "${date.raw}".` });
          stories.push({ title: st.title ? String(st.title) : "", told_by: st.told_by ? String(st.told_by) : "", date: date?.invalid ? null : date, dateRaw: st.date, text: st.text ? String(st.text) : "" });
        }
      });
    }

    // Places lived, in order: "Tenafly, New Jersey" or { place: …, from: 1966 }.
    const lived = [];
    if (raw.lived != null) {
      const arr = Array.isArray(raw.lived) ? raw.lived : [raw.lived];
      arr.forEach((entry, i) => {
        if (typeof entry === "string" && entry.trim()) lived.push({ place: entry.trim(), from: null });
        else if (entry && typeof entry === "object" && entry.place) {
          const from = parseDate(entry.from);
          if (from?.invalid) errors.push({ id, message: `${label}: can't read the "from" date "${from.raw}" for ${entry.place}.` });
          lived.push({ place: String(entry.place).trim(), from: from?.invalid ? null : from });
        } else errors.push({ id, message: `${label}: "lived" entry #${i + 1} needs a place, e.g. "- Tenafly, New Jersey" or "- place: Tenafly, New Jersey".` });
      });
    }

    const person = {
      id, index,
      name: String(raw.name ?? "").trim(),
      birthName: raw.birth_name ? String(raw.birth_name).trim() : "",
      nickname: raw.nickname ? String(raw.nickname).trim() : "",
      shortName: raw.short_name ? String(raw.short_name).trim() : "",
      gender: raw.gender ? String(raw.gender).trim().toLowerCase() : "",
      born: born?.invalid ? null : born,
      died: died?.invalid ? null : died,
      deceased: Boolean(raw.deceased) || Boolean(died && !died.invalid),
      bornPlace: raw.born_place ? String(raw.born_place).trim() : "",
      diedPlace: raw.died_place ? String(raw.died_place).trim() : "",
      photo: raw.photo ? String(raw.photo).trim() : "",
      lived,
      parents, spouses,
      tagline: raw.tagline ? String(raw.tagline).trim() : "",
      bio: raw.bio ? String(raw.bio) : "",
      facts: raw.facts == null ? [] : (Array.isArray(raw.facts) ? raw.facts : [raw.facts]).map(String),
      stories,
      // derived
      children: [], siblings: [], unions: [], stops: [],
    };
    person.displayName = computeDisplayName(person);
    if (id) { people.set(id, person); list.push(person); }
  });

  // Pass 2: references
  for (const p of list) {
    p.parents = p.parents.filter(pid => {
      if (!people.has(pid)) { errors.push({ id: p.id, message: `${p.id}: parent "${pid}" doesn't match any person's id.` }); return false; }
      if (pid === p.id) { errors.push({ id: p.id, message: `${p.id}: is listed as their own parent.` }); return false; }
      return true;
    });
    p.spouses = p.spouses.filter(s => {
      if (!people.has(s.id)) { errors.push({ id: p.id, message: `${p.id}: spouse "${s.id}" doesn't match any person's id.` }); return false; }
      if (s.id === p.id) { errors.push({ id: p.id, message: `${p.id}: is listed as their own spouse.` }); return false; }
      return true;
    });
  }
  if (errors.length) throw new FamilyDataError(errors);

  // Mirror spouse links so both partners know about each other.
  for (const p of list) {
    for (const s of p.spouses) {
      const other = people.get(s.id);
      let back = other.spouses.find(x => x.id === p.id);
      if (!back) { back = { id: p.id }; other.spouses.push(back); }
      for (const k of ["married", "divorced", "widowed"]) {
        if (s[k] && !back[k]) back[k] = s[k];
        if (back[k] && !s[k]) s[k] = back[k];
      }
    }
  }

  // Unions: a couple (or single parent) plus their children.
  const unions = new Map();
  const unionFor = (ids) => {
    const key = [...ids].sort().join("+");
    let u = unions.get(key);
    if (!u) {
      u = { id: key, partners: [...ids].sort((a, b) => people.get(a).index - people.get(b).index), children: [], married: null, divorced: null, widowed: null };
      unions.set(key, u);
      for (const pid of u.partners) people.get(pid).unions.push(u);
    }
    return u;
  };
  for (const p of list) {
    for (const s of p.spouses) {
      const u = unionFor([p.id, s.id]);
      u.married = u.married || s.married || null;
      u.divorced = u.divorced || s.divorced || null;
      u.widowed = u.widowed || s.widowed || null;
    }
  }
  for (const p of list) {
    if (p.parents.length) {
      const u = unionFor(p.parents);
      u.children.push(p.id);
      for (const pid of p.parents) people.get(pid).children.push(p.id);
    }
  }
  // Order children by birth, then by file order.
  const byBirth = (a, b) => sortKey(people.get(a).born) - sortKey(people.get(b).born) || people.get(a).index - people.get(b).index;
  for (const u of unions.values()) u.children.sort(byBirth);
  for (const p of list) {
    p.children = [...new Set(p.children)].sort(byBirth);
    const sibs = new Set();
    for (const pid of p.parents) for (const c of people.get(pid).children) if (c !== p.id) sibs.add(c);
    p.siblings = [...sibs].sort(byBirth);
    // Put the "main" union first for a person with several.
    p.unions.sort((a, b) => sortKey(a.married) - sortKey(b.married));
  }

  // Loud but harmless warnings.
  for (const p of list) {
    if (p.born && p.died && sortKey(p.died) < sortKey(p.born)) warnings.push({ id: p.id, message: `${p.id}: died before being born?` });
    for (const pid of p.parents) {
      const par = people.get(pid);
      if (par.born && p.born && par.born.year >= p.born.year) warnings.push({ id: p.id, message: `${p.id}: parent ${pid} was born in ${par.born.year}, the same year or later.` });
    }
  }

  const { places, moves } = linkPlaces(list, gazetteer, warnings);

  return {
    title: doc.title ? String(doc.title) : "",
    people, list,
    unions: [...unions.values()],
    places, moves,
    /** Look up a place by any of its names (as written in born_place, died_place or lived). */
    place: (name) => gazetteer.get(placeKey(name)) ?? null,
    warnings,
  };
}

// ── Places ─────────────────────────────────────────────────────────────────────
const placeKey = (name) => String(name ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const stripParens = (s) => s.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").replace(/\s+,/g, ",").trim();

/**
 * The top-level "places:" list says where each place name is on the map. An entry is
 *   Name: [latitude, longitude]
 *   Name: Another name            (a second name for a place already listed)
 *   Name: { at: [lat, lon], label, area, region: true, note }
 * Returns a lookup from every name (lowercased) to its place.
 */
function parsePlaces(raw, errors) {
  const lookup = new Map();
  if (raw == null) return lookup;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    errors.push({ id: null, message: '"places:" must be a list of "Place name: [latitude, longitude]" lines.' });
    return lookup;
  }
  const aliases = [];
  for (const [name, value] of Object.entries(raw)) {
    const key = placeKey(name);
    if (lookup.has(key)) { errors.push({ id: null, message: `places: "${name}" is listed twice.` }); continue; }
    if (typeof value === "string") { aliases.push([name, value]); continue; }
    const spec = Array.isArray(value) ? { at: value } : value;
    const at = spec && typeof spec === "object" ? spec.at : null;
    const lat = Array.isArray(at) ? Number(at[0]) : NaN;
    const lon = Array.isArray(at) ? Number(at[1]) : NaN;
    if (!Array.isArray(at) || at.length !== 2 || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180) {
      errors.push({ id: null, message: `places: "${name}" needs a latitude and longitude, e.g. "${name}: [40.73, -74.08]" (latitude first).` });
      continue;
    }
    const comma = stripParens(name).indexOf(",");
    const plain = stripParens(name);
    lookup.set(key, {
      key: name,
      name: spec.label ? String(spec.label).trim() : (comma < 0 ? plain : plain.slice(0, comma).trim()),
      area: spec.area ? String(spec.area).trim() : (comma < 0 ? "" : plain.slice(comma + 1).trim()),
      lat, lon,
      region: Boolean(spec.region),          // "somewhere in this region": drawn as an open ring
      note: spec.note ? String(spec.note).trim() : "",
      events: [],                            // [{ person, kind: "born" | "lived" | "died", date }]
      people: [],                            // ids of everyone with an event here
    });
  }
  for (const [name, target] of aliases) {
    const place = lookup.get(placeKey(target));
    if (!place) errors.push({ id: null, message: `places: "${name}" points to "${target}", which isn't in the list.` });
    else lookup.set(placeKey(name), place);
  }
  return lookup;
}

/** Attach each person's born / lived / died places, and work out who moved between which places. */
function linkPlaces(list, gazetteer, warnings) {
  const missing = new Map(); // place name → [ids]
  for (const p of list) {
    const stops = [];
    if (p.bornPlace) stops.push({ kind: "born", name: p.bornPlace, date: p.born });
    for (const l of p.lived) stops.push({ kind: "lived", name: l.place, date: l.from });
    if (p.diedPlace) stops.push({ kind: "died", name: p.diedPlace, date: p.died });
    for (const s of stops) {
      s.place = gazetteer.get(placeKey(s.name)) ?? null;
      if (!s.place) {
        if (!missing.has(s.name)) missing.set(s.name, []);
        missing.get(s.name).push(p.id);
        continue;
      }
      s.place.events.push({ person: p.id, kind: s.kind, date: s.date });
      if (!s.place.people.includes(p.id)) s.place.people.push(p.id);
    }
    p.stops = stops;
  }
  if (gazetteer.size) {
    for (const [name, ids] of missing) {
      warnings.push({ id: ids[0], message: `"${name}" (${ids.join(", ")}) isn't in the "places:" list, so it won't appear on the map.` });
    }
  }

  // A move is a step between two different mapped places in someone's life. Moves in either
  // direction between the same two places share one line on the map.
  const moves = new Map();
  for (const p of list) {
    const mapped = p.stops.filter(s => s.place);
    for (let i = 1; i < mapped.length; i++) {
      const a = mapped[i - 1].place, b = mapped[i].place;
      if (a === b) continue;
      const [first, second] = a.key < b.key ? [a, b] : [b, a];
      const key = `${first.key}→${second.key}`;
      if (!moves.has(key)) moves.set(key, { a: first, b: second, people: [] });
      if (!moves.get(key).people.includes(p.id)) moves.get(key).people.push(p.id);
    }
  }
  return { places: [...new Set(gazetteer.values())], moves: [...moves.values()] };
}

/** Short name printed on the tree: nickname or first name, plus last word of the full name. */
function computeDisplayName(p) {
  if (p.shortName) return p.shortName;
  const words = p.name.replace(/\([^)]*\)/g, " ").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return p.nickname || p.id;
  const last = words[words.length - 1];
  const first = p.nickname || words[0];
  return words.length === 1 ? words[0] : `${first} ${last}`;
}

/** Ancestors, descendants and spouses of a person — the "direct line" highlighted on selection. */
export function directLine(family, id) {
  const set = new Set([id]);
  const up = [id];
  while (up.length) {
    const p = family.people.get(up.pop());
    for (const pid of p.parents) if (!set.has(pid)) { set.add(pid); up.push(pid); }
  }
  const down = [id];
  while (down.length) {
    const p = family.people.get(down.pop());
    for (const cid of p.children) if (!set.has(cid)) { set.add(cid); down.push(cid); }
  }
  for (const s of family.people.get(id).spouses) set.add(s.id);
  return set;
}
