/**
 * "Where to watch {film} in the UAE": the film page's crawlable summary.
 *
 * The showtime board above it answers the visitor, but it is a grid of chips:
 * a crawler sees time strings and venue names with nothing tying them to the
 * query people actually type ("mayan showtimes sharjah", "where is jailer 2
 * playing in abu dhabi"). This section says it in sentences, links every
 * screen to its own venue page and every emirate to its city page, and points
 * at the film's other language versions. That is the content cinemauae ranks
 * on and our film pages lacked.
 *
 * Server-rendered from the loader's rows and identical for every visitor (no
 * location, no filters), so it is safe under the 5-minute CDN cache. Counts are
 * for the whole film across every chain, never the filtered view.
 */
import { Link } from "@tanstack/react-router";

import { CINEMA_LABELS, type CinemaFilm, type FilmVariant } from "@/lib/cinemas";
import { DAY_COUNT, dayKeys, isScreeningOver, parseDayKey, timeToMinutes } from "@/lib/days";
import { languageSlug } from "@/lib/languages";
import { matchVenue } from "@/lib/showtimes";
import { citySlug, CITY_BY_SLUG, venueSlug } from "@/lib/venues";

type Showing = {
  cinema: string;
  venue: string;
  /** Directory name when the screen is in lib/venues, for a tidy label. */
  venueName: string;
  venueLink: { chain: string; venue: string } | null;
  city: string | null;
  date: string | null;
  time: string;
  minutes: number;
  format: string | null;
};

function collect(films: CinemaFilm[]): Showing[] {
  const out: Showing[] = [];
  for (const film of films) {
    const entries = Array.isArray(film.showtimes) ? film.showtimes : [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as Record<string, unknown>;
      const time = typeof row["time"] === "string" ? row["time"].trim() : "";
      if (!time) continue;
      const venue =
        typeof row["venue"] === "string" && row["venue"].trim()
          ? row["venue"].trim()
          : (film.venues[0] ?? "");
      if (!venue) continue;
      const known = matchVenue(film.cinema, venue);
      out.push({
        cinema: film.cinema,
        venue,
        venueName: known?.name ?? venue,
        venueLink: known ? { chain: known.cinema, venue: venueSlug(known.name) } : null,
        city: known?.city ?? film.city,
        date: parseDayKey(row["date"]),
        time,
        minutes: timeToMinutes(time),
        format:
          typeof row["format"] === "string" && row["format"].trim() ? row["format"].trim() : null,
      });
    }
  }
  return out;
}

const FORMAT_RANK = ["IMAX", "4DX", "ScreenX", "Dolby Cinema", "MAX", "3D"];

function screenFormat(raw: string | null): string | null {
  if (!raw) return null;
  if (/imax/i.test(raw)) return "IMAX";
  if (/4dx/i.test(raw)) return "4DX";
  if (/screen\s*x/i.test(raw)) return "ScreenX";
  if (/dolby/i.test(raw)) return "Dolby Cinema";
  if (/\bmax\b/i.test(raw)) return "MAX";
  if (/\b3d\b/i.test(raw)) return "3D";
  return null;
}

