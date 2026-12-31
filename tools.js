const $ = id => document.getElementById(id);
const R = 6378137;
const toM = ll => [R * ll.lng * Math.PI / 180, R * Math.log(Math.tan(Math.PI / 4 + ll.lat * Math.PI / 360))];
const toLL = (x, y) => L.latLng((2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * 180 / Math.PI, x / R * 180 / Math.PI);
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
};

// Least squares on three unknowns
function solve3(rows, vals) {
  const A = [[0,0,0,0],[0,0,0,0],[0,0,0,0]];
  rows.forEach((r, i) => { for (let a = 0; a < 3; a++) { for (let b = 0; b < 3; b++) A[a][b] += r[a] * r[b]; A[a][3] += r[a] * vals[i]; } });
  for (let c = 0; c < 3; c++) {
    let p = c; for (let r = c + 1; r < 3; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    if (Math.abs(A[c][c]) < 1e-9) return null;
    for (let r = 0; r < 3; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k < 4; k++) A[r][k] -= f * A[c][k]; }
  }
  return [0, 1, 2].map(i => A[i][3] / A[i][i]);
}
// pairs: {u,v} image pixels (v down), {x,y} Web Mercator metres. Returns x = A u + B v + C, y = D u + E v + F
function fitTransform(pairs) {
  if (pairs.length < 2) return null;
  const x0 = pairs[0].x, y0 = pairs[0].y;
  const P = pairs.map(p => ({ u: p.u, v: p.v, x: p.x - x0, y: p.y - y0 }));
  if (P.length === 2) { // similarity: move, rotate, one scale
    const [p, q] = P, du = q.u - p.u, dv = -(q.v - p.v), d2 = du * du + dv * dv;
    if (!d2) return null;
    const a = (du * q.x + dv * q.y) / d2, b = (du * q.y - dv * q.x) / d2;
    return { A: a, B: b, C: x0 - a * p.u - b * p.v, D: b, E: -a, F: y0 - b * p.u + a * p.v };
  }
  const rows = P.map(p => [p.u / 1000, p.v / 1000, 1]);
  const X = solve3(rows, P.map(p => p.x)), Y = solve3(rows, P.map(p => p.y));
  return X && Y ? { A: X[0] / 1000, B: X[1] / 1000, C: X[2] + x0, D: Y[0] / 1000, E: Y[1] / 1000, F: Y[2] + y0 } : null;
}
const apply = (t, u, v) => [t.A * u + t.B * v + t.C, t.D * u + t.E * v + t.F];

