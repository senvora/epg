#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { XMLParser, XMLBuilder } from "fast-xml-parser";

// ==================================================
// UNIVERSAL CONFIGURATION
// ==================================================

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const BASE_DIR = path.resolve(
  process.env.EPG_BASE_DIR || path.join(SCRIPT_DIR, "..")
);

const TIMEZONE = process.env.EPG_TIMEZONE || "Asia/Kolkata";

process.env.TZ = TIMEZONE;
process.env.EPG_BASE_DIR = BASE_DIR;
process.env.EPG_TIMEZONE = TIMEZONE;

// ==================================================
// CONFIGURATION
// ==================================================

const EPG_JIO_URL = process.env.JIOTV_EPG_URL;

if (!EPG_JIO_URL) {
  throw new Error(
    "Missing required environment variable: JIOTV_EPG_URL"
  );
}

const OUTPUT_DIR = path.join(
  BASE_DIR,
  "epg",
);

const OUTPUT_FILE = path.join(
  OUTPUT_DIR,
  "jiotv.xml.gz"
);

const IST_OFFSET = 5.5 * 60 * 60 * 1000;

const REQUEST_TIMEOUT = 120000;

// ==================================================
// XML PARSER
// ==================================================

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  trimValues: false,
  processEntities: false,
});

const builder = new XMLBuilder({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  format: true,
  suppressEmptyNode: false,
});

// ==================================================
// HELPERS
// ==================================================

function ensureArray(x) {
  if (!x) return [];
  return Array.isArray(x) ? x : [x];
}

function normalizeTextNode(x) {
  if (typeof x === "string") {
    return { "#text": x };
  }

  return x;
}

// ==================================================
// TIME HELPERS
// ==================================================

function parseTime(ts) {
  if (typeof ts !== "string" || ts.length < 14) {
    throw new Error("Invalid timestamp: " + ts);
  }

  return new Date(
    Date.UTC(
      Number(ts.slice(0, 4)),
      Number(ts.slice(4, 6)) - 1,
      Number(ts.slice(6, 8)),
      Number(ts.slice(8, 10)),
      Number(ts.slice(10, 12)),
      Number(ts.slice(12, 14))
    )
  );
}

function toIST(date) {
  return new Date(date.getTime() + IST_OFFSET);
}

// ==================================================
// CLEAN EMPTY NODES
// ==================================================

function cleanEmptyNodes(obj) {
  if (Array.isArray(obj)) {
    return obj.map(cleanEmptyNodes).filter(Boolean);
  }

  if (typeof obj === "object" && obj !== null) {
    const cleaned = {};

    for (const key in obj) {
      const val = cleanEmptyNodes(obj[key]);

      if (
        val !== null &&
        val !== undefined &&
        !(typeof val === "string" && val.trim() === "")
      ) {
        cleaned[key] = val;
      }
    }

    return cleaned;
  }

  return obj;
}

// ==================================================
// SORTING
// ==================================================

function numericId(id) {
  const m = String(id).match(/\d+/);

  return m ? parseInt(m[0], 10) : Number.MAX_SAFE_INTEGER;
}

function sortChannels(arr) {
  arr.sort((a, b) => {
    const diff = numericId(a["@_id"]) - numericId(b["@_id"]);

    if (diff !== 0) return diff;

    return String(a["@_id"]).localeCompare(String(b["@_id"]));
  });
}

function sortProgrammes(arr) {
  arr.sort((a, b) => {
    const diff =
      numericId(a["@_channel"]) - numericId(b["@_channel"]);

    if (diff !== 0) return diff;

    return (a["@_start"] || "").localeCompare(b["@_start"] || "");
  });
}

// ==================================================
// CHANNEL CLEAN
// ==================================================

function cleanChannel(c) {
  const channel = {};

  channel["@_id"] = c["@_id"];

  const names = ensureArray(c["display-name"]);

  if (names.length > 0) {
    const first = normalizeTextNode(names[0]);

    if (typeof first === "object" && first !== null) {
      channel["display-name"] = {
        "#text": first["#text"] || "",
      };
    } else {
      channel["display-name"] = first;
    }
  }

  return channel;
}

// ==================================================
// PROGRAMME CLEAN
// ==================================================

function cleanProgramme(p) {
  const programme = {};

  programme["@_start"] = p["@_start"];
  programme["@_stop"] = p["@_stop"];
  programme["@_channel"] = p["@_channel"];

  for (const tag of ["title", "desc"]) {
    if (!p[tag]) continue;

    const items = ensureArray(p[tag]).map(normalizeTextNode);

    const english = items.filter(
      (x) =>
        x &&
        typeof x === "object" &&
        x["@_lang"] === "en" &&
        x["#text"] &&
        x["#text"].trim()
    );

    const selected =
      english.length > 0
        ? english[0]
        : items.find(
            (x) =>
              x &&
              typeof x === "object" &&
              x["#text"] &&
              x["#text"].trim()
          );

    if (selected) {
      programme[tag] = {
        "@_lang": "en",
        "#text": selected["#text"],
      };
    }
  }

  return programme;
}

// ==================================================
// CORE XML PROCESSING
// ==================================================

