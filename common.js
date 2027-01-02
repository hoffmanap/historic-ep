// Shared by the atlas (index.html) and the tools (tools.html)
const USE_GROUPS = [
  ['Dwelling', '#2f6db5', /^dwelling$/i],
  ['Tenements & apartments', '#c0392b', /^(tenements|apartments)\b/i],
  ['Lodging & hotels', '#8e44ad', /lodging|loding|hotel|rooming|furnished rooms/i],
  ['Retail & services', '#e08a00', /store(?!house)|restaurant|saloon|laundry|clean|secondhand|cobbler|cigar|candy|drug|photo|neon|sign painting|undertaker|pressing|tailor|grocery|market|sales|paint|printing|lithograph|office|wholesale/i],
  ['Trades, transport & storage', '#6b5b45', /auto|filling|manufactur|depot|dairy|shop\b|shelling|shipping|produce|fruit|meats|hatchery|plumbing|bakery|bottling|stable|wood yard|livery|carriage|wagon|buggy|blacksmith|carpenter|workshop|garage|storage|warehouse|ware room|transfer|factory/i],
  ['Civic & culture', '#1f8a70', /orpheum|church|park|library|ymca|school|consulate|hospital|clinic|welfare|baptist|methodist|chapel|settlement|sanatorium|hall|theater|fire|children/i],
  ['Other / blank', '#8a8a8a', /.*/]
];
// Mixed uses such as "Store (Lodging 2nd Floor)" are grouped by their ground-floor use.
function useGroup(use) { return USE_GROUPS.findIndex(g => g[2].test((use || '').trim())); }
const HAS_UPPER_LODGING = u => /(lodging|rooms).*(floor)|floor.*lodging/i.test(u || '');

function baseLayers() {
  const esri = (service, opts) => L.tileLayer(
    'https://server.arcgisonline.com/ArcGIS/rest/services/' + service + '/MapServer/tile/{z}/{y}/{x}',
    { maxZoom: 21, maxNativeZoom: 19, ...opts });
  return {
    'Grayscale streets': L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      { maxZoom: 21, maxNativeZoom: 19, className: 'gray-tiles', attribution: '&copy; OpenStreetMap contributors' }),
    'Aerial with street labels': L.layerGroup([
      esri('World_Imagery', { attribution: 'Imagery and labels &copy; Esri' }),
      // labels sit above the sheets so street names stay readable
      esri('Reference/World_Transportation', { pane: 'labels' })
    ])
  };
}
// A pane above the sheets and below the address points, for street labels.
L.Map.addInitHook(function () {
  const p = this.createPane('labels');
  p.style.zIndex = 380;
  p.style.pointerEvents = 'none';
});

// Each sheet's own ground (scripts/clip_sheets.py), in percent of its image. Extra rings are joined back to the
// first point so that holes and separate pieces work in one even-odd polygon.
function clipPath(rings) {
  const pts = [];
  rings.forEach((r, i) => { pts.push(...r, r[0]); if (i) pts.push(rings[0][0]); });
  return pts.length ? 'polygon(evenodd, ' + pts.map(p => p[0] + '% ' + p[1] + '%').join(', ') + ')' : 'inset(50%)';
}

