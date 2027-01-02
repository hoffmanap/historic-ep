// Census view of the atlas: year switch, color-by, category filters and summary figures.
// data/census_<year>.json: addresses [label, lat, lon, placement]; households
// [address, people, size, race, birthplace, tenure, rent, value, wage, lodgers, occupation, residents, domestic workers], -1 = not recorded.
function census(map, renderer, files, area, drawAs, blocks) {
  const RAMP = ['#86b6ef', '#5598e7', '#2a78d6', '#1c5cab', '#0d366b'];
  const HUES = ['#2a78d6', '#eda100', '#1baf7a', '#4a3aa7'];
  const OCC_HUES = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#6a4ce2', '#5f594f'];
  const GRAY = '#9a958a';
  // Consumer Price Index (CPI-U, BLS): 2025 annual average, and the year each dollar figure refers to.
  const CPI_NOW = 321.9;
  const MONEY = {
    rent: { edges: [10, 20, 30, 50], round: 10, cpi: { 1930: 16.7, 1940: 14.0 } },
    value: { edges: [2000, 3500, 5000, 7500], round: 1000, cpi: { 1930: 16.7, 1940: 14.0 } },
    wage: { edges: [500, 1000, 2000], round: 100, cpi: { 1940: 13.9 }, none: 1 }   // wages were earned in 1939
  };
  const YEARS = [1900, 1910, 1920, 1930, 1940];
  const VARS = [
    { id: 'race', col: 3, name: 'Community of head', years: YEARS,
      cats: y => y < 1930 ? ['White (includes Mexican-origin)', 'Black', 'Other'] : ['Mexican-born', 'Mexican American (U.S.-born)', 'Anglo (U.S.-born white)', 'African American', 'Chinese', 'Other immigrant', 'Other U.S.-born'],
      color: (i, y) => (y < 1930 ? ['#257de0', '#6a4ce2', '#5f594f'] : ['#f47230', '#f2a600', '#257de0', '#6a4ce2', '#ec4647', '#00b894', '#5f594f'])[i] },
    { id: 'res', col: 11, multi: true, name: 'Community of residents (everyone)', years: YEARS,
      cats: y => VARS[0].cats(y), color: (i, y) => VARS[0].color(i, y) },
    { id: 'bpl', col: 4, name: 'Birthplace of head (state or country)', years: [1930, 1940], cats: y => data[y].places,
      color: i => i === 48 ? '#257de0' : i === 200 ? '#f47230' : i === 500 ? '#ec4647' : i < 100 ? '#f2a600' : '#00b894' },
    { id: 'size', col: 2, name: 'Household size', cats: ['1 person', '2–3', '4–5', '6–8', '9 or more'], colors: RAMP, years: YEARS },
    { id: 'ten', col: 5, name: 'Own or rent', cats: ['Owns', 'Rents'], colors: HUES, years: [1930, 1940] },
    { id: 'rent', col: 6, name: 'Monthly rent (renters)', cats: ['Under $10', '$10–19', '$20–29', '$30–49', '$50 or more'], colors: RAMP, years: [1930, 1940], na: 'Owner or not recorded' },
    { id: 'value', col: 7, name: 'Home value (owners)', cats: ['Under $2,000', '$2,000–3,499', '$3,500–4,999', '$5,000–7,499', '$7,500 or more'], colors: RAMP, years: [1930, 1940], na: 'Renter or not recorded' },
    { id: 'wage', col: 8, name: 'Household wages, 1939', cats: ['None', '$1–499', '$500–999', '$1,000–1,999', '$2,000 or more'], colors: RAMP, years: [1940] },
    { id: 'occ', col: 10, name: 'Occupation of head', colors: OCC_HUES, years: [1940],
      cats: ['Professional & managerial', 'Clerical & sales', 'Skilled trades', 'Factory & transport operatives', 'Domestic & other service', 'Farm & other laborers', 'None reported or unclear'] },
    { id: 'lodger', col: 9, name: 'Roomers, boarders & lodgers', cats: ['None', 'At least one'], colors: HUES, years: [1930, 1940] },
    { id: 'domestic', col: 12, name: 'Live-in domestic workers', cats: ['None', 'At least one'], colors: HUES, years: [1930, 1940] },
    { id: 'multigen', col: 13, name: 'Multigenerational (3+ generations)', cats: ['No', 'Yes'], colors: HUES, years: [1930, 1940] },
    { id: 'kin', col: 14, name: 'Doubled up with relatives', cats: ['Head, spouse and children only', 'Other relatives living in'], colors: HUES, years: [1930, 1940] },
    { id: 'building', col: 15, name: 'Households in the building', cats: ['1 household', '2–4', '5–9', '10 or more'], colors: RAMP, years: YEARS }
  ];
  const PLACE = ['On a Sanborn address point.', 'Spaced between two address points.', 'Located from the 1930 census file.', 'Estimated between two 1930 addresses.'];
  const data = {};
  YEARS.forEach((y, i) => {
    const f = files[i];
    const at = f.addresses.map(a => ({ label: a[0], ll: L.latLng(a[1], a[2]), place: a[3], rows: [] }));
    f.households.forEach(r => at[r[0]].rows.push(r));
    data[y] = { at, places: f.places, total: f.total, mapped: f.households.length, byLabel: new Map(at.map(a => [a.label, a])) };
  });

  const layer = L.layerGroup().addTo(map);
  const off = {};          // variable id -> set of hidden category numbers (-1 = not recorded)
  let year = null, by = VARS[0];
  const cats = (v, y) => typeof v.cats === 'function' ? v.cats(y) : v.cats;
  const color = (v, i, y) => i < 0 ? GRAY : v.color ? v.color(i, y) : v.colors[i];
  const naName = v => v.na || 'Not recorded';
  const active = y => VARS.filter(v => v.years.includes(y) && off[v.id] && off[v.id].size);
  const passes = (r, filters) => filters.every(v => v.multi ? residents(r, v).length > 0 : !off[v.id].has(r[v.col]));
  // [community, people] pairs of a household, leaving out communities that are filtered off.
  const residents = (r, v) => {
    const out = [];
    for (let i = 0; i < r[v.col].length; i += 2) if (!(off.res && off.res.has(r[v.col][i]))) out.push([r[v.col][i], r[v.col][i + 1]]);
    return out;
  };
  const RES = () => VARS.find(v => v.id === 'res');
  // People by community across households.
  const byCommunity = rows => {
    const n = new Map();
    rows.forEach(r => residents(r, RES()).forEach(([i, k]) => n.set(i, (n.get(i) || 0) + k)));
    return n;
  };
  const num = n => n.toLocaleString('en-US');
  // "about $190–390 today" for a money band, or '' when the variable is not money.
  function today(v, y, i) {
    const m = MONEY[v.id];
    if (!m || i < (m.none || 0)) return '';
    const k = i - (m.none || 0), x = d => '$' + num(Math.round(d * CPI_NOW / m.cpi[y] / m.round) * m.round);
    const range = k === 0 ? 'under ' + x(m.edges[0]) : k === m.edges.length ? x(m.edges[k - 1]) + ' or more' : x(m.edges[k - 1]) + '–' + x(m.edges[k]).slice(1);
    return range + ' in 2025 dollars';
  }
  const label = (v, y, i) => cats(v, y)[i] + (today(v, y, i) ? '<small class="now">' + today(v, y, i) + '</small>' : '');
  const people = rows => rows.reduce((s, r) => s + (off.res && off.res.size ? residents(r, RES()).reduce((t, p) => t + p[1], 0) : r[1]), 0);

  // Most common category among an address's households; gray when two or more tie.
  function lead(rows, v, y) {
    const n = v.multi ? byCommunity(rows) : new Map();
    if (!v.multi) rows.forEach(r => n.set(r[v.col], (n.get(r[v.col]) || 0) + 1));
    const top = [...n].sort((a, b) => b[1] - a[1]);
    return top.length > 1 && top[0][1] === top[1][1] ? GRAY : color(v, top[0][0], y);
  }

  // The popup card: one year at a time, drawn rather than listed.
  const SHORT = y => y < 1930 ? ['White (incl. Mexican)', 'Black', 'Other'] : ['Mexican-born', 'Mexican American', 'Anglo', 'African American', 'Chinese', 'Other immigrant', 'Other U.S.-born'];
  const JOBS = ['Professional / manager', 'Clerk / sales', 'Skilled trade', 'Factory / transport', 'Domestic / service', 'Laborer', null];
  const RENTS = ['under $10', '$10–19', '$20–29', '$30–49', '$50+'];
  const WORTH = ['under $2,000', '$2,000–3,499', '$3,500–4,999', '$5,000–7,499', '$7,500+'];
  let cardYear = 1930;
  const headColor = r => r[3] < 0 ? GRAY : color(VARS[0], r[3], cardYear);
  const plural = (n, word) => num(n) + ' ' + word + (n === 1 ? '' : 's');
  const everyone = rows => rows.reduce((s, r) => s + r[1], 0);

  function inside(a, y) {
    cardYear = y;
    const rows = a.rows, n = everyone(rows);
    const mix = new Map();
    rows.forEach(r => { for (let i = 0; i < r[11].length; i += 2) mix.set(r[11][i], (mix.get(r[11][i]) || 0) + r[11][i + 1]); });
    const list = [...mix].sort((p, q) => q[1] - p[1]).map(([i, k]) => [color(VARS[0], i, y), SHORT(y)[i], k]);
    // Only what is there: a fact with nobody behind it is left out.
    const chips = [];
    const count = (col, value) => rows.filter(r => r[col] === value).length;
    const of = k => rows.length > 1 ? ' <b>' + k + '/' + rows.length + '</b>' : '';
    const chip = (k, text) => k && chips.push('<span>' + text + of(k) + '</span>');
    chip(count(5, 1), 'Rent'); chip(count(5, 0), 'Own');
    chip(count(9, 1), 'Lodgers'); chip(count(12, 1), 'Live-in help'); chip(count(13, 1), '3 generations'); chip(count(14, 1), 'Extended family');
    const money = (id, col, words) => {
      const x = rows.map(r => r[col]).filter(i => i >= 0).sort((p, q) => p - q);
      if (!x.length) return '';
      const i = x[Math.floor(x.length / 2)], v = VARS.find(q => q.id === id);
      return '<div class="fig"><small>' + (x.length > 1 ? 'Typical ' : '') + (id === 'rent' ? (x.length > 1 ? 'rent a month' : 'Rent a month') : (x.length > 1 ? 'home value' : 'Home value')) + '</small><b>' + words[i] + '</b><small>' + today(v, y, i).replace(' in 2025 dollars', ' today') + '</small></div>';
    };
    const home = r => [
      r[3] >= 0 ? SHORT(y)[r[3]] : '',
      r[5] === 1 ? 'rents' + (r[6] >= 0 ? ' ' + RENTS[r[6]] : '') : r[5] === 0 ? 'owns' : '',
      r[10] >= 0 && JOBS[r[10]] ? JOBS[r[10]].toLowerCase() : '',
      r[9] === 1 ? 'takes lodgers' : ''
    ].filter(Boolean).join(' · ');
    const homes = [...rows].sort((p, q) => q[1] - p[1]).map(r => '<li><i style="background:' + headColor(r) + '">' + r[1] + '</i>' + (home(r) || 'No detail recorded') + '</li>').join('');
    return '<div class="heads"><div><b>' + num(n) + '</b><small>' + (n === 1 ? 'person' : 'people') + '</small></div><div><b>' + num(rows.length) + '</b><small>' + (rows.length === 1 ? 'household' : 'households') + '</small></div>' +
      (rows.length > 1 ? '<div><b>' + (n / rows.length).toFixed(1) + '</b><small>per household</small></div>' : '') + '</div>' +
      compBar(list) +
      (chips.length ? '<div class="facts">' + chips.join('') + '</div>' : '') +
      '<div class="figs">' + money('rent', 6, RENTS) + money('value', 7, WORTH) + '</div>' +
      '<details><summary>' + (rows.length === 1 ? 'The household' : 'Each household') + '</summary><ul class="homes">' + homes + '</ul></details>';
  }

  // opts: { year, use, note }. Returns an element; the year buttons redraw it in place.
  function card(labelText, opts = {}) {
    const el = document.createElement('div');
    el.className = 'card';
    const found = YEARS.map(y => data[y].byLabel.get(labelText));
    const most = Math.max(1, ...found.map(a => a ? everyone(a.rows) : 0));
    let at = YEARS.indexOf(opts.year);
    if (at < 0 || !found[at]) at = [3, 4, 2, 1, 0].find(i => found[i]) ?? -1;
    const draw = () => {
      const g = opts.use ? USE_GROUPS[useGroup(opts.use)] : null;
      el.innerHTML = '<h3>' + esc(labelText || 'No address recorded') + '</h3>' +
        (g ? '<span class="tag"><i style="background:' + g[1] + '"></i>' + esc(opts.use) + '</span>' : '') +
        (at < 0 ? '<p class="note">No census household matches this address, 1900–1940.</p>' :
          '<div class="years">' + YEARS.map((y, i) => {
            const a = found[i], n = a ? everyone(a.rows) : 0;
            return '<button type="button" data-i="' + i + '"' + (a ? '' : ' disabled') + (i === at ? ' class="on"' : '') + '><em>' + (a ? n : '–') + '</em><u><s style="height:' + (a ? Math.max(2, 30 * n / most) : 0) + 'px"></s></u>' + y + '</button>';
          }).join('') + '</div>' + inside(found[at], YEARS[at])) +
        (opts.note ? '<p class="foot">' + opts.note + '</p>' : '') +
        (at >= 0 && found[at].place ? '<p class="foot">' + PLACE[found[at].place] + '</p>' : '');
    };
    el.onclick = e => {
      e.stopPropagation();   // a redraw detaches the button, which the map would read as a click on itself
      const b = e.target.closest('button[data-i]');
      if (b) { at = +b.dataset.i; draw(); }
    };
    // Opening the household list makes the card taller; slide the map so its top stays on screen.
    el.addEventListener('toggle', () => {
      const pop = el.closest('.leaflet-popup');
      if (!pop) return;
      const over = pop.getBoundingClientRect().top - map.getContainer().getBoundingClientRect().top - 8;
      if (over < 0) map.panBy([0, over]);
    }, true);
    draw();
    return el;
  }

  // One grouped circle: the households of its addresses, split by the current color-by.
  function describe(items) {
    const rows = items.flatMap(it => it.rows), n = by.multi ? byCommunity(rows) : new Map();
    if (!by.multi) rows.forEach(r => n.set(r[by.col], (n.get(r[by.col]) || 0) + 1));
    const list = [...n].sort((a, b) => a[0] - b[0]), total = list.reduce((s, x) => s + x[1], 0);
    const named = [...list].sort((a, b) => b[1] - a[1]).map(([i, k]) => [color(by, i, year), i < 0 ? naName(by) : cats(by, year)[i], k]);
    return {
      parts: list.map(([i, k]) => [color(by, i, year), k]),
      text: '<div class="card tip"><div class="heads"><div><b>' + num(people(rows)) + '</b><small>people</small></div><div><b>' + num(rows.length) + '</b><small>' + (rows.length === 1 ? 'household' : 'households') + '</small></div></div>' + compBar(named) + '</div>'
    };
  }

  function drawDots() {
    layer.clearLayers();
    if (!year) return;
    const filters = active(year), style = drawAs();
    let shown = data[year].at.map(a => {
      const rows = a.rows.filter(r => passes(r, filters));
      return { a, ll: a.ll, rows, size: people(rows) };
    }).filter(it => it.rows.length && area.has(it.ll));
    if (style === 'groups') return groupDots(map, shown.filter(it => it.size), describe, renderer).forEach(m => layer.addLayer(m));
    if (style === 'blocks') {
      const { layers, loose } = blocks.draw(shown, describe, renderer);
      layers.forEach(m => layer.addLayer(m));
      blocks.empty(data[year].at.filter(a => a.rows.length).map(a => a.ll), area.has, year, renderer).forEach(m => layer.addLayer(m));
      shown = loose;
    }
    for (const { a, rows } of shown) {
      a.m = L.circleMarker(a.ll, { renderer, radius: Math.min(12, 2.5 + Math.sqrt(people(rows))), color: '#fff', weight: 1,
        fillColor: lead(rows, by, year), fillOpacity: .9 }).bindPopup(() => card(a.label, { year }));
      layer.addLayer(a.m);
    }
    if (style !== 'blocks') drawUnmatched();
  }

  // Houses on the Sanborn with no census household for this year: small hollow gray dots, so they do not look skipped.
  let mapped = [];
  const cell = ll => [Math.round(ll.lat / .0002), Math.round(ll.lng / .0002)];
  function drawUnmatched() {
    const near = new Set();
    data[year].at.forEach(a => {
      if (!a.rows.length) return;
      const [i, j] = cell(a.ll);
      near.add(i + ',' + j);
    });
    mapped.forEach(p => {
      const found = data[year].byLabel.get(p.address), [i, j] = cell(p.ll);
      if ((found && found.rows.length) || near.has(i + ',' + j) || !area.has(p.ll)) return;
      const text = '<b>' + p.address.replace(/[&<>]/g, '') + '</b><br>No ' + year + ' census household matched';
      layer.addLayer(L.circleMarker(p.ll, { renderer, radius: 3.5, color: '#6f6a63', weight: 1.2, fillColor: '#fff', fillOpacity: .85 }).bindPopup(text));
    });
  }

  // Households at addresses inside the focus area, or the map view if none is drawn.
  function inView(y) {
    const v = map.getBounds();
    return data[y].at.filter(a => area.active ? area.has(a.ll) : v.contains(a.ll)).flatMap(a => a.rows);
  }

  function stats(y, rows) {
    const has = id => VARS.find(v => v.id === id).years.includes(y);
    const share = (col, value) => {
      const known = rows.filter(r => r[col] >= 0);
      if (!known.length) return '–';
      const p = 100 * known.filter(r => r[col] === value).length / known.length;
      return (p > 0 && p < 1 ? p.toFixed(1) : Math.round(p)) + '%';
    };
    const sharing = () => {
      const known = rows.filter(r => r[15] >= 0);
      return known.length ? Math.round(100 * known.filter(r => r[15] > 0).length / known.length) + '%' : '–';
    };
    const median = (id) => {
      const v = VARS.find(x => x.id === id), x = rows.map(r => r[v.col]).filter(i => i >= 0).sort((a, b) => a - b);
      return x.length ? label(v, y, x[Math.floor(x.length / 2)]) : '–';
    };
    return [
      ['Households', num(rows.length)],
      ['People', num(people(rows))],
      ['People per household', rows.length ? (people(rows) / rows.length).toFixed(1) : '–'],
      ['Renting', has('ten') ? share(5, 1) : '–'],
      ...[['Mexican-born', 0], ['Mexican American', 1], ['Anglo', 2], ['African American', 3], ['Chinese', 4]].map(([k, i]) => {
        if (by.id !== 'res') return [k + ' heads', y < 1930 ? '–' : share(3, i)];
        const n = byCommunity(rows), all = [...n.values()].reduce((s, x) => s + x, 0);
        return [k + ' residents', y < 1930 || !all ? '–' : num(n.get(i) || 0)];
      }),
      ['With lodgers', has('lodger') ? share(9, 1) : '–'],
      ['With domestic workers', has('domestic') ? share(12, 1) : '–'],
      ['Multigenerational', has('multigen') ? share(13, 1) : '–'],
      ['Other relatives living in', has('kin') ? share(14, 1) : '–'],
      ['Sharing a building', sharing()],
      ['Median rent', has('rent') ? median('rent') : '–'],
      ['Median wages', has('wage') ? median('wage') : '–']
    ];
  }

  function panel() {
    if (!year) return;
    const all = inView(year), filters = active(year);
    const shown = all.filter(r => passes(r, filters));
    // Category bars: counted with every filter except this variable's own, so hidden ones keep a number.
    const rows = all.filter(r => passes(r, filters.filter(v => v !== by)));
    // Every community stays listed with its own count, so the hidden ones are counted without the resident filter.
    const tally = new Map();
    if (by.multi) rows.forEach(r => { for (let i = 0; i < r[11].length; i += 2) tally.set(r[11][i], (tally.get(r[11][i]) || 0) + r[11][i + 1]); });
    else rows.forEach(r => tally.set(r[by.col], (tally.get(r[by.col]) || 0) + 1));
    const base = by.multi ? [...tally.values()].reduce((s, x) => s + x, 0) : rows.length;
    let list = Object.entries(cats(by, year)).map(([i, n]) => [+i, n]);
    if (by.id === 'bpl') list.sort((a, b) => (tally.get(b[0]) || 0) - (tally.get(a[0]) || 0) || a[1].localeCompare(b[1]));
    if (!by.multi) list.push([-1, naName(by)]);
    const counts = list.map(([i]) => tally.get(i) || 0);
    const top = Math.max(1, ...counts);
    document.getElementById('cats').innerHTML = list.map(([i, name], k) => !counts[k] && (i < 0 || (by.id === 'bpl' && !(off.bpl && off.bpl.has(i)))) ? '' :
      '<label class="cat"><input type="checkbox" data-i="' + i + '"' + (off[by.id] && off[by.id].has(i) ? '' : ' checked') + '>' +
      '<i style="background:' + color(by, i, year) + '"></i><span>' + (i < 0 ? name : label(by, year, i)) + '</span><b>' + num(counts[k]) +
      ' <small>' + (base ? Math.round(100 * counts[k] / base) : 0) + '%</small></b>' +
      '<u><em style="width:' + 100 * counts[k] / top + '%;background:' + color(by, i, year) + '"></em></u><button type="button" data-only="' + i + '">only</button></label>').join('');
    document.getElementById('chips').innerHTML = filters.length ?
      filters.map(v => '<button data-v="' + v.id + '" title="Remove this filter">' + v.name + ' ✕</button>').join('') : '';
    document.getElementById('tiles').innerHTML = stats(year, shown).map(([k, v]) => '<div><small>' + k + '</small><b>' + v + '</b></div>').join('');
    // A year is left out of the comparison when it cannot apply one of the filters.
    const wanted = VARS.filter(v => off[v.id] && off[v.id].size);
    const cols = YEARS.map(y => {
      // Race categories differ before 1930, so a race filter cannot carry across that year.
      const ok = wanted.every(v => v.years.includes(y) && (!['race', 'res'].includes(v.id) || (y < 1930) === (year < 1930)));
      return ok ? stats(y, inView(y).filter(r => passes(r, wanted))) : null;
    });
    document.getElementById('years').innerHTML = '<table class="cmp"><tr><th></th>' + YEARS.map(y => '<th>' + y + '</th>').join('') + '</tr>' +
      stats(year, []).map(([k], i) => '<tr><th>' + k + '</th>' + cols.map(c => '<td>' + (c ? c[i][1] : '–') + '</td>').join('') + '</tr>').join('') +
      '</table><p class="note">Each year matches a different share of households to a location, so compare percentages, not counts.</p>';
    const d = data[year];
    document.getElementById('coverage').innerHTML = year + ': ' + num(d.mapped) + ' of ' + num(d.total.households) + ' census households (' +
      Math.round(100 * d.mapped / d.total.households) + '%) are on this map. The rest have no usable address, match no location or fall off the sheets.';
  }

  // Every matched household inside a fixed outline, year by year. Map filters do not apply.
  function change(has) {
    const pct = (k, n) => n ? Math.round(100 * k / n) + '%' : '–';
    const cols = YEARS.map(y => {
      const rows = data[y].at.filter(a => has(a.ll)).flatMap(a => a.rows);
      const ppl = everyone(rows), mix = new Map();
      rows.forEach(r => { for (let i = 0; i < r[11].length; i += 2) mix.set(r[11][i], (mix.get(r[11][i]) || 0) + r[11][i + 1]); });
      const all = [...mix.values()].reduce((s, x) => s + x, 0);
      const share = (col, test) => { const known = rows.filter(r => r[col] >= 0); return pct(known.filter(r => test(r[col])).length, known.length); };
      const who = i => y < 1930 ? '–' : pct(mix.get(i) || 0, all);
      const late = y >= 1930;
      return [num(rows.length), num(ppl), rows.length ? (ppl / rows.length).toFixed(1) : '–',
        who(0), who(1), who(2), who(3), who(4),
        late ? '–' : pct(mix.get(0) || 0, all), late ? '–' : pct(mix.get(1) || 0, all),
        late ? share(5, x => x === 1) : '–', late ? share(9, x => x === 1) : '–', late ? share(13, x => x === 1) : '–',
        share(15, x => x > 0)];
    });
    const names = ['Households', 'People', 'Per household', 'Mexican-born', 'Mexican American', 'Anglo', 'African American', 'Chinese',
      'White (incl. Mexican)', 'Black', 'Renting', 'With lodgers', '3 generations', 'Sharing a building'];
    return '<table class="cmp"><tr><th></th>' + YEARS.map(y => '<th>' + y + '</th>').join('') + '</tr>' +
      names.map((k, i) => '<tr><th>' + k + '</th>' + cols.map(c => '<td>' + c[i] + '</td>').join('') + '</tr>').join('') + '</table>';
  }

  const select = document.getElementById('by');
  function options() {
    select.innerHTML = VARS.map(v => '<option value="' + v.id + '"' + (v.years.includes(year) ? '' : ' disabled') + '>' + v.name +
      (v.years.includes(year) ? '' : ' (not in ' + year + ')') + '</option>').join('');
    select.value = by.id;
  }
  const redraw = () => { drawDots(); panel(); };
  select.onchange = () => { by = VARS.find(v => v.id === select.value); redraw(); };
  document.getElementById('cats').onchange = e => {
    const set = off[by.id] || (off[by.id] = new Set()), i = +e.target.dataset.i;
    e.target.checked ? set.delete(i) : set.add(i);
    redraw();
  };
  document.getElementById('chips').onclick = e => { if (e.target.dataset.v) { delete off[e.target.dataset.v]; redraw(); } };
  // "only" hides every other category of the current variable, in every year.
  document.getElementById('cats').onclick = e => {
    const keep = e.target.dataset.only;
    if (keep === undefined) return;
    e.preventDefault();
    const all = new Set([-1]);
    YEARS.filter(y => by.years.includes(y)).forEach(y => Object.keys(cats(by, y)).forEach(i => all.add(+i)));
    all.delete(+keep);
    off[by.id] = all;
    redraw();
  };
  map.on('moveend', panel);

  return {
    addresses(list) { mapped = list; },
    change,
    layer, redraw, drawDots,
    setYear(y) {
      // 1900–1920 code race differently, so a race filter does not carry into or out of it.
      if (y && year && (y < 1930) !== (year < 1930)) { delete off.race; delete off.res; }
      year = y;
      if (y) { if (!by.years.includes(y)) by = VARS[0]; options(); }
      else document.getElementById('coverage').textContent = '';
      redraw();
    },
    card,
    search(text, limit) {
      const y = year || 1930;
      return data[y].at.filter(a => a.label.toLowerCase().includes(text)).slice(0, Math.max(0, limit)).map(a => ({
        address: a.label, ll: a.ll, note: y + ' census',
        m: { openPopup: () => L.popup().setLatLng(a.ll).setContent(card(a.label, { year: y })).openOn(map) },
        show: () => { if (!year) document.querySelector('#modes [data-m="' + y + '"]').click(); }
      }));
    }
  };
}
