#!/usr/bin/env node

// ============================================================
// IMPORTS
// ============================================================

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

// ============================================================
// UNIVERSAL CONFIGURATION
// ============================================================

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const BASE_DIR = path.resolve(
  process.env.EPG_BASE_DIR || path.join(SCRIPT_DIR, "..")
);

const TIMEZONE = process.env.EPG_TIMEZONE || "Asia/Kolkata";

process.env.TZ = TIMEZONE;

// ============================================================
// API CONFIGURATION
// ============================================================

const API_BASE = process.env.RUNNTV_JSON_URL?.trim().replace(/\/+$/, "");

if (!API_BASE) {
  throw new Error(
    "RUNNTV_JSON_URL secret/environment variable is missing."
  );
}

if (!/^https?:\/\//i.test(API_BASE)) {
  throw new Error(
    "RUNNTV_JSON_URL must be a valid HTTP or HTTPS URL."
  );
}

// ============================================================
// REQUEST CONFIGURATION
// ============================================================

const REQUEST_TIMEOUT_MS = 30 * 1000;

const REQUEST_HEADERS = {
  Accept: "application/json",
};

// ============================================================
// JSON CATEGORIES
// ============================================================

const CATEGORIES = [
  {
    name: "Entertainment",
    endpoint: "entertainment.json",
  },
  {
    name: "Movies",
    endpoint: "movies.json",
  },
  {
    name: "Kids",
    endpoint: "kids.json",
  },
  {
    name: "News & Opinion",
    endpoint: "news-opinion.json",
  },
  {
    name: "Music",
    endpoint: "music.json",
  },
  {
    name: "Sports",
    endpoint: "sports.json",
  },
  {
    name: "Devotional",
    endpoint: "devotional.json",
  },
  {
    name: "Lifestyle",
    endpoint: "lifestyle.json",
  },
];

// Category order is also playlist group order.
const GROUP_ORDER = CATEGORIES.map(
  (category) => category.name
);

// ============================================================
// OUTPUT CONFIGURATION
// ============================================================

const OUTPUT_EPG = path.join(
  BASE_DIR,
  "epg",
  "runntv.xml.gz"
);

const OUTPUT_M3U = path.join(
  BASE_DIR,
  "playlist",
  "runntv.m3u"
);

const EPG_URL =
  "https://github.com/senvora/runn_tv/raw/main/epg/runntv.xml.gz";

const LOGO_BASE_URL =
  "https://dnuk7lvye3m03.cloudfront.net";

// ============================================================
// PLAYLIST HEADERS
// ============================================================

const PLAYLIST_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

const ORIGIN = "https://runn.tv";

const REFERER = "https://runn.tv/";

// ============================================================
// LOGGING
// ============================================================

function log(message = "") {
  console.log(message);
}

function logSection(title) {
  log("");
  log("============================================================");
  log(` ${title}`);
  log("============================================================");
}

// ============================================================
// TIME UTILITIES
// ============================================================

function getFormattedTime() {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: TIMEZONE,
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(new Date());
}

// ============================================================
// MAIN
// ============================================================

