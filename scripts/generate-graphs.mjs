import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const PUBLIC_API = "https://github-contributions-api.jogruber.de/v4";
const GRAPHQL_API = "https://api.github.com/graphql";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_MS = 86_400_000;
const NOW = new Date();
const CURRENT_YEAR = NOW.getUTCFullYear();
const TODAY = NOW.toISOString().slice(0, 10);
const USERS = (process.env.COMBINED_USERS ?? process.env.USERS ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const TOKEN = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "";
const START_YEAR = Number(process.env.START_YEAR ?? 2021);
const OUT_DIR = process.env.OUT_DIR ?? "assets";
const MOCK_FILE = process.env.MOCK_DATA_FILE ?? "";
const EXTRA_ACTIVITY_FILE = process.env.EXTRA_ACTIVITY_FILE ?? "data/extra-activity.json";
const WRITE_PROFILE_STATS = (process.env.WRITE_PROFILE_STATS ?? "false").toLowerCase() === "true";
const PROFILE_STATS_ONLY = (process.env.PROFILE_STATS_ONLY ?? "false").toLowerCase() === "true";

const STYLE = `
.bg{fill:#ffffff}
.text{fill:#1f2328}
.muted{fill:#59636e}
.gridline{stroke:#d8dee4;stroke-width:1}
.card{fill:#f6f8fa;stroke:#d0d7de}
.l0{fill:#ebedf0}
.l1{fill:#9be9a8}
.l2{fill:#40c463}
.l3{fill:#30a14e}
.l4{fill:#216e39}
.bar{fill:#40c463}
.barHot{fill:#216e39}
.line{fill:none;stroke:#0969da;stroke-width:2;stroke-linejoin:round;stroke-linecap:round}
.avg{fill:none;stroke:#bf3989;stroke-width:1.5;stroke-dasharray:4 3;stroke-linejoin:round}
.area{fill:#0969da;fill-opacity:.12}
@media (prefers-color-scheme:dark){
.bg{fill:#0d1117}
.text{fill:#e6edf3}
.muted{fill:#8b949e}
.gridline{stroke:#21262d}
.card{fill:#161b22;stroke:#30363d}
.l0{fill:#161b22}
.l1{fill:#033a16}
.l2{fill:#196c2e}
.l3{fill:#2ea043}
.l4{fill:#56d364}
.bar{fill:#2ea043}
.barHot{fill:#56d364}
.line{stroke:#58a6ff}
.avg{stroke:#db61a2}
.area{fill:#58a6ff;fill-opacity:.16}
}
`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function formatNumber(value) {
  return Number(value).toLocaleString("en-US");
}

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

function startOfYear(year) {
  return new Date(Date.UTC(year, 0, 1));
}

function endOfYear(year) {
  return new Date(Date.UTC(year, 11, 31));
}

function addDays(date, count) {
  return new Date(date.getTime() + count * DAY_MS);
}

function dateSeries(year) {
  const dates = [];
  const end = endOfYear(year);
  for (let cursor = startOfYear(year); cursor <= end; cursor = addDays(cursor, 1)) {
    dates.push(isoDate(cursor));
  }
  return dates;
}

async function fetchJson(url, options = {}, attempt = 0) {
  let response;
  try {
    response = await fetch(url, options);
  } catch {
    if (attempt < 5) {
      await sleep(1000 * (attempt + 1));
      return fetchJson(url, options, attempt + 1);
    }
    throw new Error("Network request failed");
  }
  if (!response.ok) {
    if (attempt < 5 && (response.status === 429 || response.status >= 500)) {
      await sleep(1000 * (attempt + 1));
      return fetchJson(url, options, attempt + 1);
    }
    const error = new Error(`Request failed with status ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

async function fetchPublicYear(user, year) {
  try {
    const data = await fetchJson(`${PUBLIC_API}/${encodeURIComponent(user)}?y=${year}`);
    const days = Array.isArray(data.contributions)
      ? data.contributions.map((day) => ({ date: day.date, count: Number(day.count) || 0 }))
      : [];
    return { days, totals: null, restricted: 0 };
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function fetchGraphQLYear(user, year) {
  const from = `${year}-01-01T00:00:00Z`;
  const to = year === CURRENT_YEAR ? NOW.toISOString() : `${year}-12-31T23:59:59Z`;
  const query = `query($login:String!,$from:DateTime!,$to:DateTime!){user(login:$login){contributionsCollection(from:$from,to:$to){contributionCalendar{weeks{contributionDays{date contributionCount}}} totalCommitContributions totalIssueContributions totalPullRequestContributions totalPullRequestReviewContributions restrictedContributionsCount}}}`;
  const data = await fetchJson(GRAPHQL_API, {
    method: "POST",
    headers: {
      Authorization: `bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "ghpf-graphs"
    },
    body: JSON.stringify({ query, variables: { login: user, from, to } })
  });
  if (Array.isArray(data.errors) && data.errors.length) {
    const message = data.errors.map((error) => error.message).join("; ");
    if (/could not resolve to a user/i.test(message)) return null;
    throw new Error("GraphQL request rejected");
  }
  const userData = data.data?.user;
  if (!userData) return null;
  const collection = userData.contributionsCollection;
  const days = [];
  for (const week of collection.contributionCalendar.weeks) {
    for (const day of week.contributionDays) {
      days.push({ date: day.date, count: Number(day.contributionCount) || 0 });
    }
  }
  return {
    days,
    totals: {
      commits: Number(collection.totalCommitContributions) || 0,
      pullRequests: Number(collection.totalPullRequestContributions) || 0,
      issues: Number(collection.totalIssueContributions) || 0,
      reviews: Number(collection.totalPullRequestReviewContributions) || 0
    },
    restricted: Number(collection.restrictedContributionsCount) || 0
  };
}

