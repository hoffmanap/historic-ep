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
    const n = Object.keys(edits).length;
    $('moved').textContent = n ? n + ' existing point' + (n > 1 ? 's' : '') + ' changed. Download the file to keep the change.' : '';
  };
  // moves made before editing existed
  Object.entries(store.get('eps-moved', {})).forEach(([id, at]) => { edits[id] = { ...edits[id], at }; });
  store.set('eps-moved', {});
  const current = f => ({ ...f.properties, at: f.geometry.coordinates, ...edits[f.id0] });

  // A small form in a popup to change a point's address or use.
  function editor(marker, values, save) {
    marker.bindPopup(() => {
      const box = document.createElement('form'), v = values();
      box.className = 'edit';
      box.innerHTML = '<label>Address<input name="address" value="' + esc(v.address) + '"></label><label>Use<input name="use" list="uses" value="' + esc(v.use) + '"></label><button class="primary">Save</button>';
      box.onsubmit = e => {
        e.preventDefault();
        const address = box.address.value.trim();
        if (address) { marker.closePopup(); save({ address, use: box.use.value.trim() }); }
      };
      return box;
    });
    return marker;
  }
  function drawOld(f) {
    const v = current(f);
    const m = L.marker([v.at[1], v.at[0]], { icon: dot('old'), draggable: true })
      .bindTooltip(esc(v.address) + ' · ' + esc(v.use))
      .on('dragend', e => {
        const l = e.target.getLatLng();
        edits[f.id0] = { ...edits[f.id0], at: [+l.lng.toFixed(7), +l.lat.toFixed(7)] };
        saveEdits();
      })
      .addTo(anc);
    editor(m, () => current(f), change => {
      edits[f.id0] = { ...edits[f.id0], ...change };
      saveEdits(); m.setTooltipContent(esc(change.address) + ' · ' + esc(change.use));
    });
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
    geo.features.forEach(drawOld);
    saveEdits();
    // Saved points that have since been published would otherwise be added twice.
    const published = new Set(geo.features.map(f => f.properties.address + '@' + f.geometry.coordinates.join(',')));
    added = added.filter(p => !published.has(p.address + '@' + [p.lng, p.lat].join(',')));
    estLayer = L.layerGroup().addTo(anc);
    anc.on('moveend', drawEst);
    $('showEst').onchange = drawEst;
    mine = L.layerGroup().addTo(anc);
    ghost = L.layerGroup().addTo(anc);
    anc.on('click', e => {
      if (mode() === 'block') {
        if (ends.length < 2) { ends.push(e.latlng); drawBlock(); }
        return;
      }
      const address = $('addr').value.trim();
      if (!address) { $('addr').focus(); return; }
      added.push({ address, use: $('use').value.trim(), lat: +e.latlng.lat.toFixed(7), lng: +e.latlng.lng.toFixed(7) });
      $('addr').value = address.replace(/^\d+/, n => +n + 2);
      drawAdded();
    });
    drawAdded();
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
  const est = new Map(), shownEst = new Map();
  let estLayer = null;
  async function loadEstimates() {
    for (const year of [1920, 1930, 1940]) {
      const data = await get('data/census_' + year + '.json', { addresses: [] });
      data.addresses.forEach(([address, lat, lng, how]) => {
        if (!how) return;
        const k = addrKey(address);
        if (!est.has(k)) est.set(k, { address, lat, lng, years: [] });
        est.get(k).years.push(year);
      });
    }
    drawEst();
  }
  function drawEst() {
    if (!estLayer) return;
    const taken = new Set(geo.features.map(f => current(f).address).concat(added.map(p => p.address)).map(addrKey));
    const on = $('showEst').checked, near = anc.getZoom() >= 18, view = anc.getBounds().pad(.3);
    for (const [k, p] of est) {
      const want = on && near && !taken.has(k) && view.contains([p.lat, p.lng]), m = shownEst.get(k);
      if (!want) { if (m) { estLayer.removeLayer(m); shownEst.delete(k); } continue; }
      if (!m) shownEst.set(k, estMarker(p).addTo(estLayer));
    }
    $('estNote').textContent = !on ? '' : !near ? 'Zoom in to see the blue dots.' : 'Blue dots are already in the census map. Leave the correct ones alone. Drag a wrong one onto its building, or click it to set the use.';
  }
  const useOrDwelling = () => $('use').value.trim() || 'Dwelling';
  function estMarker(p) {
    const keep = (address, use, at) => { added.push({ address, use, lat: +at.lat.toFixed(7), lng: +at.lng.toFixed(7) }); drawAdded(); };
    const m = L.marker([p.lat, p.lng], { icon: dot('est'), draggable: true })
      .bindTooltip(esc(p.address) + ' · estimated, ' + p.years.join(' & '))
      .on('dragend', e => keep(p.address, useOrDwelling(), e.target.getLatLng()));
    editor(m, () => ({ address: p.address, use: useOrDwelling() }), c => keep(c.address, c.use, L.latLng(p.lat, p.lng)));
    // While a block end is being chosen, a click on a blue dot counts as a click on the map.
    m.on('click', e => {
      if (mode() === 'block' && ends.length < 2 && $('street').value.trim() && $('from').value && $('to').value) {
        m.closePopup(); ends.push(e.latlng); drawBlock();
      }
    });
    return m;
  }
  // Block fill: two clicked ends, the numbers between spaced by house number.
  let ghost = null, ends = [], nudged = {};
  const mode = () => document.querySelector('input[name=mode]:checked').value;
  const num = s => parseInt(s, 10) + (/^\d+\s+1\/2/.test(s) ? .5 : 0);
  function fillNumbers() {
    const a = +$('from').value, b = +$('to').value, list = [];
    if (a && b && Math.abs(b - a) <= 200) {
      const step = (b - a) % 2 ? 1 : 2, dir = b < a ? -step : step;
      for (let n = a; dir > 0 ? n <= b : n >= b; n += dir) list.push(n);
    }
    $('nums').value = list.join(', ');
    drawBlock();
  }
  function planned() {
    const a = +$('from').value, b = +$('to').value, street = $('street').value.trim();
    if (ends.length < 2 || !a || !b || a === b || !street) return [];
    const have = new Set(geo.features.map(f => current(f).address).concat(added.map(p => p.address)).map(s => String(s).toLowerCase()));
    const out = [];
    for (const item of $('nums').value.split(/[,\n]+/).map(s => s.trim())) {
      const f = (num(item) - a) / (b - a), address = item + ' ' + street;
      if (!(f >= 0 && f <= 1) || have.has(address.toLowerCase())) continue;
      have.add(address.toLowerCase());
      const at = nudged[address];  // dragged by hand, so no longer an estimate
      out.push({ address, lat: +(at ? at.lat : ends[0].lat + (ends[1].lat - ends[0].lat) * f).toFixed(7), lng: +(at ? at.lng : ends[0].lng + (ends[1].lng - ends[0].lng) * f).toFixed(7), estimated: !at && f > 0 && f < 1 });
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
  $('street').oninput = $('nums').oninput = drawBlock;
  $('resetBlock').onclick = resetBlock;
  $('addBlock').onclick = () => {
    const use = $('use').value.trim();
    planned().forEach(p => added.push({ ...p, use }));
    resetBlock(); drawAdded();
  };
  document.querySelectorAll('input[name=mode]').forEach(r => r.onchange = () => {
    $('blockBox').hidden = mode() !== 'block'; $('oneBox').hidden = mode() !== 'one'; resetBlock();
  });

  function drawAdded() {
    store.set('eps-added', added);
    mine.clearLayers();
    added.forEach((p, i) => {
      const m = L.marker([p.lat, p.lng], { icon: pin(i + 1), draggable: true })
        .bindTooltip(esc(p.address) + ' · ' + esc(p.use))
        .on('dragend', e => { const l = e.target.getLatLng(); p.lat = +l.lat.toFixed(7); p.lng = +l.lng.toFixed(7); delete p.estimated; drawAdded(); }).addTo(mine);
      editor(m, () => p, change => { Object.assign(p, change); drawAdded(); });
    });
    $('n').textContent = added.length;
    drawEst();
    $('added').innerHTML = added.map((p, i) => '<div class="hit"><span class="x" data-i="' + i + '">×</span>' + (i + 1) + '. ' + esc(p.address) + '<br><small>' + esc(p.use) + '</small></div>').join('');
  }
  $('uses').innerHTML = [...new Set(geo.features.map(f => f.properties.use))].filter(Boolean).sort().map(u => '<option value="' + esc(u) + '">').join('');
  $('added').onclick = e => { if (e.target.dataset.i != null) { added.splice(+e.target.dataset.i, 1); drawAdded(); } };
  $('clearAdded').onclick = () => { if (confirm('Remove all points added in this browser?')) { added = []; drawAdded(); } };
  $('undoMoves').onclick = () => { if (confirm('Undo your unpublished changes to grey dots?')) { store.set('eps-edits', {}); location.hash = '#anchor'; location.reload(); } };
  $('dlGeo').onclick = () => download('addresses.geojson', JSON.stringify({ type: 'FeatureCollection', features: geo.features.map(({ id0, ...f }) => {
    const e = edits[id0];
    if (!e) return f;
    const { at, ...change } = e, p = { ...f.properties, ...change, edited: true };
    if (at) delete p.estimated;
    if (p.address !== f.properties.address) p.was = f.properties.was || f.properties.address;
    return { ...f, geometry: at ? { type: 'Point', coordinates: at } : f.geometry, properties: p };
  }).concat(added.map(p =>
    ({ type: 'Feature', geometry: { type: 'Point', coordinates: [p.lng, p.lat] }, properties: { address: p.address, use: p.use, added: true, ...(p.estimated && { estimated: true }) } }))) }));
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