// Sheets: small thumbnails when zoomed out, full images only for what is on screen.
function sheetLayer(map, manifest, getOpacity) {
  const pane = map.createPane('sheets');
  pane.style.zIndex = 350;
  pane.style.mixBlendMode = 'multiply';
  // Multiply reads well on the pale street map but hides the sheets on dark imagery.
  map.on('baselayerchange', e => { pane.style.mixBlendMode = /Aerial/.test(e.name) ? 'normal' : 'multiply'; });
  const group = L.layerGroup().addTo(map);
  const live = new Map();
  const corners = s => [L.latLng(s.topleft), L.latLng(s.topright), L.latLng(s.bottomleft)];
  const bounds = s => {
    const [a, b, c] = corners(s);
    return L.latLngBounds([a, b, c, L.latLng(b.lat + c.lat - a.lat, b.lng + c.lng - a.lng)]);
  };
  function refresh() {
    const view = map.getBounds().pad(0.2), full = map.getZoom() >= 17;
    for (const s of manifest) {
      const want = view.intersects(bounds(s)) ? (full ? s.view || s.file : s.thumb || s.view || s.file) : null;
      const cur = live.get(s.sheet);
      if (cur && cur.url === want) continue;
      if (cur) { group.removeLayer(cur.layer); live.delete(s.sheet); }
      if (want) {
        const layer = L.imageOverlay.rotated(want, ...corners(s), { pane: 'sheets', opacity: getOpacity() });
        if (s.clip) layer.on('add', () => { layer._rawImage.style.clipPath = clipPath(s.clip); });
        group.addLayer(layer);
        live.set(s.sheet, { url: want, layer });
      }
    }
  }
  map.on('moveend', refresh);
  return {
    refresh, bounds, group,
    setOpacity: o => live.forEach(v => v.layer.setOpacity(o)),
    allBounds: () => manifest.reduce((b, s) => b.extend(bounds(s)), L.latLngBounds([]))
  };
}

function inRing(ring, p) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a.lat > p.lat) !== (b.lat > p.lat) && p.lng < (b.lng - a.lng) * (p.lat - a.lat) / (b.lat - a.lat) + a.lng) inside = !inside;
  }
  return inside;
}

// Focus area: click to place corners of a polygon that limits dots and figures. The map still drags and zooms while drawing.
function focusArea(map, onChange) {
  let ring = null, shape = null, armed = false, pts = [], drawn = 0, down = null;
  const box = map.getContainer();
  const ctl = L.control({ position: 'topleft' });
  let draw, finish, back, clear;
  ctl.onAdd = () => {
    const d = L.DomUtil.create('div', 'leaflet-bar lasso');
    const button = (text, fn) => {
      const b = L.DomUtil.create('button', '', d);
      b.type = 'button'; b.textContent = text; b.onclick = fn; b.hidden = true;
      return b;
    };
    draw = button('', () => arm(!armed)); draw.hidden = false;
    finish = button('Finish area', () => close());
    back = button('Undo corner', () => undo());
    clear = button('Clear area', () => set(null));
    L.DomEvent.disableClickPropagation(d);
    label();
    return d;
  };
  const style = { color: '#111', weight: 2.5, dashArray: '6 4', fillOpacity: .04, interactive: false };
  const remove = () => { shape && map.removeLayer(shape); shape = null; };
  function label() {
    draw.textContent = armed ? 'Cancel drawing' : 'Draw focus area';
    finish.hidden = back.hidden = !armed;
    finish.disabled = pts.length < 3; back.disabled = !pts.length;
    clear.hidden = armed || !ring;
  }
  // The outline so far, with a dot on each corner; clicking the first (white) dot closes it.
  function sketch(cursor) {
    remove();
    if (!pts.length) return;
    shape = L.layerGroup().addTo(map);
    L.polyline(cursor ? pts.concat(cursor) : pts, style).addTo(shape);
    pts.forEach((p, i) => L.circleMarker(p, { radius: i ? 4 : 7, color: '#111', weight: 2, fillColor: i ? '#111' : '#fff', fillOpacity: 1, interactive: false }).addTo(shape));
  }
  function arm(on) {
    armed = on; pts = [];
    box.classList.toggle('drawing', on);
    map.doubleClickZoom[on ? 'disable' : 'enable']();
    remove();
    if (!on && ring) shape = L.polygon(ring, style).addTo(map);
    label();
  }
  function set(next) {
    ring = next;
    arm(false);
    onChange();
  }
  function close() {
    if (pts.length < 3) return;
    drawn = Date.now();
    set(pts);
  }
  function undo() { pts.pop(); sketch(); label(); }
  ctl.addTo(map);
  const onControl = e => e.target.closest('.leaflet-control');
  const near = (p, q, px) => map.latLngToContainerPoint(p).distanceTo(map.latLngToContainerPoint(q)) <= px;
  box.addEventListener('pointerdown', e => { down = [e.clientX, e.clientY]; }, true);
  // Caught before the map and its dots see it, so placing a corner never opens a popup or adds a point.
  box.addEventListener('click', e => {
    if (!armed || onControl(e)) return;
    e.stopImmediatePropagation(); e.preventDefault();
    if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6) return; // that was a map drag
    const p = map.mouseEventToLatLng(e);
    if (pts.length > 2 && near(p, pts[0], 12)) return close();
    if (pts.length && near(p, pts[pts.length - 1], 5)) return; // second half of a double click
    pts.push(p); sketch(); label();
  }, true);
  box.addEventListener('dblclick', e => {
    if (!armed || onControl(e)) return;
    e.stopImmediatePropagation(); e.preventDefault();
    close();
  }, true);
  box.addEventListener('pointermove', e => {
    if (armed && pts.length && !e.buttons && e.pointerType === 'mouse') sketch(map.mouseEventToLatLng(e));
  });
  document.addEventListener('keydown', e => {
    if (!armed || e.target.closest('input, textarea')) return;
    if (e.key === 'Enter') { e.preventDefault(); close(); }
    else if (e.key === 'Backspace') { e.preventDefault(); undo(); }
    else if (e.key === 'Escape') arm(false);
  });
  return {
    set,
    get active() { return !!ring; },
    get ring() { return ring; },
    // True while drawing, and just after, so the map's own click handler can ignore those clicks.
    get busy() { return armed || Date.now() - drawn < 400; },
    has: p => !ring || inRing(ring, p)
  };
}