async function main() {
  const startTime = Date.now();

  logSection("RUNNTV GENERATOR");

  log(`Base directory : ${BASE_DIR}`);
  log(`Timezone       : ${TIMEZONE}`);
  log(`Current time   : ${getFormattedTime()}`);

  log("");
  log("API:", API_BASE);
  log("Total categories:", CATEGORIES.length);

  // ----------------------------------------------------------
  // FETCH ALL CATEGORIES CONCURRENTLY
  // ----------------------------------------------------------

  logSection("FETCHING CATEGORIES");

  const results = await Promise.allSettled(
    CATEGORIES.map((category) => fetchCategory(category))
  );

  const allChannels = [];
  const failedCategories = [];

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    const category = CATEGORIES[i];

    if (result.status === "fulfilled") {
      log(`${category.name}: ${result.value.length} channels`);

      allChannels.push(...result.value);
    } else {
      const error =
        result.reason?.message || String(result.reason);

      console.error(`${category.name} failed: ${error}`);

      failedCategories.push(category.name);
    }
  }

  // ----------------------------------------------------------
  // VALIDATE FETCH RESULTS
  // ----------------------------------------------------------

  if (failedCategories.length > 0) {
    throw new Error(
      `Aborting generation. Failed categories: ${failedCategories.join(", ")}`
    );
  }

  log("");
  log("Total channels before merging:", allChannels.length);

  if (allChannels.length === 0) {
    throw new Error(
      "No channels fetched. Aborting generation."
    );
  }

  // ----------------------------------------------------------
  // MERGE CHANNELS
  // ----------------------------------------------------------

  logSection("MERGING CHANNELS");

  const mergedChannels = mergeChannels(allChannels);

  log("Total channels after merging:", mergedChannels.length);

  if (mergedChannels.length === 0) {
    throw new Error(
      "No valid channels available after merging."
    );
  }

  // ----------------------------------------------------------
  // GENERATE EPG
  // ----------------------------------------------------------

  logSection("GENERATING EPG");

  const epg = generateEPG(mergedChannels);

  writeGzip(OUTPUT_EPG, epg);

  log(`Generated EPG: ${relativePath(OUTPUT_EPG)}`);

  // ----------------------------------------------------------
  // GENERATE PLAYLIST
  // ----------------------------------------------------------

  logSection("GENERATING PLAYLIST");

  const playlist = generatePlaylist(mergedChannels);

  writeFile(OUTPUT_M3U, playlist);

  log(`Generated playlist: ${relativePath(OUTPUT_M3U)}`);

  // ----------------------------------------------------------
  // SUMMARY
  // ----------------------------------------------------------

  const scheduleCount = mergedChannels.reduce(
    (total, channel) =>
      total +
      (Array.isArray(channel.schedules)
        ? channel.schedules.length
        : 0),
    0
  );

  const groupCounts = {};

  for (const channel of mergedChannels) {
    const group = getGroup(channel);

    groupCounts[group] = (groupCounts[group] || 0) + 1;
  }

  const duration = (
    (Date.now() - startTime) / 1000
  ).toFixed(2);

  logSection("GENERATION COMPLETED");

  log("Categories:", CATEGORIES.length);
  log("Successful categories:", CATEGORIES.length);
  log("Failed categories:", failedCategories.length);
  log("Channels:", mergedChannels.length);
  log("Schedules:", scheduleCount);

  log("");
  log("GROUP SUMMARY:");

  for (const [group, count] of Object.entries(groupCounts)) {
    log(`${group}: ${count}`);
  }

  log("");
  log("OUTPUT FILES:");
  log(relativePath(OUTPUT_EPG));
  log(relativePath(OUTPUT_M3U));

  log("");
  log("Execution time:", `${duration}s`);
  log("Finished at:", getFormattedTime());
}

// ============================================================
// FETCH CATEGORY JSON
// ============================================================

async function fetchCategory(category) {
  const url = `${API_BASE}/${category.endpoint}`;

  log(`\nFetching ${category.name}: ${url}`);

  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS
  );

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: REQUEST_HEADERS,
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(
        `HTTP ${response.status} ${response.statusText}`
      );
    }

    const text = await response.text();

    if (!text || !text.trim()) {
      throw new Error("Empty response");
    }

    log(
      `${category.name}: Received ${Buffer.byteLength(text)} bytes`
    );

    let channels;

    try {
      channels = JSON.parse(text);
    } catch (error) {
      throw new Error(
        `Invalid JSON: ${error.message}`
      );
    }

    if (!Array.isArray(channels)) {
      throw new Error(
        "Expected a JSON array"
      );
    }

    return channels
      .filter((channel) => {
        return (
          channel &&
          typeof channel === "object" &&
          !Array.isArray(channel) &&
          channel.active !== false
        );
      })
      .map((channel) =>
        normalizeChannel(channel, category.name)
      );
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error(
        `Request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds`
      );
    }

    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

// ============================================================
// NORMALIZE CHANNEL
// ============================================================

