#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import axios from "axios";

// ============================================================
// DIRECTORY
// ============================================================

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const BASE_DIR = path.resolve(
  process.env.EPG_BASE_DIR || path.join(SCRIPT_DIR, "..")
);

// ============================================================
// CONFIGURATION
// ============================================================

const SOURCE_URL = process.env.LGTV_PLAYLIST_URL;

if (!SOURCE_URL) {
  throw new Error("LGTV_PLAYLIST_URL secret is not configured.");
}

const OUTPUT_FILE = path.join(
  BASE_DIR,
  "playlist",
  "lgtv.m3u"
);

const REQUEST_TIMEOUT = 60000;
const MAX_RETRIES = 5;
const RETRY_DELAY = 3000;

// ============================================================
// HTTP HEADERS
// ============================================================

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",

  Accept:
    "application/vnd.apple.mpegurl, application/x-mpegURL, */*",

  Connection: "keep-alive"
};

// ============================================================
// SLEEP
// ============================================================

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ============================================================
// DOWNLOAD PLAYLIST WITH RETRIES
// ============================================================

async function downloadPlaylist() {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      console.log(
        `Downloading LG playlist (${attempt}/${MAX_RETRIES})...`
      );

      const response = await axios.get(SOURCE_URL, {
        headers: HEADERS,
        timeout: REQUEST_TIMEOUT,
        responseType: "text",
        maxRedirects: 10,
        validateStatus: status => status === 200
      });

      const content = response.data;

      if (
        typeof content !== "string" ||
        !content.trim().startsWith("#EXTM3U")
      ) {
        throw new Error("Invalid M3U playlist received.");
      }

      console.log("Playlist downloaded successfully.");

      return content;

    } catch (error) {
      console.error(
        `Download failed: ${error.message}`
      );

      if (attempt === MAX_RETRIES) {
        throw new Error(
          "Unable to download LG playlist after all retries."
        );
      }

      const delay = RETRY_DELAY * attempt;

      console.log(`Retrying in ${delay / 1000} seconds...`);

      await sleep(delay);
    }
  }
}

// ============================================================
// CLEAN LG STREAM URLS
// ============================================================

function cleanPlaylist(content) {
  const lines = content.split(/\r?\n/);

  let totalUrls = 0;
  let modifiedUrls = 0;

  const output = lines.map(line => {
    const trimmed = line.trim();

    // Process HTTP/HTTPS stream URLs only.
    if (!/^https?:\/\//i.test(trimmed)) {
      return line;
    }

    totalUrls++;

    // Remove everything after .m3u8
    const cleaned = trimmed.replace(
      /(\.m3u8).*$/i,
      "$1"
    );

    if (cleaned !== trimmed) {
      modifiedUrls++;
    }

    return cleaned;
  });

  const result = output.join("\n").trim() + "\n";

  return {
    content: result,
    totalUrls,
    modifiedUrls
  };
}

// ============================================================
// VALIDATE PLAYLIST
// ============================================================

function validatePlaylist(content) {
  if (!content.startsWith("#EXTM3U")) {
    throw new Error("Output playlist is invalid.");
  }

  const urls = content
    .split(/\r?\n/)
    .filter(line => /^https?:\/\//i.test(line.trim()));

  if (urls.length === 0) {
    throw new Error("No stream URLs found in playlist.");
  }

  return urls.length;
}

// ============================================================
// SAVE PLAYLIST ATOMICALLY
// ============================================================

function savePlaylist(content) {
  fs.mkdirSync(
    path.dirname(OUTPUT_FILE),
    { recursive: true }
  );

  const temporaryFile = `${OUTPUT_FILE}.tmp`;

  try {
    fs.writeFileSync(
      temporaryFile,
      content,
      "utf8"
    );

    fs.renameSync(
      temporaryFile,
      OUTPUT_FILE
    );

  } catch (error) {
    try {
      fs.unlinkSync(temporaryFile);
    } catch {
      // Ignore temporary file cleanup errors.
    }

    throw error;
  }
}

// ============================================================
// MAIN
// ============================================================

async function main() {
  const startedAt = Date.now();

  console.log("================================================");
  console.log("             LG TV PLAYLIST GENERATOR");
  console.log("================================================");

  console.log(`Source: ${SOURCE_URL}`);
  console.log(`Output: ${OUTPUT_FILE}`);

  // 1. Download
  const originalPlaylist = await downloadPlaylist();

  // 2. Process
  console.log("\nProcessing playlist...");

  const {
    content,
    totalUrls,
    modifiedUrls
  } = cleanPlaylist(originalPlaylist);

  // 3. Validate
  const channelCount = validatePlaylist(content);

  // 4. Save
  savePlaylist(content);

  // 5. Summary
  console.log("\n================================================");
  console.log("                 COMPLETED");
  console.log("================================================");

  console.log(`Total stream URLs: ${totalUrls}`);
  console.log(`URLs cleaned: ${modifiedUrls}`);
  console.log(`Output streams: ${channelCount}`);

  console.log(`Output file: ${OUTPUT_FILE}`);

  console.log(
    `Execution time: ${((Date.now() - startedAt) / 1000).toFixed(2)} seconds`
  );

  console.log("================================================");
}

// ============================================================
// EXECUTION
// ============================================================

main().catch(error => {
  console.error("\nLG playlist generation failed:");
  console.error(error.message);

  process.exitCode = 1;
});