(async () => {
  const get = (u, d) => fetch(u, { cache: 'no-cache' }).then(r => r.ok ? r.json() : d).catch(() => d);
  const manifest = await get('data/manifest.json', []);
  const geo = await get('data/addresses.geojson', { type: 'FeatureCollection', features: [] });
  const waiting = await get('data/pending.json', []);
  const pin = n => L.divIcon({ className: 'pin', html: String(n), iconSize: [20, 20] });
  const center = [31.763, -106.49];

  // ---- georeference ----
  const img = L.map('img', { crs: L.CRS.Simple, minZoom: -5, maxZoom: 3, zoomSnap: .25, attributionControl: false });
  img.setView([0, 0], 0);
  const ref = L.map('ref', { maxZoom: 21, zoomSnap: .5 }).setView(center, 16);
  const bases = baseLayers(); bases['Grayscale streets'].addTo(ref);
  const placed = sheetLayer(ref, manifest, () => .6);
  L.control.layers(bases, { 'Placed sheets': placed.group }).addTo(ref);
  placed.refresh();
  const marks = [L.layerGroup().addTo(img), L.layerGroup().addTo(ref)];
  let sheet = null, pairs = [], half = null, preview = null, imgLayer = null, t = null;

  // Sheets that hold several separate maps are listed once per part.
  const parts = await get('data/parts.json', {});
  const choices = waiting.flatMap(w => !parts[w.sheet] ? [{ ...w, label: 'Sheet ' + w.sheet }] :
    parts[w.sheet].map(p => ({ ...w, sheet: w.sheet + p.id, poly: p.poly, label: 'Sheet ' + w.sheet + p.id + ' – ' + p.label })));
  choices.forEach((c, i) => $('pending').add(new Option(c.label, i)));
  // Blank out everything outside a part. The image keeps its size, so the world file still refers to the whole scan.
  function cut(url, poly, done) {
    const el = new Image();
    el.onload = () => {
      const cv = document.createElement('canvas'), g = cv.getContext('2d');
      cv.width = el.naturalWidth; cv.height = el.naturalHeight;
      g.beginPath(); poly.forEach(([x, y], i) => g[i ? 'lineTo' : 'moveTo'](x * cv.width, y * cv.height)); g.clip();
      g.drawImage(el, 0, 0);
      done(cv.toDataURL('image/png'));
    };
    el.src = url;
  }
  function load(url, name, fullWidth, poly) {
    const el = new Image();
    el.onload = () => {
      // fullWidth = width of the original scan, so the world file matches it
      sheet = { el, url, w: el.naturalWidth, h: el.naturalHeight, scale: (fullWidth || el.naturalWidth) / el.naturalWidth };
      $('name').value = name;
      if (imgLayer) img.removeLayer(imgLayer);
      const b = [[-sheet.h, 0], [0, sheet.w]];
      imgLayer = L.imageOverlay(url, b).addTo(img);
      const xs = poly ? poly.map(p => p[0]) : [0, 1], ys = poly ? poly.map(p => p[1]) : [0, 1];
      img.invalidateSize(); img.fitBounds([[-Math.max(...ys) * sheet.h, Math.min(...xs) * sheet.w], [-Math.min(...ys) * sheet.h, Math.max(...xs) * sheet.w]], { animate: false });
      pairs = store.get('eps-pairs-' + name, []); half = null; update();
    };
    el.src = url;
  }
  $('pending').onchange = e => {
    const w = choices[e.target.value];
    if (!w) return;
    if (w.poly) cut(w.file, w.poly, url => load(url, w.sheet, w.px, w.poly)); else load(w.file, w.sheet, w.px);
  };
  $('file').onchange = e => { const f = e.target.files[0]; if (f) load(URL.createObjectURL(f), f.name.replace(/\.\w+$/, '')); };

  img.on('click', e => {
    if (!sheet) return;
    const u = e.latlng.lng, v = -e.latlng.lat;
    if (u < 0 || v < 0 || u > sheet.w || v > sheet.h) return;
    half = { u, v }; update();
  });
  ref.on('click', e => {
    if (!half) return;
    const [x, y] = toM(e.latlng);
    pairs.push({ ...half, x, y }); half = null; update();
  });

  function update() {
    marks.forEach(m => m.clearLayers());
    pairs.forEach((p, i) => {
      L.marker([-p.v, p.u], { icon: pin(i + 1) }).addTo(marks[0]);
      L.marker(toLL(p.x, p.y), { icon: pin(i + 1) }).addTo(marks[1]);
    });
    if (half) L.marker([-half.v, half.u], { icon: pin(pairs.length + 1) }).addTo(marks[0]);
    store.set('eps-pairs-' + $('name').value, pairs);
    t = fitTransform(pairs);
    if (preview) { ref.removeLayer(preview); preview = null; }
    const err = t ? pairs.map(p => { const [x, y] = apply(t, p.u, p.v); return Math.hypot(x - p.x, y - p.y) * Math.cos(toLL(p.x, p.y).lat * Math.PI / 180); }) : [];
    $('pairs').innerHTML = pairs.map((p, i) => '<div class="hit"><span class="x" data-i="' + i + '">×</span>Point ' + (i + 1) +
      (t && pairs.length > 3 ? ' <small>off by ' + err[i].toFixed(1) + ' m</small>' : '') + '</div>').join('');
    $('fit').textContent = half ? 'Now click the matching spot on the map.' :
      !t ? (sheet ? 'Click a spot on the sheet.' : '') :
      pairs.length < 4 ? 'Placed. Add a fourth point to check the fit.' :
      'Typical error: ' + Math.sqrt(err.reduce((a, e) => a + e * e, 0) / err.length).toFixed(1) + ' m';
    if (t) {
      const c = (u, v) => toLL(...apply(t, u, v));
      preview = L.imageOverlay.rotated(sheet.url, c(0, 0), c(sheet.w, 0), c(0, sheet.h), { opacity: .65 }).addTo(ref);
    }
    ['dlWorld', 'dlImg', 'dlMan'].forEach(id => $(id).disabled = !t);
  }
  $('pairs').onclick = e => { if (e.target.dataset.i != null) { pairs.splice(+e.target.dataset.i, 1); update(); } };
  $('clearPairs').onclick = () => { pairs = []; half = null; update(); };

  const sheetName = () => ($('name').value.trim() || 'sheet').replace(/[^\w-]/g, '_');
  $('dlWorld').onclick = () => {
    const k = sheet.scale, a = t.A / k, b = t.B / k, d = t.D / k, e = t.E / k;
    const [c, f] = [t.C + (a + b) / 2, t.F + (d + e) / 2]; // centre of the top-left pixel
    download(sheetName() + '.pgwx', [a, d, b, e, c, f].join('\n') + '\n', 'text/plain');
  };
  $('dlImg').onclick = () => {
    const k = Math.min(1, 1800 / Math.max(sheet.w, sheet.h)), cv = document.createElement('canvas');
    cv.width = Math.round(sheet.w * k); cv.height = Math.round(sheet.h * k);
    cv.getContext('2d').drawImage(sheet.el, 0, 0, cv.width, cv.height);
    cv.toBlob(b => download(sheetName() + (b.type === 'image/webp' ? '.webp' : '.png'), b), 'image/webp', .8);
  };
  $('dlMan').onclick = () => {
    const n = sheetName(), c = (u, v) => { const l = toLL(...apply(t, u, v)); return [+l.lat.toFixed(7), +l.lng.toFixed(7)]; };
    const entry = { sheet: n, file: 'sheets/' + n + '.webp', topleft: c(0, 0), topright: c(sheet.w, 0), bottomleft: c(0, sheet.h) };
    const i = manifest.findIndex(s => s.sheet === n);
    i < 0 ? manifest.push(entry) : manifest[i] = entry;
    download('manifest.json', JSON.stringify(manifest));
  };

  // ---- anchor addresses ----
  let anc = null, added = store.get('eps-added', []), edits = store.get('eps-edits', {}), mine;
  const dot = kind => L.divIcon({ className: 'adot ' + kind, iconSize: [13, 13] });
  const saveEdits = () => {
    store.set('eps-edits', edits);
    const n = Object.keys(edits).length, d = del.ids.length, r = del.removed.length;
    $('moved').textContent = n || d || r ? 'Not yet published: ' + n + ' changed, ' + d + ' grey deleted, ' + r + ' census addresses removed. Download the file to keep this.' : '';
  };
  // moves made before editing existed
  Object.entries(store.get('eps-moved', {})).forEach(([id, at]) => { edits[id] = { ...edits[id], at }; });
  store.set('eps-moved', {});
  const current = f => ({ ...f.properties, at: f.geometry.coordinates, ...edits[f.id0] });

  // A small form in a popup to change a point's address or use.
  function editor(marker, values, save, remove) {
    marker.bindPopup(() => {
      const box = document.createElement('form'), v = values();
      box.className = 'edit';
      box.innerHTML = '<label>Address<input name="address" value="' + esc(v.address) + '"></label><label>Use<input name="use" list="uses" value="' + esc(v.use) + '"></label><button class="primary">Save</button> <button type="button" class="danger">Delete</button>';
      box.querySelector('.danger').onclick = () => { marker.closePopup(); remove(); };
      box.onsubmit = e => {
        e.preventDefault();
        const address = box.address.value.trim();
        if (address) { marker.closePopup(); save({ address, use: box.use.value.trim() }); }
      };
      return box;
    });
    return marker;
  }
  // ---- deleting and undo ----
  // Deletions are kept in this browser until the exported file is published. "removed" lists addresses
  // that must not be placed by estimate again.
  let del = store.get('eps-del', { ids: [], removed: [] }), deleting = false;
  del.rejected = del.rejected || [];
  del.done = del.done || [];   // outlines of finished areas, [[lat, lng], ...]
  const history = [];
  const snapshot = () => history.push(JSON.stringify({ del, added, edits })) > 100 && history.shift();
  const keyParts = a => { const [n, dir, street] = addrKey(a).split('|'); return { full: addrKey(a), base: n + '|' + street, dir }; };
  // An address with no N/S/E/W matches the same number and street with one.
  function addressSet(list) {
    const full = new Set(), base = new Set(), bare = new Set();
    list.forEach(a => { const k = keyParts(a); full.add(k.full); base.add(k.base); if (!k.dir) bare.add(k.base); });
    return a => { const k = keyParts(a); return full.has(k.full) || (k.dir ? bare.has(k.base) : base.has(k.base)); };
  }
  const gone = f => del.ids.includes(f.id0);
  const livePoints = () => geo.features.filter(f => !gone(f)).map(f => current(f).address).concat(added.map(p => p.address));
  // Stop the census estimate from coming back for an address that no point has any more.
  function suppress(addresses) {
    const still = addressSet(livePoints());
    addresses.filter(a => a && !still(a)).forEach(a => del.removed.push(a));
  }
  function dropItems(items) {
    if (!items.length) return;
    snapshot();
    const addresses = [];
    items.forEach(it => {
      if (it.kind === 'old') { del.ids.push(it.f.id0); addresses.push(current(it.f).address); }
      else if (it.kind === 'new') { added.splice(added.indexOf(it.p), 1); addresses.push(it.p.address); }
      else if (it.kind === 'sug') del.rejected.push(it.address);  // wrong spot; the address itself may be fine
      else addresses.push(...it.spot.addresses);
    });
    suppress(addresses);
    redraw();
  }
  function redraw() {
    store.set('eps-del', del);
    drawDone();
    old.clearLayers();
    geo.features.filter(f => !gone(f)).forEach(drawOld);
    estLayer.clearLayers(); shownEst.clear();
    drawAdded(); saveEdits();
  }
  function undo() {
    const last = history.pop();
    if (!last) return;
    ({ del, added, edits } = JSON.parse(last));
    redraw();
  }
  // In delete mode a click on any dot removes it; otherwise it opens the editor.
  function deletable(marker, item) {
    marker.item = item;
    marker.on('click', () => { if (deleting) { marker.closePopup(); dropItems([item]); } });
    return marker;
  }
  function drawOld(f) {
    const v = current(f);
    const m = L.marker([v.at[1], v.at[0]], { icon: dot('old'), draggable: true })
      .bindTooltip(esc(v.address) + ' · ' + esc(v.use))
      .on('dragend', e => {
        snapshot();
        const l = e.target.getLatLng();
        edits[f.id0] = { ...edits[f.id0], at: [+l.lng.toFixed(7), +l.lat.toFixed(7)] };
        saveEdits();
      })
      .addTo(old);
    const item = { kind: 'old', f };
    editor(m, () => current(f), change => {
      snapshot();
      edits[f.id0] = { ...edits[f.id0], ...change };
      saveEdits(); m.setTooltipContent(esc(change.address) + ' · ' + esc(change.use));
    }, () => dropItems([item]));
    deletable(m, item);
  }
  function initAnchor() {
    anc = L.map('anc', { maxZoom: 21, zoomSnap: .5 }).setView(center, 18);
    const b = baseLayers(); b['Grayscale streets'].addTo(anc);
    const sh = sheetLayer(anc, manifest, () => 1); sh.refresh();
    L.control.layers(b, { 'Sanborn sheets': sh.group }).addTo(anc);
    // Changes to published points are kept by their original address and position.
    const ids = new Set();
    geo.features.forEach(f => { f.id0 = f.properties.address + '@' + f.geometry.coordinates.join(','); ids.add(f.id0); });
    Object.keys(edits).forEach(id => { if (!ids.has(id)) delete edits[id]; });  // already published
    // Deletions that have since been published.
    del.ids = del.ids.filter(id => ids.has(id));
    const published0 = new Set(geo.removed || []);
    del.removed = del.removed.filter(a => !published0.has(a));
    const areas0 = new Set((geo.areas || []).map(r => r.map(([lng, lat]) => lat + ',' + lng).join(';')));
    del.done = del.done.filter(r => !areas0.has(r.join(';')));
    old = L.layerGroup().addTo(anc);
    geo.features.filter(f => !gone(f)).forEach(drawOld);
    // Saved points that have since been published would otherwise be added twice.
    const published = new Set(geo.features.map(f => f.properties.address + '@' + f.geometry.coordinates.join(',')));
    added = added.filter(p => !published.has(p.address + '@' + [p.lng, p.lat].join(',')));
    estLayer = L.layerGroup().addTo(anc);
    anc.on('moveend', drawEst);
    $('showEst').onchange = drawEst;
    mine = L.layerGroup().addTo(anc);
    askLayer = L.layerGroup().addTo(anc); sugLayer = L.layerGroup().addTo(anc);
    anc.on('moveend', drawSug);
    $('showSug').onchange = $('showAsk').onchange = () => { drawSug(); drawEst(); };
    $('acceptSug').onclick = acceptInView;
    $('nextSug').onclick = () => jump(inScope(pending));
    $('nextAsk').onclick = () => jump(inScope(unsure));
    loadDetected();
    $('showRough').onchange = drawEst;
    $('delMode').onclick = () => setDeleting(!deleting);
    $('undo').onclick = undo;
    $('delRough').onclick = () => {
      const view = anc.getBounds(), items = [];
      estLayer.eachLayer(m => { if (view.contains(m.getLatLng()) && m.item.spot.rough) items.push(m.item); });
      if (items.length && confirm('Delete ' + items.length + ' hollow dots on screen? Undo brings them back.')) dropItems(items);
    };
    document.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.target.closest('input, textarea') && !$('anc').hidden) { e.preventDefault(); undo(); }
    });
    boxDelete();
    ghost = L.layerGroup().addTo(anc);
    area = focusArea(anc, () => {
      store.set('eps-area', area.ring && area.ring.map(p => [+p.lat.toFixed(7), +p.lng.toFixed(7)]));
      $('areaDone').disabled = !area.active;
      if (area.active) setDeleting(false);
      drawSug(); drawEst();
    });
    doneLayer = L.layerGroup().addTo(anc);
    drawDone();
    const saved = store.get('eps-area', null);
    if (saved) area.set(saved.map(p => L.latLng(p)));
    $('areaDone').onclick = () => {
      snapshot();
      del.done.push(area.ring.map(p => [+p.lat.toFixed(7), +p.lng.toFixed(7)]));
      store.set('eps-del', del);
      drawDone(); area.set(null);
      $('undo').disabled = false;
    };
    anc.on('click', e => {
      if (deleting || area.busy) return;
      if (mode() === 'block') {
        if (ends.length < 2) { ends.push(e.latlng); drawBlock(); }
        return;
      }
      const address = $('addr').value.trim();
      if (!address) { $('addr').focus(); return; }
      snapshot();
      added.push({ address, use: useOrDwelling(), lat: +e.latlng.lat.toFixed(7), lng: +e.latlng.lng.toFixed(7) });
      $('addr').value = address.replace(/^\d+/, n => +n + 2);
      drawAdded();
    });
    drawAdded(); saveEdits();
    loadEstimates();
  }
  // Census households whose position was worked out at build time, not placed by hand (blue dots).
  // Dragging or saving one turns it into a point of your own, so it is exported with the rest.
  const addrKey = text => {
    const m = String(text).replace(/ El Paso, TX$/, '').trim().match(/^(\d+)(\s+1\/2)?\s+(.*)/);
    if (!m) return String(text).toLowerCase();
    let w = m[3].toLowerCase().replace(/[^a-z0-9 ]/g, ' ').trim().split(/\s+/), dir = '';
    if (w.length > 1 && /^(n|s|e|w|north|south|east|west)$/.test(w[0])) dir = w.shift()[0];
    if (w.length > 1 && /^(st|street|ave|av|avenue|blvd|rd|road|dr|drive|pl|place|way|ct|court)$/.test(w[w.length - 1])) w.pop();
    return m[1] + (m[2] ? 'h' : '') + '|' + dir + '|' + w.join('');
  };
  const spots = [], shownEst = new Map();
  let estLayer = null, old = null;
  async function loadEstimates() {
    const found = new Map();
    for (const year of [1920, 1930, 1940]) {
      const data = await get('data/census_' + year + '.json', { addresses: [] });
      data.addresses.forEach(([address, lat, lng, how]) => {
        if (!how) return;
        const k = addrKey(address);
        if (!found.has(k)) found.set(k, { address, lat, lng, rough: how > 1, years: new Set() });
        found.get(k).years.add(year);
      });
    }
    // Addresses within a few metres of each other share one dot.
    const cells = new Map();
    found.forEach(p => {
      const id = Math.round(p.lat / .00004) + ',' + Math.round(p.lng / .00004) + ',' + p.rough;
      if (!cells.has(id)) { const s = { id, lat: p.lat, lng: p.lng, rough: p.rough, all: [] }; cells.set(id, s); spots.push(s); }
      cells.get(id).all.push(p);
    });
    drawEst();
  }
  function drawEst() {
    if (!estLayer) return;
    const used = addressSet(livePoints().concat($('showSug').checked ? inScope(pending).map(p => p.address) : [])), removed = addressSet((geo.removed || []).concat(del.removed));
    const near = anc.getZoom() >= 18, view = anc.getBounds().pad(.3);
    for (const s of spots) {
      const left = s.all.filter(p => !used(p.address) && !removed(p.address));
      const want = near && left.length && $(s.rough ? 'showRough' : 'showEst').checked && view.contains([s.lat, s.lng]);
      const sig = left.map(p => p.address).join(), m = shownEst.get(s.id);
      if (m && (!want || m.sig !== sig)) { estLayer.removeLayer(m); shownEst.delete(s.id); }
      if (want && !shownEst.has(s.id)) {
        const marker = estMarker(s, left); marker.sig = sig;
        shownEst.set(s.id, marker.addTo(estLayer));
      }
    }
    $('estNote').textContent = near ? '' : 'Zoom in to see the blue dots.';
  }
  const useOrDwelling = () => $('use').value.trim() || 'Dwelling';
  function estMarker(s, left) {
    const item = { kind: 'est', spot: { addresses: left.map(p => p.address), rough: s.rough } };
    const names = left.map(p => p.address + ' (' + [...p.years].join(', ') + ')');
    const m = L.marker([s.lat, s.lng], { icon: dot(s.rough ? 'rough' : 'est'), draggable: true })
      .bindTooltip(names.slice(0, 6).map(esc).join('<br>') + (names.length > 6 ? '<br>and ' + (names.length - 6) + ' more' : ''));
    const keep = (address, use, at) => { snapshot(); added.push({ address, use, lat: +at.lat.toFixed(7), lng: +at.lng.toFixed(7) }); drawAdded(); };
    m.on('dragend', e => {
      // With several addresses on one dot, dragging moves the first; the rest stay for their own turn.
      keep(left[0].address, useOrDwelling(), e.target.getLatLng());
    });
    m.bindPopup(() => {
      const box = document.createElement('form');
      box.className = 'edit';
      box.innerHTML = '<label>Census address<select name="address">' + left.map(p => '<option>' + esc(p.address) + '</option>').join('') +
        '</select></label><label>Use<input name="use" list="uses" value="' + esc(useOrDwelling()) + '"></label>' +
        '<button class="primary">Keep here</button> <button type="button" class="danger">Delete</button>' +
        (left.length > 1 ? ' <button type="button" class="danger all">Delete all ' + left.length + '</button>' : '');
      box.onsubmit = e => { e.preventDefault(); m.closePopup(); keep(box.address.value, box.use.value.trim(), L.latLng(s.lat, s.lng)); };
      box.querySelector('.danger').onclick = () => { m.closePopup(); dropItems([{ kind: 'est', spot: { addresses: [box.address.value] } }]); };
      const all = box.querySelector('.all');
      if (all) all.onclick = () => { m.closePopup(); dropItems([item]); };
      return box;
    });
    // While a block end is being chosen, a click on a blue dot counts as a click on the map.
    m.on('click', e => {
      if (!deleting && mode() === 'block' && ends.length < 2 && $('street').value.trim() && $('from').value && $('to').value) {
        m.closePopup(); ends.push(e.latlng); drawBlock();
      }
    });
    return deletable(m, item);
  }
  // ---- suggestions from the printed house numbers ----
  // data/detected.json: "det" [number, lat, lng, sheet] read off the scans, "numbers" the census
  // addresses with that number, "check" addresses where the census shows 3+ households.
  // A number becomes a suggestion when one street's points are clearly the closest.
  let found = null, baseRefs = [], pending = [], unsure = [], sugLayer = null, askLayer = null;
  const metresTo = (a, b) => Math.hypot((a[0] - b[0]) * 110900, (a[1] - b[1]) * 94600);
  async function loadDetected() {
    const data = await get('data/detected.json', null);
    if (!data) return;
    const census = await get('data/census_1930.json', { addresses: [] });
    baseRefs = census.addresses.filter(a => a[3] === 2);
    found = data; found.flag = new Set(data.check);
    fillStreets();
    suggest(); drawSug(); drawEst();
  }
  function suggest() {
    if (!found) return;
    const refs = new Map();
    const blockOf = a => { const [n, , street] = addrKey(a).split('|'); return street === undefined ? null : street + '|' + Math.floor(parseInt(n, 10) / 100); };
    const addRef = (a, lat, lng) => { const k = blockOf(a); if (k) { if (!refs.has(k)) refs.set(k, []); refs.get(k).push([lat, lng]); } };
    baseRefs.forEach(a => addRef(a[0], a[1], a[2]));
    geo.features.filter(f => !gone(f)).forEach(f => { const v = current(f); addRef(v.address, v.at[1], v.at[0]); });
    added.forEach(p => addRef(p.address, p.lat, p.lng));
    const rejected = new Set((geo.rejected || []).concat(del.rejected));
    const got = new Map();
    for (let pass = 0; pass < 4; pass++) {
      const fresh = new Map();
      for (const [n, lat, lng, sheet] of found.det) {
        const scores = [];
        for (const address of found.numbers[n] || []) {
          const near = refs.get(blockOf(address));
          if (near) scores.push({ address, street: addrKey(address).split('|')[2], d: Math.min(...near.map(p => metresTo([lat, lng], p))) });
        }
        if (!scores.length) continue;
        scores.sort((a, b) => a.d - b.d);
        const best = scores[0], rival = scores.find(s => s.street !== best.street);
        if (best.d >= 110 || (rival && rival.d <= Math.max(best.d * 1.6, best.d + 35)) || rejected.has(best.address)) continue;
        if (!fresh.has(best.address) || best.d < fresh.get(best.address).d) fresh.set(best.address, { address: best.address, lat, lng, sheet, d: best.d });
      }
      let grew = false;
      fresh.forEach((v, k) => { if (!got.has(k)) { grew = true; addRef(k, v.lat, v.lng); } got.set(k, v); });
      if (!grew) break;
    }
    const used = addressSet(livePoints()), removed = addressSet((geo.removed || []).concat(del.removed));
    pending = [...got.values()].filter(p => !used(p.address) && !removed(p.address));
    // Numbers that could belong to a census address but have no street yet.
    const placed = [...got.values()].map(p => [p.lat, p.lng]);
    geo.features.filter(f => !gone(f)).forEach(f => { const v = current(f); placed.push([v.at[1], v.at[0]]); });
    added.forEach(p => placed.push([p.lat, p.lng]));
    unsure = found.det.filter(([n, lat, lng]) => !placed.some(p => metresTo([lat, lng], p) < 30))
      .map(([n, lat, lng]) => ({ lat, lng, options: (found.numbers[n] || []).filter(a => !used(a) && !removed(a) && !got.has(a)) }))
      .filter(w => w.options.length);
  }
  const useFor = () => 'Dwelling';
  function accept(address, use, at) {
    snapshot();
    added.push({ address, use, lat: +at.lat.toFixed(7), lng: +at.lng.toFixed(7) });
    drawAdded();
  }
  // While block ends are being chosen, a click on a suggestion counts as a click on the map.
  const passToBlock = m => m.on('click', e => {
    if (!deleting && mode() === 'block' && ends.length < 2 && $('street').value.trim() && $('from').value && $('to').value) { m.closePopup(); ends.push(e.latlng); drawBlock(); }
  });
  // Suggestions are worked inside the focus area, if one is drawn, and never inside a finished one.
  let area = null, doneLayer = null;
  const doneRings = () => (geo.areas || []).map(r => r.map(([lng, lat]) => [lat, lng])).concat(del.done);
  const inScope = list => {
    const done = doneRings().map(r => r.map(p => L.latLng(p)));
    return list.filter(p => (!area || area.has(L.latLng(p.lat, p.lng))) && !done.some(r => inRing(r, p)));
  };
  function drawDone() {
    if (!doneLayer) return;
    doneLayer.clearLayers();
    doneRings().forEach(r => L.polygon(r, { color: '#2e7d32', weight: 1.5, fillOpacity: .12, interactive: false }).addTo(doneLayer));
    $('doneCount').textContent = doneRings().length ? doneRings().length + ' finished, shaded green.' : '';
  }
  // Markers are kept while unchanged, so a redraw (a popup panning the map) does not close an open popup.
  const shownSug = new Map(), shownAsk = new Map();
  function sync(layer, shown, items, keyOf, make) {
    const want = new Map(items.map(i => [keyOf(i), i]));
    shown.forEach((m, k) => { if (!want.has(k)) { layer.removeLayer(m); shown.delete(k); } });
    want.forEach((i, k) => { if (!shown.has(k)) shown.set(k, make(i).addTo(layer)); });
  }
  function drawSug() {
    if (!sugLayer) return;
    const sugs = inScope(pending), asks = inScope(unsure);
    $('sugCount').textContent = found ? sugs.length + (sugs.length === 1 ? ' suggestion' : ' suggestions') + ' waiting, ' + asks.length + (asks.length === 1 ? ' number needs' : ' numbers need') + ' a street' + (area && area.active ? ' in this area.' : '.') : 'No suggestions loaded.';
    const view = anc.getBounds().pad(.3), near = !!found && anc.getZoom() >= 17;
    sync(sugLayer, shownSug, near && $('showSug').checked ? sugs.filter(p => view.contains([p.lat, p.lng])) : [], p => [p.address, p.lat, p.lng].join(), p => {
      const m = L.marker([p.lat, p.lng], { icon: dot(found.flag.has(p.address) ? 'sug check' : 'sug'), draggable: true }).bindTooltip(esc(p.address))
        .on('dragend', e => accept(p.address, useFor(), e.target.getLatLng()));
      m.bindPopup(() => {
        const box = document.createElement('form');
        box.className = 'edit';
        box.innerHTML = '<label>Address<input name="address" value="' + esc(p.address) + '"></label><label>Use<input name="use" list="uses" value="' + useFor() + '"></label><button class="primary">Accept</button> <button type="button" class="danger">Reject</button>';
        box.onsubmit = e => { e.preventDefault(); m.closePopup(); accept(box.address.value.trim() || p.address, box.use.value.trim(), L.latLng(p.lat, p.lng)); };
        box.querySelector('.danger').onclick = () => { m.closePopup(); dropItems([{ kind: 'sug', address: p.address }]); };
        return box;
      });
      passToBlock(m);
      return deletable(m, { kind: 'sug', address: p.address });
    });
    sync(askLayer, shownAsk, near && $('showAsk').checked && anc.getZoom() >= 18 ? asks.filter(w => view.contains([w.lat, w.lng])) : [], w => [w.lat, w.lng, ...w.options].join(), w => {
      const m = L.marker([w.lat, w.lng], { icon: dot('ask') }).bindTooltip('Which street? ' + esc(w.options[0].split(' ')[0]));
      m.bindPopup(() => {
        const box = document.createElement('form');
        box.className = 'edit';
        box.innerHTML = '<label>Which address is this?<select name="address">' + w.options.map(a => '<option>' + esc(a) + '</option>').join('') + '</select></label><label>Use<input name="use" list="uses" value="Dwelling"></label><button class="primary">Place here</button>';
        box.onsubmit = e => { e.preventDefault(); m.closePopup(); accept(box.address.value, box.use.value.trim(), L.latLng(w.lat, w.lng)); };
        return box;
      });
      passToBlock(m);
      return m;
    });
  }
  function acceptInView() {
    const view = anc.getBounds();
    const list = inScope(pending).filter(p => view.contains([p.lat, p.lng]));
    if (anc.getZoom() < 18) return alert('Zoom in to one or two blocks first, so you can see what you are accepting.');
    if (!list.length || !confirm('Accept ' + list.length + ' suggestions on screen as Dwelling? Undo brings them back.')) return;
    snapshot();
    list.forEach(p => added.push({ address: p.address, use: 'Dwelling', lat: +p.lat.toFixed(7), lng: +p.lng.toFixed(7) }));
    drawAdded();
  }
  // Move to the closest item that is not already on screen.
  function jump(list) {
    const view = anc.getBounds(), c = anc.getCenter();
    const away = list.filter(p => !view.contains([p.lat, p.lng]) || anc.getZoom() < 18);
    if (!away.length) return;
    const next = away.reduce((a, b) => metresTo([a.lat, a.lng], [c.lat, c.lng]) <= metresTo([b.lat, b.lng], [c.lat, c.lng]) ? a : b);
    anc.setView([next.lat, next.lng], 19);
  }
  // Street names from the census, offered while typing so spellings and N/S/E/W stay consistent.
  function fillStreets() {
    const names = new Map();
    Object.values(found.numbers).flat().forEach(a => {
      const street = a.replace(/^\d+(\s+1\/2)?\s+/, ''), k = addrKey('1 ' + street);
      const n = names.get(k) || new Map(); n.set(street, (n.get(street) || 0) + 1); names.set(k, n);
    });
    const streets = [...names.values()].map(n => [...n].sort((a, b) => b[1] - a[1])[0][0]).sort();
    $('streets').innerHTML = streets.map(s => '<option value="' + esc(s) + '">').join('');
    $('addr').oninput = () => {
      const m = $('addr').value.match(/^(\d+(?:\s+1\/2)?)\s+(.*)/);
      const typed = m ? m[2].toLowerCase() : '';
      $('addrs').innerHTML = m ? streets.filter(s => s.toLowerCase().includes(typed)).slice(0, 12).map(s => '<option value="' + esc(m[1] + ' ' + s) + '">').join('') : '';
    };
  }
  // Drag a box in delete mode to remove every dot inside it.
  function boxDelete() {
    let start = null, rect = null;
    const el = anc.getContainer();
    el.addEventListener('pointerdown', e => {
      if (!deleting || (area && area.busy) || e.button || e.target.closest('.leaflet-control, .leaflet-popup, .leaflet-marker-icon')) return;
      start = anc.mouseEventToLatLng(e);
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointermove', e => {
      if (!start) return;
      const b = L.latLngBounds(start, anc.mouseEventToLatLng(e));
      if (rect) rect.setBounds(b); else rect = L.rectangle(b, { color: '#b00020', weight: 1.5, interactive: false }).addTo(anc);
    });
    el.addEventListener('pointerup', () => {
      start = null;
      if (!rect) return;
      const b = rect.getBounds(), items = [];
      anc.removeLayer(rect); rect = null;
      [old, estLayer, mine, sugLayer].forEach(g => g.eachLayer(m => { if (b.contains(m.getLatLng())) items.push(m.item); }));
      if (items.length < 25 || confirm('Delete ' + items.length + ' dots?')) dropItems(items);
    });
  }
  function setDeleting(on) {
    deleting = on;
    $('delMode').textContent = 'Delete mode: ' + (on ? 'on' : 'off');
    $('delMode').classList.toggle('on', on);
    $('delNote').textContent = on ? 'Click a dot to delete it, or drag a box around several. Turn off to move the map by dragging; zoom still works.' : 'Or click any single dot and choose Delete.';
    anc.getContainer().classList.toggle('deleting', on);
    anc.dragging[on ? 'disable' : 'enable']();
    anc.boxZoom[on ? 'disable' : 'enable']();
    anc.closePopup();
    if (on) resetBlock();
  }
  // Block fill: two clicked ends, the numbers between spaced by house number.
  let ghost = null, ends = [], nudged = {};
  const mode = () => document.querySelector('input[name=mode]:checked').value;
  const num = s => parseInt(s, 10) + (/^\d+\s+1\/2/.test(s) ? .5 : 0);
  function fillNumbers() {
    const a = +$('from').value, b = +$('to').value;
    let list = [];
    if (a && b && Math.abs(b - a) <= 200) {
      // The numbers the census actually has on this street, so skipped and odd numbering is right.
      const sameSide = (b - a) % 2 === 0;
      const known = censusNumbers($('street').value.trim()).filter(s => {
        const n = parseInt(s, 10);
        return n >= Math.min(a, b) && n <= Math.max(a, b) && (!sameSide || n % 2 === Math.abs(a % 2));
      });
      if (known.length) list = [...new Set([String(a), ...known, String(b)])].sort((x, y) => (num(x) - num(y)) * (b < a ? -1 : 1));
      else for (let n = a, dir = (b < a ? -1 : 1) * (sameSide ? 2 : 1); dir > 0 ? n <= b : n >= b; n += dir) list.push(n);
    }
    $('nums').value = list.join(', ');
    drawBlock();
  }
  let streetList = null;
  get('data/streets.json', {}).then(d => { streetList = Object.entries(d); if ($('from').value && $('to').value) fillNumbers(); });
  function censusNumbers(street) {
    if (!street || !streetList) return [];
    const [, dir, name] = addrKey('1 ' + street).split('|');
    return [...new Set(streetList.filter(([s]) => { const [, d, n] = addrKey('1 ' + s).split('|'); return n === name && (!dir || !d || d === dir); }).flatMap(([, v]) => v))];
  }
  function planned() {
    const a = +$('from').value, b = +$('to').value, street = $('street').value.trim();
    if (ends.length < 2 || !a || !b || a === b || !street) return [];
    const placed = addressSet(livePoints()), have = new Set();   // skip addresses that already have a dot
    const out = [];
    for (const item of $('nums').value.split(/[,\n]+/).map(s => s.trim())) {
      const f = (num(item) - a) / (b - a), address = item + ' ' + street;
      if (!(f >= 0 && f <= 1) || have.has(address.toLowerCase()) || placed(address)) continue;
      have.add(address.toLowerCase());
      const lat = ends[0].lat + (ends[1].lat - ends[0].lat) * f, lng = ends[0].lng + (ends[1].lng - ends[0].lng) * f;
      // Use the spot where the number was read off the sheet, if it is close to the line.
      const key = addrKey(address), read = f > 0 && f < 1 && pending.find(p => addrKey(p.address) === key && metresTo([p.lat, p.lng], [lat, lng]) < 40);
      const at = nudged[address] || read;  // dragged by hand or read off the sheet, so no longer an estimate
      out.push({ address, lat: +(at ? at.lat : lat).toFixed(7), lng: +(at ? at.lng : lng).toFixed(7), estimated: !at && f > 0 && f < 1, end: f === 0 || f === 1 });
    }
    return out;
  }
  function drawBlock() {
    if (!ghost) return;
    ghost.clearLayers();
    const list = planned();
    list.forEach(p => L.marker([p.lat, p.lng], { icon: dot('new'), draggable: true })
      .bindTooltip(esc(p.address))
      .on('dragend', e => {
        // The first and last dots move the whole line; any other dot moves alone.
        const l = e.target.getLatLng(), n = num(p.address);
        if (n === +$('from').value) ends[0] = l; else if (n === +$('to').value) ends[1] = l; else nudged[p.address] = l;
        drawBlock();
      }).addTo(ghost));
    ends.forEach((ll, i) => L.marker(ll, { icon: L.divIcon({ className: 'pin end', html: esc($(i ? 'to' : 'from').value || i + 1), iconSize: [42, 20], iconAnchor: [21, 24] }), draggable: true })
      .on('dragend', e => { ends[i] = e.target.getLatLng(); drawBlock(); }).addTo(ghost));
    const need = !$('street').value.trim() || !$('from').value || !$('to').value;
    $('ends').textContent = need ? 'Enter the street and both numbers.' : ends.length === 0 ? 'Now click house ' + $('from').value + '.' : ends.length === 1 ? 'Now click house ' + $('to').value + '.' : list.length + ' addresses ready. Check the yellow dots.';
    $('addBlock').disabled = !list.length;
    $('addBlock').textContent = list.length ? 'Add these ' + list.length : 'Add these';
  }
  function resetBlock() { ends = []; nudged = {}; $('from').value = $('to').value = $('nums').value = ''; drawBlock(); }
  $('from').oninput = $('to').oninput = fillNumbers;
  $('street').oninput = fillNumbers;
  $('nums').oninput = drawBlock;
  $('resetBlock').onclick = resetBlock;
  $('addBlock').onclick = () => {
    // A typed use is for the two end houses only; everything between is a dwelling.
    const use = useOrDwelling();
    snapshot();
    planned().forEach(({ end, ...p }) => added.push({ ...p, use: end ? use : 'Dwelling' }));
    resetBlock(); drawAdded();
  };
  document.querySelectorAll('input[name=mode]').forEach(r => r.onchange = () => {
    $('blockBox').hidden = mode() !== 'block'; $('oneBox').hidden = mode() !== 'one'; resetBlock();
  });

  function drawAdded() {
    store.set('eps-added', added);
    mine.clearLayers();
    added.forEach((p, i) => {
      const item = { kind: 'new', p };
      const m = L.marker([p.lat, p.lng], { icon: pin(i + 1), draggable: true })
        .bindTooltip(esc(p.address) + ' · ' + esc(p.use))
        .on('dragend', e => { snapshot(); const l = e.target.getLatLng(); p.lat = +l.lat.toFixed(7); p.lng = +l.lng.toFixed(7); delete p.estimated; drawAdded(); }).addTo(mine);
      editor(m, () => p, change => { snapshot(); Object.assign(p, change); drawAdded(); }, () => dropItems([item]));
      deletable(m, item);
    });
    $('n').textContent = added.length;
    $('undo').disabled = !history.length;
    suggest(); drawSug();
    drawEst();
    $('added').innerHTML = added.map((p, i) => '<div class="hit"><span class="x" data-i="' + i + '">×</span>' + (i + 1) + '. ' + esc(p.address) + '<br><small>' + esc(p.use) + '</small></div>').join('');
  }
  $('uses').innerHTML = [...new Set(geo.features.map(f => f.properties.use))].filter(Boolean).sort().map(u => '<option value="' + esc(u) + '">').join('');
  $('added').onclick = e => { if (e.target.dataset.i != null) dropItems([{ kind: 'new', p: added[+e.target.dataset.i] }]); };
  $('clearAdded').onclick = () => { if (confirm('Remove all points added in this browser?')) { snapshot(); added = []; drawAdded(); } };
  $('undoMoves').onclick = () => { if (confirm('Discard your unpublished grey dot changes and all unpublished deletions?')) { store.set('eps-edits', {}); store.set('eps-del', { ids: [], removed: [] }); location.hash = '#anchor'; location.reload(); } };
  $('dlGeo').onclick = () => download('addresses.geojson', JSON.stringify({ type: 'FeatureCollection', features: geo.features.filter(f => !gone(f)).map(({ id0, ...f }) => {
    const e = edits[id0];
    if (!e) return f;
    const { at, ...change } = e, p = { ...f.properties, ...change, edited: true };
    if (at) delete p.estimated;
    if (p.address !== f.properties.address) p.was = f.properties.was || f.properties.address;
    return { ...f, geometry: at ? { type: 'Point', coordinates: at } : f.geometry, properties: p };
  }).concat(added.map(p =>
    ({ type: 'Feature', geometry: { type: 'Point', coordinates: [p.lng, p.lat] }, properties: { address: p.address, use: p.use, added: true, ...(p.estimated && { estimated: true }) } }))), removed: removedOut(), rejected: [...new Set((geo.rejected || []).concat(del.rejected))],
    areas: doneRings().map(r => r.map(([lat, lng]) => [lng, lat])), focus: area && area.ring ? area.ring.map(p => [+p.lng.toFixed(7), +p.lat.toFixed(7)]) : null }));
  // An address that has a point again is no longer "removed".
  const removedOut = () => { const has = addressSet(livePoints()); return [...new Set((geo.removed || []).concat(del.removed))].filter(a => !has(a)); };
  const cell = s => { s = String(s); if (/^[=+\-@]/.test(s) && isNaN(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
  $('dlCsv').onclick = () => download('new_addresses.csv', 'address,use,lat,lng,estimated\n' + added.map(p => [p.address, p.use, p.lat, p.lng, p.estimated ? 'yes' : ''].map(cell).join(',')).join('\n'), 'text/csv');

  function tab(a) {
    $('tabAnc').classList.toggle('on', a); $('tabGeo').classList.toggle('on', !a);
    $('sideAnc').hidden = $('anc').hidden = !a; $('sideGeo').hidden = $('geo').hidden = a;
    if (a && !anc) { initAnchor(); drawBlock(); } else (a ? [anc] : [img, ref]).forEach(m => m.invalidateSize());
  }
  $('tabGeo').onclick = () => tab(false); $('tabAnc').onclick = () => tab(true);
  if (location.hash === '#anchor') tab(true);
  window.tools = { fitTransform, apply, load, img, ref };
})();
