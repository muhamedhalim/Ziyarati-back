# Branch map location picker

Owners pick a branch on a map (click, drag, or search) at `/app/branches`.
City, district, street, postal code, country and coordinates fill in
automatically and stay editable. Typing in a text field never moves the pin.

## Architecture

- **Browser:** Leaflet 1.9.4 (lazy-loaded, `ssr:false`) + Geoapify raster tiles.
- **Backend proxy:** `GET /geocode/search` and `GET /geocode/reverse`
  (`src/modules/location`). Holds the private Geoapify key, validates input,
  rate-limits per tenant (`GEOCODER_RATE_LIMIT_PER_MIN`, default 60, fails
  closed), and normalises the provider payload (`GeocoderPort`, every field
  nullable). Provider swap = replace `GeoapifyGeocoder` only.
- **Storage:** five nullable `branches` columns (`latitude`, `longitude`
  `numeric(10,7)`, `district`, `postal_code`, `country_code`) + CHECK
  constraints (ranges, lat/lng both-or-neither). Migration
  `1730148000000-BranchMapLocation`. Existing rows stay NULL.
- No server-side geocode cache (deliberate). The client dedupes identical
  coordinates within a dialog.

## Keys (two different keys)

| Key | Where | Secret? |
|---|---|---|
| `GEOAPIFY_API_KEY` | backend env / secret store | **Yes** - geocoding, never sent to the browser |
| `NEXT_PUBLIC_MAP_TILES_KEY` | frontend build env | No - appears in tile URLs; **restrict by HTTP referrer** in the Geoapify dashboard so it can only serve tiles to our origins |

**The tile key is the only frontend variable you must set.** `NEXT_PUBLIC_MAP_TILES_ORIGIN`
is optional and defaults to `https://maps.geoapify.com` (CSP `img-src` follows the
same default). Both are inlined at **build** time: set them in the host's build env
(e.g. Vercel project env) and redeploy; a restart is not enough.

Other env: `GEOCODER_PROVIDER=geoapify`, `GEOAPIFY_API_BASE` (prod must be
unset or `https://api.geoapify.com`), `GEOCODER_TIMEOUT_MS`,
`GEOCODER_RATE_LIMIT_PER_MIN`, frontend `NEXT_PUBLIC_MAP_TILES_ORIGIN`
(`https://maps.geoapify.com`; added to CSP `img-src` only).

Without the tile key/origin the map section shows a notice and the form works
manually. Without `GEOAPIFY_API_KEY` lookups return a 503 and the form stays
usable by hand.

## What the owner sees when something is missing

| Situation | Where it is detected | Message |
|---|---|---|
| `NEXT_PUBLIC_MAP_TILES_KEY` unset in the build | frontend (`resolveMapTiles`) | "map is not set up (tile key missing)"; console warns with the variable name |
| `NEXT_PUBLIC_MAP_TILES_ORIGIN` set but not an exact https origin | frontend | "map is misconfigured (tile address invalid)" |
| Leaflet/chunk failed to start | map try/catch + error boundary | "map could not start", with a retry button |
| Browser offline | tile errors + `navigator.onLine` | "you appear to be offline" |
| CSP blocked the tile host | `securitypolicyviolation` event | "security policy blocked the map tiles" |
| Tiles fail for another reason (key rejected/restricted, quota, outage) | tile errors | "tiles are not loading..." (the browser cannot read the HTTP status of an image, so these cannot be told apart client-side) |
| `GEOAPIFY_API_KEY` unset on the API | backend `not_configured` | "address lookup is not set up" |
| Geoapify answers 401/403 to the API key | backend `invalid_credentials` | "lookup service rejected the platform's credentials" |
| Geoapify 429 / 5xx / timeout / network | backend + client | rate-limited / unavailable / timed out / cannot reach server |

Tile and lookup problems never block the form: the pin and manual entry keep working.
No message contains a key, a stack trace or an env var name (those go to the console / logs only).

## Geoapify dashboard state (configured 2026-11-05)

Project `ZiyaraTech` (Free plan: 3,000 credits/day shared by tiles and geocoding,
up to 5 requests/second; paid tiers start at API 10 = $59/month, none selected).
Geoapify keys are not scoped per service; the only restrictions available are IP,
HTTP Referer and HTTP Origin filters.

| Key (last 4) | Purpose | Restriction | Goes to |
|---|---|---|---|
| `...8c29` | map tiles, public | Referer `^https://(www\.)?ziyaratech\.com/.*$` | frontend **build** env `NEXT_PUBLIC_MAP_TILES_KEY` |
| `...9b59` | geocoding, private | IP filter `35.156.114.28` (the production NAT gateway Elastic IP `zt-production-nat-0`, the only egress path of the API/worker tasks) | AWS Secrets Manager `zt/production/app` (eu-central-1), JSON key `GEOAPIFY_API_KEY`, injected by ECS as `<arn>:GEOAPIFY_API_KEY::` |
| `...efcd` | default key created with the project | none; left untouched | remove once both keys above are in use |

Tiles are plain `<img>` loads, so a Referer filter is used (an Origin filter would
block them: no Origin header is sent). Add a pattern for any other host that serves
the dashboard (staging, `localhost` for dev); `book.ziyaratech.com` does not use the picker.
Key values are never stored in the repo.

## Billing / terms (verify before go-live)

- Confirm Geoapify's plan permits commercial use and storing results, and its
  request limits/attribution rules. Attribution is rendered by the map.
- Spot-check Arabic/Saudi address quality (street, district, building number)
  on ~20 real addresses. If poor, replace only `GeoapifyGeocoder`.

## Deploy order

1. Store `GEOAPIFY_API_KEY` in the secret store, **then** add it to the
   Terraform secret key list (a listed-but-missing key stops all ECS tasks).
   *Status 2026-12-19:* done for production. The key is listed in
   `app_secret_keys` in the production tfvars, which records that the value
   was stored in `zt/production/app` on 2026-11-05. [VERIFIED in tfvars; the
   live task was not re-read]
2. Run the migration and deploy the backend (the old backend rejects the new
   fields via `forbidNonWhitelisted`).
3. Deploy the frontend with the two `NEXT_PUBLIC_MAP_TILES_*` values set.

## CSP note

Leaflet re-points removed tiles at an inline `data:` GIF, which our CSP
forbids. `CspSafeTileLayer` (`app/components/map/LocationPickerMap.tsx`) skips
that, so no CSP change beyond the tile origin is needed.

## Egress IP caveat

The IP filter on the backend key must match the NAT gateway Elastic IP. Production runs
`nat_gateway_count = 1`; raising it to 2 (or replacing the NAT gateway) changes the egress
IPs and address lookups will return `invalid_credentials` until the new IP(s) are added in the
Geoapify dashboard (add first, then change the network).