// Grouping: below GROUP_BELOW the dots in each patch of the screen merge into one pie circle.
const GROUP_BELOW = 17;
const PieMarker = L.CircleMarker.extend({
  _updatePath() {
    const r = this._renderer;
    if (!r._drawing || this._empty()) return;
    const ctx = r._ctx, p = this._point, rad = Math.max(this._radius, 1), parts = this.options.parts;
    const total = parts.reduce((s, x) => s + x[1], 0);
    let from = -Math.PI / 2;
    ctx.globalAlpha = .92;
    for (const [color, n] of parts) {
      const to = from + 2 * Math.PI * n / total;
      ctx.beginPath();
      if (n < total) ctx.moveTo(p.x, p.y);
      ctx.arc(p.x, p.y, rad, from, to);
      ctx.fillStyle = color; ctx.fill();
      from = to;
    }
    ctx.globalAlpha = 1;
    ctx.beginPath(); ctx.arc(p.x, p.y, rad, 0, 2 * Math.PI);
    ctx.lineWidth = 1.5; ctx.strokeStyle = '#fff'; ctx.stroke();
  }
});
// items: [{ ll, size, ... }]. Cells are fixed to the ground, so circles stay put while the map is dragged.
// Each circle sits at the size-weighted middle of what is in it; its area follows its total size.
function groupDots(map, items, describe, renderer) {
  const CELL = 46, zoom = map.getZoom(), cells = new Map();
  for (const it of items) {
    const p = map.project(it.ll, zoom), k = Math.floor(p.x / CELL) + ',' + Math.floor(p.y / CELL);
    let c = cells.get(k);
    if (!c) cells.set(k, c = { items: [], size: 0, lat: 0, lng: 0 });
    c.items.push(it); c.size += it.size; c.lat += it.ll.lat * it.size; c.lng += it.ll.lng * it.size;
  }
  const most = Math.max(1, ...[...cells.values()].map(c => c.size));
  return [...cells.values()].map(c => {
    const ll = L.latLng(c.lat / c.size, c.lng / c.size), { parts, text } = describe(c.items);
    const m = new PieMarker(ll, { renderer, radius: 4 + 18 * Math.sqrt(c.size / most), parts });
    m.bindTooltip(text + '<br><small>Click to zoom in</small>', { direction: 'top' });
    m.on('click', () => map.setView(ll, Math.min(zoom + 2, GROUP_BELOW + 1)));
    return m;
  });
}
const share = (n, total) => { const p = 100 * n / total; return (p > 0 && p < 1 ? '<1' : Math.round(p)) + '%'; };