async function loadMock() {
  if (!MOCK_FILE) return null;
  const raw = await readFile(MOCK_FILE, "utf8");
  return JSON.parse(raw);
}

function mergeDays(days, entries) {
  for (const entry of entries) {
    days.set(entry.date, (days.get(entry.date) ?? 0) + entry.count);
  }
}

async function collect() {
  const years = [];
  for (let year = START_YEAR; year <= CURRENT_YEAR; year += 1) years.push(year);
  const mock = await loadMock();
  const result = new Map();
  let failures = 0;
  for (const year of years) {
    const days = new Map();
    const totals = { commits: 0, pullRequests: 0, issues: 0, reviews: 0 };
    let hasTotals = false;
    let restricted = 0;
    if (mock) {
      const entry = mock[String(year)] ?? mock[year];
      if (entry) {
        mergeDays(days, entry.days ?? []);
        if (entry.totals) {
          hasTotals = true;
          totals.commits += Number(entry.totals.commits) || 0;
          totals.pullRequests += Number(entry.totals.pullRequests) || 0;
          totals.issues += Number(entry.totals.issues) || 0;
          totals.reviews += Number(entry.totals.reviews) || 0;
        }
        restricted = Number(entry.restricted) || 0;
      }
      result.set(year, { days, totals: hasTotals ? totals : null, restricted });
      continue;
    }
    for (const user of USERS) {
      let entry = null;
      try {
        if (TOKEN) {
          entry = await fetchGraphQLYear(user, year);
        } else {
          entry = await fetchPublicYear(user, year);
          await sleep(250);
        }
      } catch {
        failures += 1;
        continue;
      }
      if (!entry) continue;
      mergeDays(days, entry.days);
      restricted += entry.restricted ?? 0;
      if (entry.totals) {
        hasTotals = true;
        totals.commits += entry.totals.commits;
        totals.pullRequests += entry.totals.pullRequests;
        totals.issues += entry.totals.issues;
        totals.reviews += entry.totals.reviews;
      }
    }
    result.set(year, { days, totals: hasTotals ? totals : null, restricted });
  }
  if (failures > 0) {
    throw new Error(`${failures} calendar request(s) failed; aborting so graphs are not committed with missing data`);
  }
  return result;
}

