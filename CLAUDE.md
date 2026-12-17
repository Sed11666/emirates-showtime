# ShowSouk — Architecture Guide

ShowSouk is a BookMyShow-style entertainment discovery platform for the UAE.
It aggregates **real, scraped** cinema showtimes across six chains (VOX, Reel,
Roxy, Star, Cine Royal, Cinema City — Novo was removed 2026-11-21 after it shut
its UAE operation; CLAUDE-HANDOVER §0d) plus arena events, lets visitors find
the nearest cinema, and deep-links each showtime to that exact screening on the
chain's own booking page. There is no in-app checkout or cart.

Production: **https://www.showsouk.com**, hosted on **Vercel**, auto-deployed
from GitHub `main`.

See [CLAUDE-HANDOVER.md](./CLAUDE-HANDOVER.md) for onboarding context, hosting
history and the incident log behind several rules below.

---

## 1. Stack

| Concern       | Choice                                                              |
| ------------- | ------------------------------------------------------------------- |
| Framework     | TanStack Start v1 (React 19, SSR) on Vite 8                          |
| Routing       | TanStack Router, file-based under `src/routes/`                      |
| Data fetching | TanStack Query                                                       |
| Styling       | Tailwind CSS v4 via `src/styles.css` (`@theme` tokens), shadcn/ui    |
| Backend       | Supabase: Postgres + Auth + RLS + pg_cron + pg_net                   |
| Scraping      | Plain `fetch` + regex against server-rendered HTML. No API key.      |
| Hosting       | Vercel (site **and** the scraper route)                              |

Do not introduce react-router-dom, a `src/pages` directory or an `App.tsx` page
switcher; routing is TanStack file-based and `src/routeTree.gen.ts` is
generated (never edit it) — but it **is** committed, and a new route must be
committed with it. TypeScript is strict, though note `npm run build` is
`vite build` and does **not** typecheck; run `tsc --noEmit` yourself.

**Any page that lists films needs a route loader**, not a client-only query.
The whole site is server-rendered so crawlers can see the showtimes; a page
whose content arrives after hydration undoes that. See CLAUDE-HANDOVER §10b
before adding a route.

---

## 2. Data flow

```text
 cinemauae.com (server-rendered aggregator)        arena sites
          |  plain fetch + regex + schema.org JSON-LD      |
          v                                                v
 /api/public/hooks/scrape-aggregator      /api/public/hooks/scrape-events
          |  RPC ingest_cinema_films(token, rows)          |
          v                                                v
   cinema_films (Postgres)                          live_events (Postgres)
          |                                                |
          v  lib/cinemas.ts                                v  lib/live-events.ts
   merge by title, group by day/venue, drop started screenings
          |
          v
   Routes: / (home)  /cinemas  /movie/$slug  /search
          |
          v  time chip click
   the chain's own booking page (exact screening where available)
```

Scheduling: `pg_cron` posts to the public scrape routes. Cinemas every 30
minutes as a plain `http_post` with **no query string** (15 was tried on
2026-12-17 and reverted: Supabase free-tier egress, CLAUDE-HANDOVER §0f). Each run resumes from
the progress cursor (`scraper_cursor_get` / `scraper_cursor_advance`) and
advances by the pages it actually completed — never by a fixed step. The old
clock pacing (`PAGES_PER_RUN` per `PACE_WINDOW_MS`) is only a fallback: it
skipped the tail of every busy slice forever (CLAUDE-HANDOVER §0c). A manual
`?offset=` run neither reads nor moves the cursor. Pages that carried no
screenings are skipped for `COLD_RECHECK_MS` (12h) after their last read, so a
lap is mostly showing films. The window must stay longer than a lap or nothing
is ever skipped (at 3h, 2026-12-16, `skippedCold` stayed 0). Events are not
scheduled (see CLAUDE-HANDOVER §0).

