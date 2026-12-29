// Shared by the atlas (index.html) and the tools (tools.html)
const USE_GROUPS = [
  ['Dwelling', '#2f6db5', /^dwelling$/i],
  ['Tenements & apartments', '#c0392b', /^(tenements|apartments)$/i],
  ['Lodging & hotels', '#8e44ad', /^(lodging|loding|hotel)$/i],
  ['Retail & services', '#e08a00', /store(?!house)|restaurant|saloon|laundry|clean|secondhand|cobbler|cigar|candy|plumbing|paint|printing|lithograph|office|wholesale/i],
  ['Trades, transport & storage', '#6b5b45', /livery|carriage|wagon|buggy|blacksmith|carpenter|workshop|garage|storage|warehouse|ware room|transfer|factory/i],
  ['Civic & culture', '#1f8a70', /orpheum|church|park|library|ymca|school|consulate/i],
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

function download(name, content, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(content instanceof Blob ? content : new Blob([content], { type: type || 'application/json' }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
