"""Build the census layer for 1900 to 1940.

Usage: python scripts/build_census.py <repo> <1900.csv> <1910.csv> <1920.csv> <1930.csv> <1940.csv> <ipums .dat.gz>
The CSVs are the Brown (John Logan) person files; the IPUMS fixed-width extract (usa_00013) adds
1930 and 1940 household attributes, joined on histid.
Writes data/census_<year>.json: one row per household, grouped into coarse categories, with no
names, record IDs or ages. The input files must not be committed. Needs pandas, numpy, Pillow.

Each address is located by the first of:
  0  the hand-placed address point with that number and street
  1  spacing by house number between two hand-placed points
  2  the 1930 file's coordinates for that number and street
  3  spacing by house number between two 1930 addresses
Run again after adding sheets or points.
"""
import collections
import json, math, re, sys
import numpy as np, pandas as pd
from PIL import Image

TYPES = {'st', 'street', 'ave', 'av', 'avenue', 'blvd', 'rd', 'road', 'dr', 'drive', 'pl', 'place', 'way', 'ct', 'court'}
DIRS = {'n': 'n', 's': 's', 'e': 'e', 'w': 'w', 'north': 'n', 'south': 's', 'east': 'e', 'west': 'w'}
# Spellings of one street that differ between census years and the maps.
ALIASES = {'saintvrain': 'stvrain', 'sainturain': 'stvrain', 'saintvarin': 'stvrain', 'saintvarine': 'stvrain',
           'saintveain': 'stvrain', 'yandall': 'yandell', 'riveria': 'rivera', 'happer': 'harper', 'gramma': 'grama',
           'aryona': 'arizona', 'missiouri': 'missouri', 'maggoffin': 'magoffin', 'magofin': 'magoffin',
           'sanantonia': 'sanantonio', 'alemeda': 'alameda', 'nobile': 'noble',
           'saragosaaly': 'zaragozaaly', 'zaragosaaly': 'zaragozaaly', 'zaragozaalley': 'zaragozaaly',
           'conaulaly': 'consulaly', 'conuslaly': 'consulaly', 'hildalgoaly': 'hidalgoaly', 'hidalgocalyan': 'hidalgoaly'}
MAX_GAP = 250  # metres between the two anchors used to space addresses


def key(text):
    """(house number, street, direction); None if there is no house number."""
    t = re.sub(r' El Paso, TX$', '', str(text).strip())
    m = re.match(r'(\d+)(\s+1/2)?\s+(.*)', t)
    if not m:
        return None
    words = re.sub(r'[^a-z0-9 ]', ' ', m[3].lower()).split()
    direction = ''
    if len(words) > 1 and words[0] in DIRS:
        direction, words = DIRS[words[0]], words[1:]
    if len(words) > 1 and words[-1] in TYPES:
        words = words[:-1]
    # A "1/2" address is its own unit and only matches another "1/2" address.
    street = ''.join(words)
    return m[1] + ('h' if m[2] else ''), ALIASES.get(street, street), direction


def merc(lat, lon):
    return np.array([np.radians(lon) * 6378137, np.log(np.tan(np.pi / 4 + np.radians(lat) / 2)) * 6378137])


def metres(a, b):
    return math.hypot((a[0] - b[0]) * 110900, (a[1] - b[1]) * 94600)