function aggregateExtraYears(sources) {
  const years = {};
  for (const source of Object.values(sources)) {
    if (!source || typeof source.years !== "object" || source.years === null) continue;
    for (const [yearKey, entry] of Object.entries(source.years)) {
      if (!entry || typeof entry !== "object") continue;
      const year = (years[yearKey] ??= {
        days: {},
        totals: { commits: 0, pullRequests: 0, issues: 0, reviews: 0 }
      });
      for (const [date, count] of Object.entries(entry.days ?? {})) {
        const value = Number(count);
        if (!Number.isFinite(value) || value <= 0) continue;
        year.days[date] = (year.days[date] ?? 0) + value;
      }
      year.totals.commits += Number(entry.totals?.commits) || 0;
      year.totals.pullRequests += Number(entry.totals?.pullRequests) || 0;
      year.totals.issues += Number(entry.totals?.issues) || 0;
      year.totals.reviews += Number(entry.totals?.reviews) || 0;
    }
  }
  return years;
}

async function loadExtraActivity() {
  let raw;
  try {
    raw = await readFile(EXTRA_ACTIVITY_FILE, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error("Could not read the extra activity snapshot");
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("The extra activity snapshot is not valid JSON");
  }
  if (data?.version === 1 && typeof data.years === "object" && data.years !== null && !Array.isArray(data.years)) {
    return { ...data, sourceCount: 1 };
  }
  if (data?.version === 2 && typeof data.sources === "object" && data.sources !== null && !Array.isArray(data.sources)) {
    return {
      version: 2,
      years: aggregateExtraYears(data.sources),
      sourceCount: Object.keys(data.sources).length
    };
  }
  throw new Error("The extra activity snapshot has an unsupported format");
}

function mergeExtraActivity(result, extra) {
  if (!extra) return;
  for (const [yearKey, entry] of Object.entries(extra.years)) {
    const year = Number(yearKey);
    if (!Number.isInteger(year) || year < START_YEAR || year > CURRENT_YEAR) continue;
    const target = result.get(year);
    if (!target) continue;
    for (const [date, count] of Object.entries(entry.days ?? {})) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !date.startsWith(`${year}-`)) continue;
      const value = Number(count);
      if (!Number.isFinite(value) || value <= 0) continue;
      target.days.set(date, (target.days.get(date) ?? 0) + value);
    }
    if (target.totals) {
      target.totals.commits += Number(entry.totals?.commits) || 0;
      target.totals.pullRequests += Number(entry.totals?.pullRequests) || 0;
      target.totals.issues += Number(entry.totals?.issues) || 0;
      target.totals.reviews += Number(entry.totals?.reviews) || 0;
    }
  }
}

function summarizeAllTime(dataByYear) {
  let contributions = 0;
  const totals = { commits: 0, pullRequests: 0, issues: 0, reviews: 0 };
  let typeYears = 0;
  for (const data of dataByYear.values()) {
    for (const count of data.days.values()) contributions += count;
    if (data.totals) {
      typeYears += 1;
      totals.commits += data.totals.commits;
      totals.pullRequests += data.totals.pullRequests;
      totals.issues += data.totals.issues;
      totals.reviews += data.totals.reviews;
    }
  }
  return {
    contributions,
    totals: typeYears === dataByYear.size ? totals : null
  };
}

function buildThresholds(counts) {
  const nonZero = counts.filter((count) => count > 0).sort((left, right) => left - right);
  if (!nonZero.length) return [1, 2, 3, 4];
  const quantile = (ratio) => nonZero[Math.min(nonZero.length - 1, Math.floor(ratio * (nonZero.length - 1)))];
  const first = Math.max(1, quantile(0.25));
  const second = Math.max(first + 1, quantile(0.5));
  const third = Math.max(second + 1, quantile(0.75));
  const fourth = Math.max(third + 1, quantile(0.9));
  return [first, second, third, fourth];
}

function levelFor(count, thresholds) {
  if (count <= 0) return 0;
  if (count <= thresholds[0]) return 1;
  if (count <= thresholds[1]) return 2;
  if (count <= thresholds[2]) return 3;
  return 4;
}

function buildWeeks(year, days) {
  const first = startOfYear(year);
  const last = endOfYear(year);
  let cursor = addDays(first, -first.getUTCDay());
  const end = addDays(last, 6 - last.getUTCDay());
  const weeks = [];
  while (cursor <= end) {
    const week = [];
    for (let index = 0; index < 7; index += 1) {
      const date = isoDate(cursor);
      const inYear = cursor.getUTCFullYear() === year;
      week.push({ date, count: inYear ? (days.get(date) ?? 0) : null, inYear });
      cursor = addDays(cursor, 1);
    }
    weeks.push(week);
  }
  return weeks;
}