function list(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function dayLabel(key: string): string {
  return new Intl.DateTimeFormat("en-AE", {
    timeZone: "Asia/Dubai",
    weekday: "long",
    day: "numeric",
    month: "long",
  }).format(new Date(`${key}T12:00:00`));
}

export function WhereToWatch({
  title,
  films,
  otherLanguages,
  language,
}: {
  title: string;
  /** The film's language, for the link to that language's listing page. */
  language: string | null;
  films: CinemaFilm[];
  /** The same film in other languages, excluding this page's own. */
  otherLanguages: FilmVariant[];
}) {
  const days = dayKeys(DAY_COUNT);
  const langSlug = languageSlug(language);
  const showings = collect(films).filter(
    (s) => (!s.date || days.includes(s.date)) && !isScreeningOver(s.time, s.date, days[0]),
  );
  if (showings.length === 0) return null;

  // One entry per physical screen, grouped by emirate, busiest emirate first.
  const screens = new Map<string, Showing & { count: number }>();
  for (const s of showings) {
    const key = `${s.cinema}|${s.venueName.toLowerCase()}`;
    const seen = screens.get(key);
    if (seen) seen.count += 1;
    else screens.set(key, { ...s, count: 1 });
  }
  const byCity = new Map<string, Array<Showing & { count: number }>>();
  for (const screen of screens.values()) {
    const city = screen.city ?? "Other";
    byCity.set(city, [...(byCity.get(city) ?? []), screen]);
  }
  const cityGroups = [...byCity.entries()].sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
  );
  for (const [, group] of cityGroups) {
    group.sort(
      (a, b) =>
        (CINEMA_LABELS[a.cinema] ?? a.cinema).localeCompare(CINEMA_LABELS[b.cinema] ?? b.cinema) ||
        a.venueName.localeCompare(b.venueName),
    );
  }

  const chains = [...new Set(showings.map((s) => CINEMA_LABELS[s.cinema] ?? s.cinema))].sort();
  const cities = cityGroups.map(([city]) => city).filter((c) => c !== "Other");
  // Screen formats only. The source's format field mixes in seat classes and
  // hall names ("Standard", "Bronze", "Suites 2D", "Premier"), which mean
  // nothing to someone deciding where to watch and read as noise.
  const formats = [
    ...new Set(showings.map((s) => screenFormat(s.format)).filter((f): f is string => Boolean(f))),
  ].sort((a, b) => FORMAT_RANK.indexOf(a) - FORMAT_RANK.indexOf(b));

  // The first day with anything left to book, and its first and last show.
  const nextDay = days.find((d) => showings.some((s) => s.date === d)) ?? null;
  const thatDay = nextDay
    ? showings.filter((s) => s.date === nextDay).sort((a, b) => a.minutes - b.minutes)
    : [];
  const first = thatDay[0];
  const last = thatDay[thatDay.length - 1];
  const dayWord = nextDay === days[0] ? "Today" : nextDay ? `On ${dayLabel(nextDay)}` : null;
  const at = (s: Showing) =>
    `${s.time} at ${CINEMA_LABELS[s.cinema] ?? s.cinema} ${s.venueName.replace(/\s+Cinema$/i, "")}`;

  return (
    <section
      aria-labelledby="where-to-watch"
      className="mt-10 rounded-xl border border-border/60 bg-card/30 p-5 sm:p-6"
    >
      <h2 id="where-to-watch" className="font-display text-lg font-bold sm:text-xl">
        Where to watch {title} in the UAE
      </h2>

      <p className="mt-3 text-sm leading-relaxed text-muted-foreground sm:text-[0.9375rem]">
        {title} is showing at {screens.size} {screens.size === 1 ? "cinema" : "cinemas"}
        {cities.length > 0 ? ` in ${list(cities)}` : ""}, at {list(chains)}.{" "}
        {formats.length > 0 ? `Premium formats include ${list(formats)}. ` : ""}
        {dayWord && first && last
          ? thatDay.length === 1
            ? `${dayWord} there is one screening, at ${at(first)}.`
            : `${dayWord} there are ${thatDay.length} screenings: the first at ${at(first)} and the last at ${at(last)}.`
          : ""}{" "}
        Pick a time above to book directly with the cinema.
      </p>

      <div className="mt-5 grid gap-5 sm:grid-cols-2">
        {cityGroups.map(([city, group]) => {
          const slug = citySlug(city);
          const hasCityPage = CITY_BY_SLUG[slug] === city;
          return (
            <div key={city}>
              <h3 className="text-sm font-semibold text-foreground">
                {title} in {city}
              </h3>
              <ul className="mt-2 space-y-1 text-sm text-muted-foreground">
                {group.map((screen) => {
                  const label = `${CINEMA_LABELS[screen.cinema] ?? screen.cinema} ${screen.venueName.replace(/\s+Cinema$/i, "")}`;
                  const count = `${screen.count} ${screen.count === 1 ? "show" : "shows"}`;
                  return (
                    <li key={`${screen.cinema}|${screen.venueName}`}>
                      {screen.venueLink ? (
                        <Link
                          to="/cinemas/$chain/$venue"
                          params={screen.venueLink}
                          className="text-foreground underline-offset-4 hover:text-gold hover:underline"
                        >
                          {label}
                        </Link>
                      ) : (
                        <span className="text-foreground">{label}</span>
                      )}{" "}
                      · {count}
                    </li>
                  );
                })}
              </ul>
              {hasCityPage ? (
                <Link
                  to="/movies-in/$city"
                  params={{ city: slug }}
                  className="mt-2 inline-block text-xs text-muted-foreground underline-offset-4 hover:text-gold hover:underline"
                >
                  All movies in {city} →
                </Link>
              ) : null}
            </div>
          );
        })}
      </div>

      {langSlug ? (
        <p className="mt-5 text-sm">
          <Link
            to="/movies/$language"
            params={{ language: langSlug }}
            className="text-muted-foreground underline-offset-4 hover:text-gold hover:underline"
          >
            All {language} movies in UAE cinemas →
          </Link>
        </p>
      ) : null}

      {otherLanguages.length > 0 ? (
        <div className="mt-6 border-t border-border/60 pt-4">
          <h3 className="text-sm font-semibold text-foreground">Also showing in other languages</h3>
          <ul className="mt-2 flex flex-wrap gap-2">
            {otherLanguages.map((variant) => (
              <li key={variant.slug}>
                <Link
                  to="/movie/$slug"
                  params={{ slug: variant.slug }}
                  className="inline-block rounded-full border border-border/70 px-3 py-1 text-xs text-muted-foreground transition-colors hover:border-gold/60 hover:text-gold"
                >
                  {variant.title}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
