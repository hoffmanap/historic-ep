# El Paso Sanborn Atlas

- **[Open the atlas](https://hoffmanap.github.io/historic-ep/)**: sheets, 1900–1940 census households with color-by and filters, building uses, search
- **[Georeferencer](https://hoffmanap.github.io/historic-ep/tools.html#georeference)**: place a new sheet with control points
- **[Anchor tool](https://hoffmanap.github.io/historic-ep/tools.html#anchor)**: add address points. Click the two end houses on a block side and the ones between are spaced by house number, or add them one at a time

Georeferenced Sanborn fire-insurance sheets of El Paso (1948 set, plus sheets from the 1927–1950 volume) with address points and building uses.

| Page | What it does |
|---|---|
| `index.html` | The atlas: sheets, 557 census households by year with filters and summary figures, building uses, address search |
| `tools.html` | Georeference a new sheet with control points, and add address points. Click the two end houses on a block side and the ones between are spaced by house number, or add them one at a time |

## Publish (GitHub Pages)
Settings, Pages, Deploy from a branch, `main`, `/ (root)`.

## Preview on your computer
In this folder run `python -m http.server`, then open http://localhost:8000.
Opening `index.html` by double-clicking will not load the data.

## Data
- `sheets/`, `thumbs/`: web copies of the sheets. Originals are not in this repo.
- `data/manifest.json`: three map corners (lat, lon) per sheet.
- `data/addresses.geojson`: address points (`address`, `use`), exported from the ArcGIS shapefile.
- `data/census_1900.json` to `census_1940.json`, one file per census: one row per located household in grouped
  categories (no names, record IDs or ages), built by `scripts/build_census.py`.
  Sources: Urban Transition Historical GIS Project (John Logan, Brown University) and IPUMS USA full count
  (1930 and 1940). Locations are approximate. Do not commit the person-level files.
- `data/pending.json`, `pending/`: sheets still waiting to be georeferenced.

Dot colors group the `use` text; the original wording is kept in each popup.
Mixed uses are grouped by the ground-floor use.

## Adding a sheet
1. Open `tools.html`, pick or open the image, and set control points.
2. Save **Web image** into `sheets/` and replace `data/manifest.json` with the downloaded one.
   A sheet added this way has no thumbnail, so the full image is used at every zoom.
3. The **World file** download loads the same placement into ArcGIS (Web Mercator, EPSG:3857).
   It applies to the image you loaded, at its pixel size.

## Rebuilding from ArcGIS
From the `Sanborn` folder: `python <this repo>/scripts/build_web.py <this repo>` (needs Pillow).
This rewrites `data/addresses.geojson`, so first copy any points added in `tools.html` back into the shapefile.