function weekMonthLabel(week, year) {
  const first = week.find((day) => day.inYear && day.date.endsWith("-01"));
  return first ? MONTHS[Number(first.date.slice(5, 7)) - 1] : "";
}

function formatTotals(totals) {
  if (!totals) return "Type totals populate after the first Update Graphs run";
  return `${formatNumber(totals.commits)} commits · ${formatNumber(totals.pullRequests)} PRs · ${formatNumber(totals.issues)} issues · ${formatNumber(totals.reviews)} reviews`;
}

function svgOpen(width, height, label) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(label)}" style="max-width:100%;height:auto;display:block;font-family:ui-sans-serif,-apple-system,'Segoe UI',Roboto,sans-serif">
<style>${STYLE}</style>
<rect class="bg" width="${width}" height="${height}" rx="8"/>`;
}

function renderHeatmap(year, data) {
  const weeks = buildWeeks(year, data.days);
  const width = 880;
  const height = 235;
  const gridLeft = 42;
  const gridTop = 86;
  const step = 15;
  const cell = 12;
  const thresholds = buildThresholds([...data.days.values()]);
  const total = [...data.days.values()].reduce((sum, value) => sum + value, 0);
  const parts = [svgOpen(width, height, `Combined contribution heatmap for ${year}`)];
  parts.push(`<text class="text" x="24" y="32" font-size="16" font-weight="700">Combined contributions</text>`);
  parts.push(`<text class="muted" x="${width - 24}" y="32" text-anchor="end" font-size="16" font-weight="600">${year}</text>`);
  parts.push(`<text class="muted" x="24" y="55" font-size="12">${formatNumber(total)} total contributions</text>`);
  const legendX = width - 24 - 150;
  parts.push(`<text class="muted" x="${legendX}" y="55" font-size="10">Less</text>`);
  for (let index = 0; index < 5; index += 1) {
    parts.push(`<rect x="${legendX + 34 + index * 15}" y="46" width="12" height="12" rx="2.5" class="l${index}"/>`);
  }
  parts.push(`<text class="muted" x="${legendX + 34 + 5 * 15 + 6}" y="55" font-size="10">More</text>`);
  weeks.forEach((week, weekIndex) => {
    const label = weekMonthLabel(week, year);
    if (label) parts.push(`<text class="muted" x="${gridLeft + weekIndex * step}" y="76" font-size="9">${label}</text>`);
  });
  ["Mon", "Wed", "Fri"].forEach((label, index) => {
    const row = index * 2 + 1;
    parts.push(`<text class="muted" x="24" y="${gridTop + row * step + 9}" font-size="9">${label}</text>`);
  });
  weeks.forEach((week, weekIndex) => {
    week.forEach((day, dayIndex) => {
      if (day.count === null) return;
      const level = levelFor(day.count, thresholds);
      const x = gridLeft + weekIndex * step;
      const y = gridTop + dayIndex * step;
      parts.push(`<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="2.5" class="l${level}"><title>${day.date}: ${day.count} contribution${day.count === 1 ? "" : "s"}</title></rect>`);
    });
  });
  parts.push(`<text class="muted" x="24" y="${gridTop + 7 * step + 22}" font-size="10">${escapeXml(formatTotals(data.totals))}</text>`);
  parts.push("</svg>");
  return parts.join("\n");
}

function findMonthIndexes(dates, year) {
  const seen = new Set();
  const indexes = [];
  dates.forEach((date, index) => {
    const month = date.slice(5, 7);
    if (!seen.has(month)) {
      seen.add(month);
      indexes.push({ month: Number(month) - 1, index });
    }
  });
  return indexes;
}

function renderLine(year, data) {
  const dates = dateSeries(year).filter((date) => year < CURRENT_YEAR || date <= TODAY);
  const values = dates.map((date) => data.days.get(date) ?? 0);
  const total = values.reduce((sum, value) => sum + value, 0);
  const peak = values.length ? Math.max(...values) : 0;
  const max = Math.max(1, peak);
  const width = 880;
  const height = 240;
  const left = 56;
  const right = 24;
  const top = 88;
  const bottom = 204;
  const chartWidth = width - left - right;
  const chartHeight = bottom - top;
  const xFor = (index) => left + (values.length <= 1 ? 0 : (index / (values.length - 1)) * chartWidth);
  const yFor = (value) => bottom - Math.sqrt(value / max) * chartHeight;
  const points = values.map((value, index) => `${xFor(index).toFixed(2)},${yFor(value).toFixed(2)}`);
  const area = values.length
    ? `M${left},${bottom}L${points.join("L")}L${xFor(values.length - 1).toFixed(2)},${bottom}Z`
    : "";
  const average = values.map((_, index) => {
    const start = Math.max(0, index - 6);
    const slice = values.slice(start, index + 1);
    return slice.reduce((sum, value) => sum + value, 0) / slice.length;
  });
  const averagePoints = average.map((value, index) => `${xFor(index).toFixed(2)},${yFor(value).toFixed(2)}`);
  const parts = [svgOpen(width, height, `Combined daily contribution activity for ${year}`)];
  parts.push(`<text class="text" x="24" y="32" font-size="16" font-weight="700">Daily activity</text>`);
  parts.push(`<text class="muted" x="${width - 24}" y="32" text-anchor="end" font-size="16" font-weight="600">${year}</text>`);
  parts.push(`<text class="muted" x="24" y="55" font-size="12">${formatNumber(total)} contributions · peak ${formatNumber(peak)} in a day</text>`);
  const legendX = width - 190;
  parts.push(`<line class="line" x1="${legendX}" y1="51" x2="${legendX + 20}" y2="51"/>`);
  parts.push(`<text class="muted" x="${legendX + 26}" y="55" font-size="10">Daily</text>`);
  parts.push(`<line class="avg" x1="${legendX + 74}" y1="51" x2="${legendX + 94}" y2="51"/>`);
  parts.push(`<text class="muted" x="${legendX + 100}" y="55" font-size="10">7-day avg</text>`);
  const gridValues = [...new Set([0, Math.round(max / 2), max])];
  for (const value of gridValues) {
    const y = yFor(value).toFixed(2);
    parts.push(`<line class="gridline" x1="${left}" y1="${y}" x2="${width - right}" y2="${y}"/>`);
    parts.push(`<text class="muted" x="${left - 8}" y="${Number(y) + 3}" text-anchor="end" font-size="9">${formatNumber(value)}</text>`);
  }
  findMonthIndexes(dates, year).forEach(({ month, index }) => {
    parts.push(`<text class="muted" x="${xFor(index).toFixed(2)}" y="222" text-anchor="middle" font-size="9">${MONTHS[month]}</text>`);
  });
  if (area) parts.push(`<path class="area" d="${area}"/>`);
  if (points.length) parts.push(`<path class="line" d="M${points.join("L")}"/>`);
  if (averagePoints.length) parts.push(`<path class="avg" d="M${averagePoints.join("L")}"/>`);
  parts.push("</svg>");
  return parts.join("\n");
}

function renderBars(year, data) {
  const weeks = [];
  const first = startOfYear(year);
  let cursor = addDays(first, -first.getUTCDay());
  const limit = year === CURRENT_YEAR ? new Date(`${TODAY}T00:00:00Z`) : endOfYear(year);
  while (cursor <= limit) {
    let total = 0;
    for (let index = 0; index < 7; index += 1) {
      const date = addDays(cursor, index);
      const key = isoDate(date);
      if (date.getUTCFullYear() === year && key <= TODAY) total += data.days.get(key) ?? 0;
    }
    weeks.push({ start: isoDate(cursor), total });
    cursor = addDays(cursor, 7);
  }
  const total = weeks.reduce((sum, week) => sum + week.total, 0);
  const max = Math.max(1, ...weeks.map((week) => week.total));
  const width = 880;
  const height = 240;
  const left = 56;
  const right = 24;
  const top = 88;
  const bottom = 204;
  const chartWidth = width - left - right;
  const chartHeight = bottom - top;
  const slot = weeks.length ? chartWidth / weeks.length : chartWidth;
  const barWidth = Math.max(2, slot - 3);
  const xFor = (index) => left + index * slot + (slot - barWidth) / 2;
  const yFor = (value) => bottom - Math.sqrt(value / max) * chartHeight;
  const parts = [svgOpen(width, height, `Combined weekly contribution activity for ${year}`)];
  parts.push(`<text class="text" x="24" y="32" font-size="16" font-weight="700">Weekly activity</text>`);
  parts.push(`<text class="muted" x="${width - 24}" y="32" text-anchor="end" font-size="16" font-weight="600">${year}</text>`);
  parts.push(`<text class="muted" x="24" y="55" font-size="12">${weeks.length} weeks · ${formatNumber(total)} contributions · avg ${formatNumber(weeks.length ? Math.round(total / weeks.length) : 0)}/week</text>`);
  const gridValues = [...new Set([0, Math.round(max / 2), max])];
  for (const value of gridValues) {
    const y = yFor(value).toFixed(2);
    parts.push(`<line class="gridline" x1="${left}" y1="${y}" x2="${width - right}" y2="${y}"/>`);
    parts.push(`<text class="muted" x="${left - 8}" y="${Number(y) + 3}" text-anchor="end" font-size="9">${formatNumber(value)}</text>`);
  }
  const seenMonths = new Set();
  weeks.forEach((week, index) => {
    const start = new Date(`${week.start}T00:00:00Z`);
    for (let offset = 0; offset < 7; offset += 1) {
      const date = addDays(start, offset);
      if (date.getUTCFullYear() === year && date.getUTCDate() === 1) {
        const month = date.getUTCMonth();
        if (!seenMonths.has(month)) {
          seenMonths.add(month);
          parts.push(`<text class="muted" x="${(xFor(index) + barWidth / 2).toFixed(2)}" y="222" text-anchor="middle" font-size="9">${MONTHS[month]}</text>`);
        }
      }
    }
  });
  weeks.forEach((week, index) => {
    const y = yFor(week.total);
    const barHeight = bottom - y;
    const className = week.total >= max * 0.85 ? "barHot" : "bar";
    parts.push(`<rect class="${className}" x="${xFor(index).toFixed(2)}" y="${y.toFixed(2)}" width="${barWidth.toFixed(2)}" height="${Math.max(1, barHeight).toFixed(2)}" rx="2"><title>Week of ${week.start}: ${week.total} contribution${week.total === 1 ? "" : "s"}</title></rect>`);
  });
  parts.push("</svg>");
  return parts.join("\n");
}

function renderTypes(year, data) {
  const width = 880;
  const height = 150;
  const total = [...data.days.values()].reduce((sum, value) => sum + value, 0);
  const labels = [
    ["Commits", data.totals?.commits],
    ["Pull requests", data.totals?.pullRequests],
    ["Issues", data.totals?.issues],
    ["Reviews", data.totals?.reviews],
    ["Total", total]
  ];
  const parts = [svgOpen(width, height, `Combined activity breakdown for ${year}`)];
  parts.push(`<text class="text" x="24" y="32" font-size="16" font-weight="700">Activity breakdown</text>`);
  parts.push(`<text class="muted" x="${width - 24}" y="32" text-anchor="end" font-size="16" font-weight="600">${year}</text>`);
  const subtitle = data.totals
    ? "GitHub activity across all accounts · private items may not be itemized"
    : "GitHub activity · type totals populate after the first Update Graphs run";
  parts.push(`<text class="muted" x="24" y="52" font-size="11">${escapeXml(subtitle)}</text>`);
  const cardWidth = 156;
  const gap = 12;
  const startX = 24;
  const cardY = 68;
  const cardHeight = 56;
  labels.forEach(([label, value], index) => {
    const x = startX + index * (cardWidth + gap);
    parts.push(`<rect class="card" x="${x}" y="${cardY}" width="${cardWidth}" height="${cardHeight}" rx="8"/>`);
    parts.push(`<text class="muted" x="${x + cardWidth / 2}" y="${cardY + 20}" text-anchor="middle" font-size="10">${escapeXml(label)}</text>`);
    parts.push(`<text class="text" x="${x + cardWidth / 2}" y="${cardY + 43}" text-anchor="middle" font-size="20" font-weight="700">${value == null ? "-" : formatNumber(value)}</text>`);
  });
  parts.push("</svg>");
  return parts.join("\n");
}

function renderProfileStats(data) {
  const width = 880;
  const height = 150;
  const labels = [
    ["Contributions", data.contributions],
    ["Commits", data.totals?.commits],
    ["Pull requests", data.totals?.pullRequests],
    ["Issues", data.totals?.issues],
    ["Reviews", data.totals?.reviews]
  ];
  const parts = [svgOpen(width, height, "Profile stats")];
  parts.push(`<text class="text" x="24" y="32" font-size="16" font-weight="700">Profile stats</text>`);
  parts.push(`<text class="muted" x="${width - 24}" y="32" text-anchor="end" font-size="16" font-weight="600">Since ${START_YEAR}</text>`);
  const subtitle = data.totals
    ? "Activity across all accounts · private items may not be itemized"
    : "Activity across all accounts · type totals populate after a full run";
  parts.push(`<text class="muted" x="24" y="52" font-size="11">${escapeXml(subtitle)}</text>`);
  const cardWidth = 156;
  const gap = 12;
  const startX = 24;
  const cardY = 68;
  const cardHeight = 56;
  labels.forEach(([label, value], index) => {
    const x = startX + index * (cardWidth + gap);
    parts.push(`<rect class="card" x="${x}" y="${cardY}" width="${cardWidth}" height="${cardHeight}" rx="8"/>`);
    parts.push(`<text class="muted" x="${x + cardWidth / 2}" y="${cardY + 20}" text-anchor="middle" font-size="10">${escapeXml(label)}</text>`);
    parts.push(`<text class="text" x="${x + cardWidth / 2}" y="${cardY + 43}" text-anchor="middle" font-size="20" font-weight="700">${value == null ? "-" : formatNumber(value)}</text>`);
  });
  parts.push("</svg>");
  return parts.join("\n");
}

async function main() {
  if (!USERS.length && !MOCK_FILE) throw new Error("COMBINED_USERS is required");
  if (START_YEAR > CURRENT_YEAR) throw new Error("START_YEAR must not be in the future");
  const dataByYear = await collect();
  const extra = PROFILE_STATS_ONLY || WRITE_PROFILE_STATS ? await loadExtraActivity() : null;
  mergeExtraActivity(dataByYear, extra);
  const hasExtra = Boolean(extra?.sourceCount);
  if (hasExtra) console.log(`Merged ${extra.sourceCount} extra activity source(s).`);
  const current = dataByYear.get(CURRENT_YEAR);
  if (!current) throw new Error("Current year data is missing");
  await mkdir(OUT_DIR, { recursive: true });
  const writes = [];
  if (!PROFILE_STATS_ONLY) {
    for (const [year, data] of dataByYear) {
      writes.push(writeFile(path.join(OUT_DIR, `contributions-${year}.svg`), renderHeatmap(year, data)));
    }
    writes.push(writeFile(path.join(OUT_DIR, "contributions-current.svg"), renderHeatmap(CURRENT_YEAR, current)));
    writes.push(writeFile(path.join(OUT_DIR, "activity-line-current.svg"), renderLine(CURRENT_YEAR, current)));
    writes.push(writeFile(path.join(OUT_DIR, "activity-bars-current.svg"), renderBars(CURRENT_YEAR, current)));
    writes.push(writeFile(path.join(OUT_DIR, "activity-types-current.svg"), renderTypes(CURRENT_YEAR, current)));
  }
  if (WRITE_PROFILE_STATS) {
    writes.push(writeFile(path.join(OUT_DIR, "profile-stats.svg"), renderProfileStats(summarizeAllTime(dataByYear))));
  }
  await Promise.all(writes);
  const generated = [];
  if (!PROFILE_STATS_ONLY) {
    generated.push(`${dataByYear.size} yearly heatmaps and 3 current-year activity cards`);
  }
  if (WRITE_PROFILE_STATS) generated.push("1 profile stats card");
  console.log(generated.length ? `Generated ${generated.join(", ")}.` : "No assets were written.");
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