// list: [[color, name, count]], largest first. One stacked bar with the leading names under it.
function compBar(list) {
  const total = list.reduce((s, x) => s + x[2], 0);
  if (!total) return '';
  const rest = list.slice(4).reduce((s, x) => s + x[2], 0);
  return '<div class="bar">' + list.map(x => '<s style="flex:' + x[2] + ';background:' + x[0] + '" title="' + x[1] + ' ' + x[2] + '"></s>').join('') + '</div>' +
    '<div class="keys">' + list.slice(0, 4).map(x => '<span><i style="background:' + x[0] + '"></i>' + x[1] + ' <b>' + share(x[2], total) + '</b></span>').join('') +
    (rest ? '<span>Others <b>' + share(rest, total) + '</b></span>' : '') + '</div>';
}

// City blocks traced from the sheets, filled with bands whose widths follow the shares.
const SplitPolygon = L.Polygon.extend({
  _updatePath() {
    const r = this._renderer, ring = this._parts && this._parts[0];
    if (!r._drawing || !ring || ring.length < 3) return;
    const ctx = r._ctx;
    // Bands cut across the block's longest edge, so each slice reads as a stretch of the block.
    let ux = 1, uy = 0, best = 0;
    ring.forEach((p, i) => {
      const q = ring[(i + 1) % ring.length], d = Math.hypot(q.x - p.x, q.y - p.y);
      if (d > best) { best = d; ux = (q.x - p.x) / d; uy = (q.y - p.y) / d; }
    });
    if (ux < 0 || (ux === 0 && uy < 0)) { ux = -ux; uy = -uy; }
    const along = ring.map(p => p.x * ux + p.y * uy), across = ring.map(p => p.y * ux - p.x * uy);
    const a = Math.min(...along), b = Math.max(...along), c = Math.min(...across) - 1, d = Math.max(...across) + 1;
    const path = () => { ctx.beginPath(); ring.forEach((p, i) => ctx[i ? 'lineTo' : 'moveTo'](p.x, p.y)); ctx.closePath(); };
    const at = (s, t) => [s * ux - t * uy, s * uy + t * ux];
    const total = this.options.parts.reduce((s, x) => s + x[1], 0);
    ctx.save(); path(); ctx.clip(); ctx.globalAlpha = .9;
    let from = a;
    for (const [color, n] of this.options.parts) {
      const to = from + (b - a) * n / total;
      ctx.beginPath(); ctx.moveTo(...at(from, c)); ctx.lineTo(...at(to, c)); ctx.lineTo(...at(to, d)); ctx.lineTo(...at(from, d)); ctx.closePath();
      ctx.fillStyle = color; ctx.fill();
      from = to;
    }
    ctx.restore();
    path(); ctx.strokeStyle = '#222'; ctx.lineWidth = 1; ctx.stroke();
  }
});
function blockIndex(map, geo) {
  const blocks = geo.features.map(f => {
    const ring = f.geometry.coordinates[0].slice(0, -1).map(c => L.latLng(c[1], c[0]));
    return { ring, bounds: L.latLngBounds(ring).pad(.15) };
  });
  const found = new Map();
  // Metres from a point to a block's edge, for dots that sit just outside the outline.
  const gap = (p, ring) => Math.min(...ring.map((a, i) => {
    const b = ring[(i + 1) % ring.length], k = 111320, w = k * Math.cos(p.lat * Math.PI / 180);
    const ax = (a.lng - p.lng) * w, ay = (a.lat - p.lat) * k, dx = (b.lng - a.lng) * w, dy = (b.lat - a.lat) * k;
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(ax + t * dx, ay + t * dy);
  }));
  function blockOf(p) {
    const key = p.lat + ',' + p.lng;
    if (!found.has(key)) {
      const near = blocks.filter(b => b.bounds.contains(p));
      let hit = near.find(b => inRing(b.ring, p));
      if (!hit) hit = near.map(b => [gap(p, b.ring), b]).filter(x => x[0] < 18).sort((x, y) => x[0] - y[0]).map(x => x[1])[0];
      found.set(key, hit || null);
    }
    return found.get(key);
  }
  let mapped = [];
  return {
    // Every address point on the map, so a block with houses but no census record can still be shown.
    addresses(lls) { mapped = lls; },
    // Gray shapes for blocks that have addresses but none of `recorded`, the places the census year reaches.
    empty(recorded, inside, year, renderer) {
      const has = new Set(recorded.map(blockOf)), rest = new Map();
      mapped.forEach(ll => {
        const b = blockOf(ll);
        if (b && !has.has(b) && inside(ll)) rest.set(b, (rest.get(b) || 0) + 1);
      });
      return [...rest].map(([b, n]) => {
        const text = '<b>No ' + year + ' census households matched</b><br>' + n + (n === 1 ? ' address' : ' addresses') + ' on the Sanborn map';
        return L.polygon(b.ring, { renderer, color: '#6f6a63', weight: 1, dashArray: '3 3', fillColor: '#a8a29a', fillOpacity: .55 })
          .bindTooltip(text, { sticky: true }).bindPopup(text);
      });
    },
    // One filled shape per block that has items; `loose` are the items outside every traced block.
    draw(items, describe, renderer) {
      const inside = new Map(), loose = [];
      items.forEach(it => {
        const b = blockOf(it.ll);
        if (!b) return loose.push(it);
        if (!inside.has(b)) inside.set(b, []);
        inside.get(b).push(it);
      });
      const layers = [...inside].map(([b, list]) => {
        const { parts, text } = describe(list);
        const m = new SplitPolygon(b.ring, { renderer, parts, weight: 1 });
        m.bindTooltip(text, { sticky: true });
        m.on('click', () => map.getZoom() < 18 ? map.fitBounds(m.getBounds(), { maxZoom: 18, padding: [30, 30] }) : L.popup().setLatLng(m.getBounds().getCenter()).setContent(text).openOn(map));
        return m;
      });
      return { layers, loose };
    }
  };
}