function normalizeChannel(channel, categoryName) {
  if (!channel || typeof channel !== "object") {
    return channel;
  }

  channel.categoryName = categoryName;

  let schedules = channel.schedules;

  if (
    schedules &&
    !Array.isArray(schedules) &&
    schedules.schedules !== undefined
  ) {
    schedules = schedules.schedules;
  }

  if (schedules === null || schedules === undefined) {
    schedules = [];
  }

  if (!Array.isArray(schedules)) {
    schedules = [schedules];
  }

  channel.schedules = schedules
    .filter(
      (schedule) =>
        schedule &&
        typeof schedule === "object" &&
        !Array.isArray(schedule)
    )
    .map(normalizeSchedule);

  return channel;
}

// ============================================================
// NORMALIZE SCHEDULE
// ============================================================

function normalizeSchedule(schedule) {
  if (!schedule || typeof schedule !== "object") {
    return schedule;
  }

  const fields = [
    "startTime",
    "startTimeEpoch",
    "endTime",
    "endTimeEpoch",
    "durationSeconds",
  ];

  for (const field of fields) {
    if (
      schedule[field] !== undefined &&
      schedule[field] !== null &&
      schedule[field] !== ""
    ) {
      const value = Number(schedule[field]);

      if (Number.isFinite(value)) {
        schedule[field] = value;
      }
    }
  }

  return schedule;
}

// ============================================================
// MERGE CHANNELS
// ============================================================

function mergeChannels(channels) {
  const merged = [];
  const channelMap = new Map();

  for (const channel of channels) {
    const key =
      channel.id ??
      channel.channelCode ??
      channel.channelId;

    if (
      key === undefined ||
      key === null ||
      key === ""
    ) {
      merged.push(channel);
      continue;
    }

    const channelKey = String(key);

    if (!channelMap.has(channelKey)) {
      channelMap.set(channelKey, channel);
      merged.push(channel);
    } else {
      const existing = channelMap.get(channelKey);

      existing.schedules = mergeSchedules(
        existing.schedules,
        channel.schedules
      );
    }
  }

  return merged;
}

// ============================================================
// MERGE SCHEDULES
// ============================================================

function mergeSchedules(first, second) {
  const schedules = [
    ...(Array.isArray(first) ? first : []),
    ...(Array.isArray(second) ? second : []),
  ];

  const unique = new Map();

  for (const schedule of schedules) {
    if (!schedule || typeof schedule !== "object") {
      continue;
    }

    const key = [
      schedule.id ?? "",
      schedule.startTimeEpoch ?? schedule.startTime ?? "",
      schedule.endTimeEpoch ?? schedule.endTime ?? "",
      schedule.programName ??
        schedule.title ??
        schedule.name ??
        "",
    ].join("|");

    unique.set(key, schedule);
  }

  return Array.from(unique.values());
}

// ============================================================
// CHANNEL HELPERS
// ============================================================

function clean(value) {
  if (value === undefined || value === null) {
    return "";
  }

  if (typeof value === "object") {
    if (value["#text"] !== undefined) {
      return String(value["#text"]).trim();
    }

    return "";
  }

  return String(value).trim();
}

// ============================================================
// CHANNEL NAME
// ============================================================

function getChannelName(channel) {
  return (
    clean(channel.title) ||
    clean(channel.channelName) ||
    clean(channel.schedules?.[0]?.channelName) ||
    clean(channel.channelCode) ||
    String(channel.id || "Unknown")
  );
}

// ============================================================
// CHANNEL CODE
// ============================================================

function getChannelCode(channel) {
  return clean(channel.channelCode);
}

// ============================================================
// GROUP
// ============================================================

function getGroup(channel) {
  return clean(channel.categoryName) || "Undefined";
}

// ============================================================
// LOGO
// ============================================================

function getLogo(channel) {
  const logo = channel.images?.logo;

  if (!logo) {
    return "";
  }

  const logoPath =
    clean(logo.web) ||
    clean(logo.mobile) ||
    clean(logo.tv) ||
    clean(logo.partner) ||
    "";

  if (!logoPath) {
    return "";
  }

  if (/^https?:\/\//i.test(logoPath)) {
    return logoPath;
  }

  const base =
    clean(channel.baseSourceLocation) ||
    LOGO_BASE_URL;

  return (
    `${base.replace(/\/+$/, "")}/` +
    `${logoPath.replace(/^\/+/, "")}`
  );
}