def interpolator(anchors):
    """anchors: [(address, lat, lon)]. Returns f(address) -> (lat, lon) or None."""
    groups, sides = {}, {}
    for address, lat, lon in anchors:
        k = key(address)
        if not k:
            continue
        n = int(k[0].rstrip('h'))
        groups.setdefault((k[1], n % 2, n // 100), []).append((n, k[2], lat, lon))
        sides.setdefault(k[1], set()).add(k[2])

    def place(address):
        k = key(address)
        if not k:
            return None
        n = int(k[0].rstrip('h'))
        found = groups.get((k[1], n % 2, n // 100), [])
        same = [g for g in found if g[1] == k[2]]
        if not same and len(sides.get(k[1], ())) == 1:
            same = [g for g in found if not g[1] or not k[2]]
        below = [g for g in same if g[0] <= n]
        above = [g for g in same if g[0] >= n]
        if not below or not above:
            return None  # never extrapolate past the last anchor
        lo, hi = max(below)[0], min(above)[0]
        p = np.mean([g[2:] for g in same if g[0] == lo], axis=0)
        q = np.mean([g[2:] for g in same if g[0] == hi], axis=0)
        if metres(p, q) > MAX_GAP:
            return None
        f = 0 if hi == lo else (n - lo) / (hi - lo)
        return tuple(p + (q - p) * f)

    return place


def pick(table, k, sides):
    """Candidate for (number, street, direction); a missing N/S/E/W matches only if it is unambiguous."""
    found = table.get(k[:2], {})
    if k[2] in found:
        return found[k[2]]
    if len(found) == 1 and len(sides.get(k[:2], ())) <= 1:
        d, v = next(iter(found.items()))
        if not d or not k[2]:
            return v
    return None


def read_brown(path):
    d = pd.read_csv(path, low_memory=False, dtype=str)
    d = d.loc[:, ~d.columns.duplicated()]
    d['histid'] = d.histid.str.upper()
    return d


def census_address(r):
    """(label, key) from a Brown row, or None."""
    if not isinstance(r.B_hn, str) or not isinstance(r.B_stfull, str):
        return None
    half = ' 1/2' if isinstance(r.M_hn, str) and re.fullmatch(r'\d+\s+1/2', r.M_hn.strip()) else ''
    street = r.B_stfull.strip()
    # Some years keep N/S/E/W only in the second spelling of the street.
    m = re.match(r'\s*(north|south|east|west|[nsew])\b\.?\s', str(r.M_stfull), re.I)
    k = key(r.B_hn.strip() + half + ' ' + street)
    if not k:
        return None
    if not k[2] and m:
        d = DIRS[m[1].lower()]
        k = (k[0], k[1], d)
        street = d.upper() + ' ' + street
    return r.B_hn.strip() + half + ' ' + street, k


def band(value, edges):
    """Index of the band holding value; edges are the lower limits of bands 1, 2, ..."""
    return int(np.searchsorted(edges, value, side='right'))


def read_ipums(path):
    spec = {'year': (1, 4), 'ownershp': (65, 65), 'rent': (68, 71), 'rent30': (72, 75), 'valueh': (76, 82),
            'relate': (97, 98), 'related': (99, 102), 'race': (103, 103), 'hispan': (107, 107), 'bpl': (111, 113),
            'occ': (119, 122),
            'incwage': (123, 128), 'histid': (131, 166)}
    d = pd.read_fwf(path, compression='gzip', header=None, names=list(spec), dtype={'histid': str},
                    colspecs=[(a - 1, b) for a, b in spec.values()])
    d = d[d.year.isin([1930, 1940])].copy()
    d['histid'] = d.histid.str.upper()
    return d.drop(columns='year').set_index('histid')


def occupation(code):
    """Major group of a 1940 census occupation code (IPUMS OCC; usa.ipums.org/usa/volii/occ1940.shtml)."""
    if code >= 995:
        return 6                      # none reported or not classifiable
    if code in (98, 99) or code >= 844:
        return 5                      # farm and other laborers
    for group, top in enumerate((156, 298, 398, 496, 798)):
        if code <= top:
            return group
    return -1


PLACES = {
    1: 'Alabama',
    2: 'Alaska',
    4: 'Arizona',
    5: 'Arkansas',
    6: 'California',
    8: 'Colorado',
    9: 'Connecticut',
    10: 'Delaware',
    11: 'District of Columbia',
    12: 'Florida',
    13: 'Georgia',
    15: 'Hawaii',
    16: 'Idaho',
    17: 'Illinois',
    18: 'Indiana',
    19: 'Iowa',
    20: 'Kansas',
    21: 'Kentucky',
    22: 'Louisiana',
    23: 'Maine',
    24: 'Maryland',
    25: 'Massachusetts',
    26: 'Michigan',
    27: 'Minnesota',
    28: 'Mississippi',
    29: 'Missouri',
    30: 'Montana',
    31: 'Nebraska',
    32: 'Nevada',
    33: 'New Hampshire',
    34: 'New Jersey',
    35: 'New Mexico',
    36: 'New York',
    37: 'North Carolina',
    38: 'North Dakota',
    39: 'Ohio',
    40: 'Oklahoma',
    41: 'Oregon',
    42: 'Pennsylvania',
    44: 'Rhode Island',
    45: 'South Carolina',
    46: 'South Dakota',
    47: 'Tennessee',
    48: 'Texas',
    49: 'Utah',
    50: 'Vermont',
    51: 'Virginia',
    53: 'Washington',
    54: 'West Virginia',
    55: 'Wisconsin',
    56: 'Wyoming',
    90: 'Native American',
    99: 'United States (unspecified)',
    100: 'American Samoa',
    105: 'Guam',
    110: 'Puerto Rico',
    115: 'U.S. Virgin Islands',
    120: 'Other US Possessions',
    150: 'Canada',
    155: 'St. Pierre and Miquelon',
    160: 'Atlantic Islands',
    199: 'North America (unspecified)',
    200: 'Mexico',
    210: 'Central America',
    250: 'Cuba',
    260: 'West Indies',
    299: 'Americas, n.s.',
    300: 'SOUTH AMERICA',
    400: 'Denmark',
    401: 'Finland',
    402: 'Iceland',
    403: 'Lapland, n.s.',
    404: 'Norway',
    405: 'Sweden',
    410: 'England',
    411: 'Scotland',
    412: 'Wales',
    413: 'United Kingdom (unspecified)',
    414: 'Ireland',
    419: 'Northern Europe (unspecified)',
    420: 'Belgium',
    421: 'France',
    422: 'Liechtenstein',
    423: 'Luxembourg',
    424: 'Monaco',
    425: 'Netherlands',
    426: 'Switzerland',
    429: 'Western Europe (unspecified)',
    430: 'Albania',
    431: 'Andorra',
    432: 'Gibraltar',
    433: 'Greece',
    434: 'Italy',
    435: 'Malta',
    436: 'Portugal',
    437: 'San Marino',
    438: 'Spain',
    439: 'Vatican City',
    440: 'Southern Europe (unspecified)',
    450: 'Austria',
    451: 'Bulgaria',
    452: 'Czechoslovakia',
    453: 'Germany',
    454: 'Hungary',
    455: 'Poland',
    456: 'Romania',
    457: 'Yugoslavia',
    458: 'Central Europe (unspecified)',
    459: 'Eastern Europe (unspecified)',
    460: 'Estonia',
    461: 'Latvia',
    462: 'Lithuania',
    463: 'Baltic States (unspecified)',
    465: 'Other USSR/Russia',
    499: 'Europe (unspecified)',
    500: 'China',
    501: 'Japan',
    502: 'Korea',
    509: 'East Asia (unspecified)',
    510: 'Brunei',
    511: 'Cambodia (Kampuchea)',
    512: 'Indonesia',
    513: 'Laos',
    514: 'Malaysia',
    515: 'Philippines',
    516: 'Singapore',
    517: 'Thailand',
    518: 'Vietnam',
    519: 'Southeast Asia (unspecified)',
    520: 'Afghanistan',
    521: 'India',
    522: 'Iran',
    523: 'Maldives',
    524: 'Nepal',
    530: 'Bahrain',
    531: 'Cyprus',
    532: 'Iraq',
    533: 'Iraq/Saudi Arabia',
    534: 'Israel/Palestine',
    535: 'Jordan',
    536: 'Kuwait',
    537: 'Lebanon',
    538: 'Oman',
    539: 'Qatar',
    540: 'Saudi Arabia',
    541: 'Syria',
    542: 'Turkey',
    543: 'United Arab Emirates',
    544: 'Yemen Arab Republic (North)',
    545: 'Yemen, PDR (South)',
    546: 'Persian Gulf States, n.s.',
    547: 'Middle East (unspecified)',
    548: 'Southwest Asia, nec/ns',
    549: 'Asia Minor (unspecified)',
    550: 'South Asia, nec',
    599: 'Asia, nec/ns',
    600: 'AFRICA',
    700: 'Australia and New Zealand',
    710: 'Pacific Islands',
    800: 'Antarctica (unspecified)/nec',
    900: 'Abroad (unknown) or at sea',
    950: 'Other',
}


def community(h):
    """Head of household, from race, birthplace and Hispanic origin (1930 and 1940)."""
    abroad = 100 <= h.bpl < 997
    if h.race == 2:
        return 3                      # African American
    if h.race == 4 or h.bpl == 500:
        return 4                      # Chinese
    if h.bpl == 200:
        return 0                      # born in Mexico
    if 1 <= h.hispan <= 4 and not abroad:
        return 1                      # Mexican American and other U.S.-born Hispanic
    if abroad:
        return 5                      # other immigrant
    return 2 if h.race == 1 else 6    # U.S.-born white (Anglo), or other


def households(d, year):
    """One row per household: address, size and category codes (-1 = not recorded)."""
    rows = []
    # Households recorded under the same dwelling (building) number in the same enumeration district.
    sharing = d.drop_duplicates('B_hh').groupby(['B_ed', 'B_dwell']).size().to_dict()
    for _, g in d.groupby('B_hh', sort=False):
        g = g.sort_values('B_head', ascending=False)
        h = next((g.iloc[i] for i in range(len(g)) if g.iloc[i].B_head == '1'), g.iloc[0])
        addr = census_address(h)
        n = len(g)
        size = band(n, [2, 4, 6, 9])
        race = bpl = ten = rent = value = wage = lodger = occ = domestic = multigen = kin = -1
        building = band(sharing[h.B_ed, h.B_dwell], [2, 5, 10]) if (h.B_ed, h.B_dwell) in sharing else -1
        if year < 1930:
            race = {'1': 0, '2': 1, '3': 2}.get(h.B_race, -1)
        else:
            if pd.notna(h.hispan):
                if year == 1940 and pd.notna(h.occ):
                    occ = occupation(int(h.occ))
                race = community(h)
                bpl = int(h.bpl) if h.bpl < 997 else -1
                ten = {1: 0, 2: 1}.get(h.ownershp, -1)
                r = h.rent30 if year == 1930 else h.rent
                if ten == 1 and 0 < r < 9998:
                    rent = band(r, [10, 20, 30, 50])
                if ten == 0 and 0 < h.valueh < 9999998:
                    value = band(h.valueh, [2000, 3500, 5000, 7500])
                # IPUMS detailed relationship: roomers, boarders, lodgers and tenants; live-in domestic workers.
                lodger = int(g.related.isin([1201, 1202, 1203, 1204, 1205, 1240, 1241]).any())
                domestic = int(g.related.isin([1211, 1212, 1213, 1214, 1215, 1216, 1251]).any())
                # Relatives beyond the head, spouse and children; three or more generations by relationship to the head.
                rel = g.relate.dropna()
                kin = int(rel.between(4, 10).any())
                steps = {1: 0, 2: 0, 7: 0, 8: 0, 3: -1, 4: -1, 9: -2, 5: 1, 6: 1}
                gens = {steps[r] for r in rel if r in steps} | ({2} if g.related.between(1011, 1013).any() else set())
                multigen = int(len(gens) >= 3)
                if year == 1940:
                    w = g.incwage[g.incwage < 999998]
                    if len(w):
                        wage = 0 if w.sum() == 0 else 1 + band(w.sum(), [500, 1000, 2000])
        # Everyone in the household by community, as flat [code, people, code, people, ...].
        if year < 1930:
            codes = [{'1': 0, '2': 1, '3': 2}.get(x) for x in g.B_race]
        else:
            codes = [community(p) if pd.notna(p.hispan) else None for p in g.itertuples()]
        residents = [v for code, k in sorted(collections.Counter(c for c in codes if c is not None).items()) for v in (code, k)]
        rows.append((addr, [n, size, race, bpl, ten, rent, value, wage, lodger, occ, residents, domestic, multigen, kin, building]))
    return rows


def main(repo, f1900, f1910, f1920, f1930, f1940, ipums):
    hand_features = json.load(open(repo + '/data/addresses.geojson'))['features']
    hand, hand_points, hand_sides = {}, [], {}
    for f in hand_features:
        a, (lon, lat) = f['properties']['address'], f['geometry']['coordinates']
        k = key(a)
        if k:
            hand.setdefault(k[:2], {})[k[2]] = (a, lat, lon)
            hand_sides.setdefault(k[:2], set()).add(k[2])
            hand_points.append((a, lat, lon))

    people = read_ipums(ipums)
    brown = {1900: read_brown(f1900), 1910: read_brown(f1910), 1920: read_brown(f1920), 1930: read_brown(f1930), 1940: read_brown(f1940)}

    # 1930 coordinates, by address.
    d = brown[1930].dropna(subset=['lat', 'long']).drop_duplicates('B_hh')
    spots = {}
    for r in d.itertuples():
        a = census_address(r)
        if a:
            spots.setdefault(a[1], []).append((float(r.lat), float(r.long)))
    geo, geo_sides, geo_points = {}, {}, []
    for k, v in spots.items():
        lat, lon = np.median(v, axis=0)
        geo.setdefault(k[:2], {})[k[2]] = (float(lat), float(lon))
        geo_sides.setdefault(k[:2], set()).add(k[2])
        geo_points.append((k[0].rstrip('h') + (' 1/2 ' if k[0].endswith('h') else ' ') + k[2] + ' ' + k[1], lat, lon))
    between_hand, between_1930 = interpolator(hand_points), interpolator(geo_points)

    sheets = []
    for s in json.load(open(repo + '/data/manifest.json')):
        alpha = np.array(Image.open(repo + '/' + s['file']).convert('RGBA'))[..., 3] > 0
        o, b, c = (merc(*s[k]) for k in ('topleft', 'topright', 'bottomleft'))
        sheets.append((alpha, o, np.linalg.inv(np.array([b - o, c - o]).T)))

    def on_sheet(lat, lon):
        p = merc(lat, lon)
        for alpha, o, inv in sheets:
            u, v = inv @ (p - o)
            if 0 <= u < 1 and 0 <= v < 1 and alpha[int(v * alpha.shape[0]), int(u * alpha.shape[1])]:
                return True
        return False

    # Addresses deleted in the anchor tool; one without N/S/E/W matches the same number and street with one.
    removed = [k for k in map(key, json.load(open(repo + '/data/addresses.geojson')).get('removed', [])) if k]
    cut = {k[:2] for k in removed}
    cut_bare = {k[:2] for k in removed if not k[2]}
    cut_full = set(removed)

    # N/S/E/W seen for each number and street in any year, so "214 Franklin" and "214 W Franklin" share a dot.
    seen = {}
    for d in brown.values():
        for r in d.drop_duplicates(['B_hn', 'B_stfull']).itertuples():
            a = census_address(r)
            if a and a[1][2]:
                seen.setdefault(a[1][:2], set()).add(a[1][2])

    def locate(label, k):
        if k in cut_full or (k[:2] in cut_bare if k[2] else k[:2] in cut):
            found = pick(hand, k, hand_sides)
            return (found[0], found[1], found[2], 0) if found else None
        found = pick(hand, k, hand_sides)
        if found:
            return found[0], found[1], found[2], 0
        k_text = k[0].rstrip('h') + (' 1/2 ' if k[0].endswith('h') else ' ') + k[2] + ' ' + k[1]
        spot = between_hand(k_text)
        if spot:
            return label, spot[0], spot[1], 1
        for place, find in ((2, lambda: pick(geo, k, geo_sides)), (3, lambda: between_1930(k_text))):
            spot = find()
            if spot and on_sheet(*spot):
                return label, spot[0], spot[1], place
        return None

    for year, d in brown.items():
        if year >= 1930:
            d = d.join(people, on='histid')
        rows = households(d, year)
        index, addresses, out, cache = {}, [], [], {}
        for addr, row in rows:
            if not addr:
                continue
            label, k = addr
            if not k[2] and len(seen.get(k[:2], ())) == 1:
                d0 = next(iter(seen[k[:2]]))
                number, _, street = label.partition(' 1/2 ' if k[0].endswith('h') else ' ')
                addr = (number + (' 1/2 ' if k[0].endswith('h') else ' ') + d0.upper() + ' ' + street, (k[0], k[1], d0))
            if addr[1] not in cache:
                cache[addr[1]] = locate(*addr)
            spot = cache[addr[1]]
            if not spot:
                continue
            label, lat, lon, place = spot
            if label not in index:
                index[label] = len(addresses)
                addresses.append([label, round(float(lat), 6), round(float(lon), 6), place])
            out.append([index[label]] + row)
        total = {'households': len(rows), 'people': int(len(d))}
        used = {r[4] for r in out}
        json.dump({'total': total, 'places': {k: v for k, v in PLACES.items() if k in used} if year >= 1930 else {}, 'addresses': addresses, 'households': out},
                  open(repo + '/data/census_%d.json' % year, 'w'), separators=(',', ':'))
        by_place = np.bincount([addresses[r[0]][3] for r in out], minlength=4)
        print(year, 'mapped', len(out), 'of', len(rows), 'households;', sum(r[1] for r in out), 'of', len(d),
              'people;', len(addresses), 'addresses; by placement', by_place.tolist())


if __name__ == '__main__':
    main(*sys.argv[1:8])