Each film page is read for **three days** (`?d=0|1|2`, the source's ceiling).
Each day is stamped with the date on the source's own active tab
(`sourceDayKey`), never assumed: after midnight `?d=0` is still the previous
night. Pages are written all-or-nothing: `ingest_cinema_films` replaces a film's showtimes rather
than merging, so a write missing a day deletes that day. See
CLAUDE-HANDOVER.md §4 before touching that loop.

`scrape-cinemas.ts` still exists but is **disabled and unscheduled**. It used
Firecrawl's LLM extraction, which fabricated plausible-looking VOX session ids
so every booking link 404'd. Do not re-enable it without reading §6.

---

## 3. Directory map

```text
src/
  routes/
    __root.tsx                providers, global head, site chrome, <Outlet/>
    index.tsx                 "/"  home: hero slider + Now Showing grid only
    cinemas.tsx               "/cinemas" browse, Now Showing + Upcoming tabs
    cinemas_.$chain.tsx       "/cinemas/{chain}" chain landing page
    cinemas_.$chain_.$venue.tsx  "/cinemas/{chain}/{venue}" one screen
    movies-in.$city.tsx       "/movies-in/{city}" one emirate
    movie.$slug.tsx           "/movie/$slug" showtime picker, nearest-first
    sitemap[.]xml.ts          "/sitemap.xml" generated per request
    coming-soon.tsx           redirect -> /cinemas?view=upcoming
    events.tsx                "/events" Coming Soon placeholder
    search.tsx                "/search?q=" grouped results
    listing.$id.tsx           "/listing/$id" admin-authored entry detail
    admin.tsx                 "/admin" admin-only listing manager
    auth.tsx                  "/auth" customer sign in / sign up
    api/public/hooks/
      scrape-aggregator.ts    LIVE cinema scraper (cron target)
      scrape-events.ts        arena events scraper (cron target)
      scrape-cinemas.ts       legacy Firecrawl scraper, disabled
      resolve-posters.ts      swaps hotlinked artwork for TMDB (cron target)
    api/public/
      coming-soon.ts          upcoming releases, fetched + cached server-side
  lib/
    cinemas.ts                read layer + de-dup + showtime grouping
    showtimes.ts              venue blocks, distance sort, booking-URL fallback
    days.ts                   Dubai day keys, timeToMinutes, isScreeningOver
    venues.ts                 static UAE venue geo directory + Haversine
    search.ts                 internal-only search across our own tables
    listings.ts               curated `listings` CRUD helpers
    coming-soon.ts            parses cinemauae's coming-soon index
    structured-data.ts        schema.org JSON-LD builders
  hooks/                      useAuth, useIsAdmin, useUserLocation, useTheme,
                              useAuthProviders
  components/
    site-chrome.tsx           header + footer
    movie-poster-card.tsx     poster tile; routes to /cinemas, never to booking
    account-menu.tsx          signed-in menu: identity, appearance, sign out
    upcoming-releases.tsx     the Upcoming tab's grid
    auth-panel.tsx            sign-in form, shared by /auth and the prompt
    auth-prompt.tsx           AuthPromptProvider (was booking-gate)
    ui/                       shadcn primitives (do not restyle ad hoc)
  integrations/supabase/      GENERATED — never edit
supabase/migrations/          SQL history
```

---

## 4. Database

All tables in `public`, RLS enabled.

- **cinema_films** — one row per `(cinema, title_key, city)`, which is a UNIQUE
  constraint and the upsert conflict target. `showtimes` is JSONB
  `[{date, time, venue, format, booking_url}]`. `is_active` marks currently
  showing. Metadata: `poster_url`, `imdb_id`, `genre`, `language`, `rating`,
  `duration_mins`, `synopsis`.
- **live_events** — one row per (source, event) from the arena scrapers.
- **scraper_auth** — the ingest token. RLS on with **no policies**, so PostgREST
  can never read it; only SECURITY DEFINER functions can.
- **scraper_cursor** — the scraper's progress through the sitemap (row id 1).
- **scraper_page_cache** — per-URL `etag`, `last_modified`, `content_hash`,
  `film_keys[]`, `fetched_at`.
- **listings** — manually curated entries from `/admin`.
- **user_roles** — `(user_id, role)`. Roles live here, **never** on a profile row.
- **site_events** — anonymous marketing counts (`visit`, `booking_tap`) written by
  `lib/attribution.ts` through `log_site_event`; read only via the admin-only
  `marketing_report()` on `/admin/marketing`. Production host only, no IP/UA.

### Writing scraped data

The database is the owner's own Supabase project `kzquclpirneczwqskwmf` since
2026-11-18 (the Lovable Cloud one was paused). Every table and function is in
`supabase/setup/01-schema.sql`; cron jobs in `02-cron.sql` — edit those files
alongside any live change. Lovable Cloud never exposed the service-role key, so the scraper
authenticates with the public publishable key **plus an ingest token** and
writes through `SECURITY DEFINER` functions:

- `ingest_cinema_films(p_token, p_rows)` — the only write path for scraped films
- `page_cache_get(p_token, p_urls)` / `page_cache_put(p_token, p_rows)`
- `touch_films(p_token, p_keys)` — refresh `last_seen_at` on an unchanged page
- `retire_stale_films(p_chains)` — deactivate after 48h, **capped at 30% per chain**

Scraped content is read-only to the app; only `listings` is written from the
client, and only by admins.

---

## 5. Key domain rules (easy to get wrong)

1. **Everything is Asia/Dubai.** Day keys are `yyyy-mm-dd` from `toDayKey()`.
   Dubai is UTC+4 year-round; there is no DST to handle.
2. **One card per movie.** `mergeFilmsByTitle()`; a title must never appear once
   per chain. `titleKey()` normalises `&`→"and" and strips `[...]`/`(...)`
   language suffixes — it exists in three places that must stay in sync.
3. **Screenings vanish 30 minutes after they start** — `isScreeningOver()`.
4. **Formats are surfaced on the poster** (2D/3D/IMAX/4DX); the card is
   chain-agnostic.
5. **Nearest-first ordering** everywhere venues are listed.
6. **Booking links** resolve per-screening URL → film `booking_url` → chain home.
   Never construct a booking URL by hand, and never let one point at the
   aggregator we scraped from.
7. **The homepage is discovery only** — no showtimes, no booking. Every movie
   card routes to `/cinemas`.
8. **Search is internal only.** No external movie database, ever.
9. **Scrapers must be non-destructive**: a failed pass merges with the previous
   result rather than blanking rows.
10. **Admin gating is server-enforced.** `useIsAdmin` is cosmetic; RLS is the
    real boundary.

---

## 6. Scraper invariants — do not violate

Each of these cost a production incident.

- **Any rule that deactivates rows must be capped.** Retirement has nearly
  emptied the catalogue three times. `retire_stale_films` caps at 30% per chain.
- **Skipping a write must never skip `last_seen_at`.** If a cached page lets you
  skip the upsert, you must still `touch_films`, or retirement deletes healthy
  films 48 hours later. Cache entries without `film_keys` are therefore treated
  as a cache miss.
- **Cache entries must be from the current Dubai day.** Screenings are stamped
  with the day they were scraped; a stale entry answering `304` freezes those
  dates indefinitely.
- **Rolled minutes are for sorting, not elapsed time.** `timeToMinutes` pushes
  past-midnight shows past 1440. Comparing that against a rolled clock hides the
  entire coming day between midnight and 5am. Use real epoch instants.
- **Never use LLM extraction for values that must be exact.** It invents
  correctly-shaped URLs that do not resolve.
- **An empty batch is not a failure.** Only a minority of sitemap pages are
  currently-showing films.
- **`pg_cron` reports dispatch, not outcome.** Query `net._http_response` for
  real HTTP results.

---

## 7. Conventions

- Colours, gradients and shadows come from semantic tokens in `src/styles.css`
  (theatre purple-black base, marquee gold accent). Never hardcode
  `text-white`, `bg-black` or hex utilities in components.
- Every content route defines its own `head()` with a unique title/description
  and og tags; `__root.tsx` holds defaults only. Do not set a site-wide
  canonical or `og:url` there — it would claim every page is the homepage.
- **Browse pages are CDN-cached for 5 minutes** via `browsePageHeaders()` in
  `lib/cache-headers.ts` (empty pages and errors are never cached). This is
  safe only because the server render is identical for every visitor — sign-in
  and the chosen city live in the browser. A route that renders anything
  visitor-specific on the server (cookies, auth, request headers) must NOT use
  it. Server functions run in `bom1` (Mumbai, next to the database; `vercel.json`).
- Server-only logic uses server routes; anything under `/api/public/*` bypasses
  site auth, so validate input inside the handler.
- Generated files that must not be edited: `src/routeTree.gen.ts`, `.env`.
  `src/integrations/supabase/types.ts` was generated by Lovable; with Lovable
  gone (2026-11-18) nothing regenerates it, so a schema change must add the
  column there by hand in the generator's exact shape (Row / Insert / Update),
  alongside `supabase/setup/01-schema.sql`. Never change anything else in it.
- **"New" pill** (`NewPill`, `isNewRelease` in `lib/cinemas.ts`): from the day
  before a film's `release_date` through day 3, then it retires itself. Without
  a release date it shows only the evening before opening (`opensTomorrow`).

---

## 8. Running locally

```sh
npm i
npm run dev        # http://localhost:8080
npm run build      # production build
```

Supabase URL and publishable key come from the committed `.env`, so the app runs
against live data with no extra setup. `SCRAPER_INGEST_TOKEN` is only needed to
run the scraper route locally; it lives in the Vercel environment.

---

## 9. Where to start for common tasks

| Task                              | Start here                                        |
| --------------------------------- | ------------------------------------------------- |
| Add a cinema chain                | `scrape-aggregator.ts` CHAIN_KEYS + `lib/venues.ts`|
| Change the home grid              | `routes/index.tsx`                                 |
| Change the movie detail page      | `routes/movie.$slug.tsx` + `lib/showtimes.ts`      |
| Fix a wrong/missing time          | `lib/cinemas.ts` then the scraper                  |
| Change how long a show stays up   | `SHOWTIME_GRACE_MINUTES` in `lib/days.ts`          |
| Re-enable the Events page         | `routes/events.tsx` (data layer already live)      |
| Theme / colours                   | `src/styles.css`                                   |
| Permissions                       | `supabase/migrations/*` RLS + `hooks/useIsAdmin`   |
| Diagnose the pipeline             | `net._http_response`, then `scraper_page_cache`    |
| Add a landing page                | CLAUDE-HANDOVER §10b, then `cinemas_.$chain.tsx`   |
| Change what search engines see    | that route's `loader`, then `lib/structured-data`  |
| Add or remove a sitemap URL       | `routes/sitemap[.]xml.ts`                          |