function download(name, content, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(content instanceof Blob ? content : new Blob([content], { type: type || 'application/json' }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Outlines of places that were later cleared or ceded, each with its census figures and Sanborn buildings.
function changeAreas(map, data, census, points) {
  const box = document.getElementById('areas'), out = document.getElementById('area');
  const inRing = (ll, ring) => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [x1, y1] = ring[i], [x2, y2] = ring[j];
      if ((y1 > ll.lat) !== (y2 > ll.lat) && ll.lng < (x2 - x1) * (ll.lat - y1) / (y2 - y1) + x1) inside = !inside;
    }
    return inside;
  };
  let open = null;
  const items = data.features.map(f => {
    const p = f.properties, ring = f.geometry.coordinates[0];
    const shape = L.polygon(ring.map(c => [c[1], c[0]]), { color: p.color, weight: 2, dashArray: '6 4', fill: false, interactive: false }).addTo(map);
    const b = document.createElement('button');
    b.type = 'button';
    b.innerHTML = '<i style="background:' + p.color + '"></i>' + p.name;
    b.onclick = () => show(item);
    box.appendChild(b);
    const item = { p, ring, shape, b };
    return item;
  });
  function show(item) {
    if (open) { open.b.classList.remove('on'); open.shape.setStyle({ fill: false }); }
    open = open === item ? null : item;
    if (!open) { out.innerHTML = ''; return; }
    const { p, ring, shape, b } = open, has = ll => inRing(ll, ring);
    b.classList.add('on');
    shape.setStyle({ fill: true, fillColor: p.color, fillOpacity: .08 });
    const n = USE_GROUPS.map(() => 0);
    points.filter(q => has(q.ll)).forEach(q => n[q.g]++);
    out.innerHTML = '<p class="note">' + p.note + '</p>' + census.change(has) +
      '<p class="note">Buildings read from the Sanborn: ' + n.map((k, i) => k ? USE_GROUPS[i][0] + ' ' + k : '').filter(Boolean).join(', ') + '.</p>' +
      '<p class="note">Counts only households matched to a location, so they are a floor, and years differ in how many matched. Community shares count every resident. The outline is approximate.</p>';
    map.fitBounds(shape.getBounds(), { padding: [20, 20] });
  }
}