// ============================================================
// TIME HELPERS
// ============================================================

function getTimestamp(value) {
  if (
    value === undefined ||
    value === null ||
    value === ""
  ) {
    return null;
  }

  const number = Number(value);

  if (Number.isFinite(number)) {
    return number < 1000000000000
      ? number * 1000
      : number;
  }

  const parsed = Date.parse(value);

  return Number.isFinite(parsed)
    ? parsed
    : null;
}

// ============================================================
// SCHEDULE TIMES
// ============================================================

function getScheduleTimes(schedule) {
  const start = getTimestamp(
    schedule.startTimeEpoch ??
    schedule.startTime
  );

  if (start === null) {
    return null;
  }

  let end = getTimestamp(
    schedule.endTimeEpoch ??
    schedule.endTime
  );

  if (
    end === null &&
    schedule.durationSeconds !== undefined &&
    schedule.durationSeconds !== null
  ) {
    const duration = Number(schedule.durationSeconds);

    if (Number.isFinite(duration) && duration > 0) {
      end = start + duration * 1000;
    }
  }

  if (end === null || end <= start) {
    return null;
  }

  return { start, end };
}

// ============================================================
// XMLTV TIME
// ============================================================

function xmltvTime(timestamp) {
  const date = new Date(timestamp);

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);

  const values = {};

  for (const part of parts) {
    values[part.type] = part.value;
  }

  return (
    `${values.year}${values.month}${values.day}` +
    `${values.hour}${values.minute}${values.second} +0530`
  );
}

// ============================================================
// XML ESCAPE
// ============================================================

function xmlEscape(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// ============================================================
// M3U ATTRIBUTE ESCAPE
// ============================================================

function m3uAttribute(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/\r?\n/g, " ");
}

// ============================================================
// GENERATE EPG XML
// ============================================================

function generateEPG(channels) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<tv generator-info-name="RUNNTV">',
  ];

  // ----------------------------------------------------------
  // CHANNELS
  // ----------------------------------------------------------

  for (const channel of channels) {
    const id = clean(channel.id);

    if (!id) {
      continue;
    }

    const name = getChannelName(channel);
    const logo = getLogo(channel);

    lines.push(
      `<channel id="${xmlEscape(id)}">`
    );

    lines.push(
      `<display-name>${xmlEscape(name)}</display-name>`
    );

    if (logo) {
      lines.push(
        `<icon src="${xmlEscape(logo)}"/>`
      );
    }

    lines.push("</channel>");
  }

  // ----------------------------------------------------------
  // PROGRAMMES
  // ----------------------------------------------------------

  for (const channel of channels) {
    const id = clean(channel.id);

    if (!id) {
      continue;
    }

    for (const schedule of channel.schedules || []) {
      const times = getScheduleTimes(schedule);

      if (!times) {
        continue;
      }

      const title =
        clean(schedule.programName) ||
        clean(schedule.title) ||
        clean(schedule.name);

      if (!title) {
        continue;
      }

      const description = clean(schedule.description);

      const language =
        clean(schedule.language).toLowerCase() || "en";

      lines.push(
        `<programme start="${xmltvTime(times.start)}" ` +
        `stop="${xmltvTime(times.end)}" ` +
        `channel="${xmlEscape(id)}">`
      );

      lines.push(
        `<title lang="${xmlEscape(language)}">${xmlEscape(title)}</title>`
      );

      if (description) {
        lines.push(
          `<desc lang="${xmlEscape(language)}">${xmlEscape(description)}</desc>`
        );
      }

      // ------------------------------------------------------
      // GENRES
      // ------------------------------------------------------

      const genres = schedule.genres;

      if (Array.isArray(genres)) {
        for (const genre of genres) {
          const genreName = clean(
            genre?.name ?? genre
          );

          if (genreName) {
            lines.push(
              `<category>${xmlEscape(genreName)}</category>`
            );
          }
        }
      } else if (genres?.name) {
        lines.push(
          `<category>${xmlEscape(genres.name)}</category>`
        );
      }

      lines.push("</programme>");
    }
  }

  lines.push("</tv>");

  return lines.join("\n");
}