function processXML(json) {
  const tv = json.tv || json;

  let channels = ensureArray(tv.channel);
  const programmes = ensureArray(tv.programme);

  const now = new Date();
  const nowIST = toIST(now);

  const startDay = new Date(nowIST);
  startDay.setUTCHours(0, 0, 0, 0);

  const endDay = new Date(startDay);
  endDay.setUTCDate(endDay.getUTCDate() + 2);

  // ==================================================
  // CHANNEL PROCESSING
  // ==================================================

  const idMap = {};

  channels = channels.map((c) => {
    const oldId = String(c["@_id"] || "");

    const newId = oldId.startsWith("jio-")
      ? oldId.slice(4)
      : oldId;

    idMap[oldId] = newId;

    c["@_id"] = newId;

    return cleanChannel(c);
  });

  // ==================================================
  // PROGRAMME PROCESSING
  // ==================================================

  const filtered = [];

  for (const p of programmes) {
    try {
      const originalStart = p["@_start"];
      const originalStop = p["@_stop"];

      const start = toIST(parseTime(originalStart));
      const stop = toIST(parseTime(originalStop));

      const channelId =
        idMap[p["@_channel"]] || p["@_channel"];

      if (stop <= start) continue;

      if (stop <= startDay || start >= endDay) continue;

      const programme = cleanProgramme({
        ...p,
        "@_channel": channelId,
      });

      if (!programme.title && !programme.desc) continue;

      filtered.push(programme);
    } catch {
      continue;
    }
  }

  // ==================================================
  // SORT
  // ==================================================

  sortChannels(channels);
  sortProgrammes(filtered);

  // ==================================================
  // OUTPUT
  // ==================================================

  return {
    tv: {
      "@_generator-info-name": "JioTV+ EPG",
      "@_generator-info-url": "https://www.jio.com",

      channel: channels,
      programme: filtered,
    },
  };
}

// ==================================================
// XML GENERATOR
// ==================================================

function generateXML(data) {
  const cleaned = cleanEmptyNodes(data);

  const xmlBody = builder.build(cleaned);

  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE tv SYSTEM "xmltv.dtd">\n' +
    xmlBody
  );
}

// ==================================================
// GZIP WRITER
// ==================================================

function saveGzip(filename, data) {
  const xml = generateXML(data);

  const gzip = zlib.gzipSync(
    Buffer.from(xml, "utf8"),
    {
      level: 9,
      mtime: 0,
    }
  );

  const outputPath = path.join(OUTPUT_DIR, filename);

  fs.writeFileSync(outputPath, gzip);

  console.log(`Saved: ${outputPath}`);
  console.log(`XML size: ${Buffer.byteLength(xml)} bytes`);
  console.log(`GZIP size: ${gzip.length} bytes`);
}

// ==================================================
// FETCH EPG
// ==================================================

async function fetchEPG() {
  console.log("\nFetching JioTV EPG...");

  const response = await fetch(EPG_JIO_URL, {
    redirect: "follow",

    headers: {
      "User-Agent": "Mozilla/5.0 (Node.js EPG Downloader)",
      Accept: "*/*",
      "Accept-Encoding": "gzip, deflate, br",
      "Cache-Control": "no-cache",
    },

    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  });

  // Do not print the source or redirected URL.
  console.log("HTTP Status :", response.status, response.statusText);
  console.log("Redirected  :", response.redirected);

  if (!response.ok) {
    const body = await response.text().catch(() => "");

    throw new Error(
      `HTTP ${response.status} ${response.statusText}\n${body.substring(0, 1000)}`
    );
  }

  const buffer = Buffer.from(await response.arrayBuffer());

  console.log(`\nDownloaded: ${buffer.length} bytes`);

  return buffer;
}

// ==================================================
// DECOMPRESS SOURCE
// ==================================================

function decompressXML(buffer) {
  if (buffer.slice(0, 2).toString("hex") === "1f8b") {
    console.log("GZIP detected. Decompressing...");

    return zlib.gunzipSync(buffer).toString("utf8");
  }

  return buffer.toString("utf8");
}

// ==================================================
// MAIN RUN FUNCTION
// ==================================================

export async function run() {
  const startTime = Date.now();

  console.log("====================================");
  console.log("       JioTV+ EPG GENERATOR");
  console.log("====================================");

  console.log(`Base directory : ${BASE_DIR}`);
  console.log(`Timezone       : ${TIMEZONE}`);
  console.log(`Output         : ${path.relative(BASE_DIR, OUTPUT_FILE)}`);

  try {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });

    const buffer = await fetchEPG();

    console.log("Parsing XML...");

    const xmlString = decompressXML(buffer);

    const json = parser.parse(xmlString);

    console.log("Processing EPG...");

    const output = processXML(json);

    // ==================================================
    // STATISTICS
    // ==================================================

    console.log("\n========== STATISTICS ==========");

    console.log("Total Channels   :", output.tv.channel.length);
    console.log("Total Programmes :", output.tv.programme.length);

    console.log("================================");

    // ==================================================
    // GENERATE OUTPUT
    // ==================================================

    console.log("\nGenerating JioTV EPG...");

    saveGzip("jiotv.xml.gz", output);

    const duration = (
      (Date.now() - startTime) / 1000
    ).toFixed(2);

    console.log("\n====================================");
    console.log("       DONE SUCCESSFULLY");
    console.log("====================================");

    console.log(`Duration: ${duration}s`);
  } catch (error) {
    console.error("\n================ ERROR ================\n");

    console.error(error.stack || error.message);

    console.error("\n=======================================\n");

    throw error;
  }
}

// ==================================================
// DIRECT EXECUTION
// ==================================================

const isDirectExecution =
  process.argv[1] &&
  import.meta.url ===
    pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  run().catch((error) => {
    console.error("JioTV EPG execution failed:", error.message);
    process.exitCode = 1;
  });
}