// ============================================================
// GENERATE M3U PLAYLIST
// ============================================================

function generatePlaylist(channels) {
  const seen = new Set();

  // ----------------------------------------------------------
  // SORT BY CATEGORY
  // ----------------------------------------------------------

  const sorted = [...channels].sort((a, b) => {
    const groupA = getGroup(a);
    const groupB = getGroup(b);

    const indexA = GROUP_ORDER.indexOf(groupA);
    const indexB = GROUP_ORDER.indexOf(groupB);

    const orderA = indexA === -1 ? 999 : indexA;
    const orderB = indexB === -1 ? 999 : indexB;

    if (orderA !== orderB) {
      return orderA - orderB;
    }

    return getChannelName(a).localeCompare(
      getChannelName(b)
    );
  });

  // ----------------------------------------------------------
  // FILTER VALID CHANNELS AND REMOVE DUPLICATES
  // ----------------------------------------------------------

  const validChannels = sorted.filter((channel) => {
    const id = clean(channel.id);
    const playUrl = clean(channel.playUrl);

    if (!id || !playUrl) {
      return false;
    }

    if (!/^https?:\/\//i.test(playUrl)) {
      return false;
    }

    if (seen.has(id)) {
      return false;
    }

    seen.add(id);

    return true;
  });

  // ----------------------------------------------------------
  // PLAYLIST HEADER
  // ----------------------------------------------------------

  const lines = [
    `#EXTM3U x-tvg-url="${EPG_URL}"`,
    "",
    "#Playlist Name - RUNN TV",
    "#Generated By - Senvora",
    `#Total Channel - ${validChannels.length}`,
    "",
  ];

  // ----------------------------------------------------------
  // CHANNEL ENTRIES
  // ----------------------------------------------------------

  for (const channel of validChannels) {
    const id = clean(channel.id);
    const playUrl = clean(channel.playUrl);

    const name = getChannelName(channel);
    const code = getChannelCode(channel);
    const logo = getLogo(channel);
    const group = getGroup(channel);

    const attributes = [
      `tvg-id="${m3uAttribute(id)}"`,
      `tvg-name="${m3uAttribute(code || name)}"`,
      `tvg-logo="${m3uAttribute(logo)}"`,
      `group-title="${m3uAttribute(group)}"`,
      `tvg-chno="${m3uAttribute(id)}"`,
    ].join(" ");

    lines.push(
      `#EXTINF:-1 ${attributes},${name.replace(/[\r\n]/g, " ")}`
    );

    lines.push(
      `#EXTVLCOPT:http-user-agent=${PLAYLIST_UA}`
    );

    lines.push(
      `#EXTVLCOPT:http-origin=${ORIGIN}`
    );

    lines.push(
      `#EXTVLCOPT:http-referrer=${REFERER}`
    );

    lines.push(playUrl);
    lines.push("");
  }

  return lines.join("\n");
}

// ============================================================
// FILE HELPERS
// ============================================================

function ensureDirectory(file) {
  fs.mkdirSync(path.dirname(file), {
    recursive: true,
  });
}

// ============================================================
// RELATIVE PATH
// ============================================================

function relativePath(file) {
  return path.relative(BASE_DIR, file);
}

// ============================================================
// WRITE FILE
// ============================================================

function writeFile(file, data) {
  ensureDirectory(file);

  fs.writeFileSync(file, data, "utf8");
}

// ============================================================
// WRITE GZIP
// ============================================================

function writeGzip(file, data) {
  ensureDirectory(file);

  const compressed = zlib.gzipSync(
    Buffer.from(data, "utf8"),
    {
      level: 9,
    }
  );

  fs.writeFileSync(file, compressed);
}

// ============================================================
// APPLICATION ENTRY POINT
// ============================================================

main().catch((error) => {
  console.error("");

  logSection("RUNNTV GENERATION FAILED");

  console.error(error.stack || error);

  process.exitCode = 1;
});