#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

const PLAYLIST_URL =
  process.env.SAMSUNG_PLAYLIST_URL?.trim();

if (
  !PLAYLIST_URL ||
  !/^https?:\/\//i.test(PLAYLIST_URL)
) {
  throw new Error(
    "SAMSUNG_PLAYLIST_URL secret is missing or invalid."
  );
}

const OUTPUT_FILE = path.join(
  BASE_DIR,
  "playlist",
  "samsung.m3u"
);

const EPG_URL =
  "https://i.mjh.nz/SamsungTVPlus/in.xml.gz";

const MAX_REDIRECTS = 10;
const CONCURRENCY = 5;
const REQUEST_TIMEOUT = 20000;

// ==================================================
// USER AGENTS
// ==================================================

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

const VLC_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

const VLC_USER_AGENT_LINE =
  `#EXTVLCOPT:http-user-agent=${VLC_USER_AGENT}`;

const HEADERS = {
  "User-Agent": USER_AGENT,
  "Accept": "*/*"
};

// ==================================================
// DOMAIN HELPERS
// ==================================================

function isSamsungDomain(hostname) {
  return hostname === "sis-global.prod.samsungtv.plus";
}

function isJmp2Domain(hostname) {
  const normalized = hostname.toLowerCase();

  return (
    normalized === "jmp2.uk" ||
    normalized.endsWith(".jmp2.uk")
  );
}

function isJmp2Url(url) {
  try {
    return isJmp2Domain(new URL(url).hostname);
  } catch {
    return false;
  }
}

function isCloudFront(hostname) {
  return (
    hostname === "cloudfront.net" ||
    hostname.endsWith(".cloudfront.net")
  );
}

function isAkamai(hostname) {
  return (
    hostname === "akamaized.net" ||
    hostname.endsWith(".akamaized.net")
  );
}

function isAmagi(hostname) {
  return (
    hostname === "amagi.tv" ||
    hostname.endsWith(".amagi.tv")
  );
}

// ==================================================
// NORMALIZE FINAL CDN URL
// ==================================================

function normalizeFinalUrl(url) {
  const parsed = new URL(url);
  const hostname = parsed.hostname.toLowerCase();

  // --------------------------------------------------
  // SAMSUNG INTERMEDIATE URL
  // REMOVE ALL QUERY PARAMETERS
  // --------------------------------------------------

  if (isSamsungDomain(hostname)) {
    parsed.search = "";
    return parsed.href;
  }

  // --------------------------------------------------
  // AMAGI
  // REMOVE ALL QUERY PARAMETERS
  // --------------------------------------------------

  if (isAmagi(hostname)) {
    parsed.search = "";
    return parsed.href;
  }

  // --------------------------------------------------
  // AKAMAI
  // REMOVE ALL QUERY PARAMETERS
  // --------------------------------------------------

  if (isAkamai(hostname)) {
    parsed.search = "";
    return parsed.href;
  }

  // --------------------------------------------------
  // CLOUDFRONT
  // --------------------------------------------------

  if (isCloudFront(hostname)) {
    const queryParts = parsed.search
      .slice(1)
      .split("&")
      .filter(Boolean);

    // ------------------------------------------------
    // XUMO CLOUDFRONT
    // KEEP ONLY TESTED PARAMETERS
    // ------------------------------------------------

    const xumoParameters = new Set([
      "includeAssetTags",
      "ads.xumo_channelId",
      "ads.xumo_streamId",
      "ads.channelId",
      "ads.caid"
    ]);

    const hasXumoParameters = queryParts.some(
      (part) => {
        const key = part.split("=")[0];

        try {
          return xumoParameters.has(
            decodeURIComponent(key)
          );
        } catch {
          return xumoParameters.has(key);
        }
      }
    );

    if (hasXumoParameters) {
      const filtered = queryParts.filter(
        (part) => {
          const key = part.split("=")[0];

          try {
            return xumoParameters.has(
              decodeURIComponent(key)
            );
          } catch {
            return xumoParameters.has(key);
          }
        }
      );

      parsed.search = filtered.length
        ? `?${filtered.join("&")}`
        : "";

      return parsed.href;
    }

    // ------------------------------------------------
    // DIVYA CLOUDFRONT
    // KEEP QUERY UP TO REQUIRED MARKER
    // ------------------------------------------------

    const markerStart = "ads.ads_cdn=cf";
    const markerEnd = "ads.cdn=cf";

    const startIndex = queryParts.findIndex(
      (part) => part === markerStart
    );

    if (startIndex !== -1) {
      const endIndex = queryParts.findIndex(
        (part, index) =>
          index > startIndex &&
          part === markerEnd
      );

      if (endIndex !== -1) {
        parsed.search =
          "?" +
          queryParts.slice(0, endIndex + 1).join("&");

        return parsed.href;
      }
    }

    // ------------------------------------------------
    // OTHER CLOUDFRONT
    // PRESERVE COMPLETE QUERY
    // ------------------------------------------------

    return parsed.href;
  }

  // --------------------------------------------------
  // ALL OTHER DOMAINS
  // PRESERVE COMPLETE QUERY
  // --------------------------------------------------

  return parsed.href;
}

// ==================================================
// FETCH PLAYLIST
// ==================================================

async function fetchPlaylist() {
  console.log("Fetching Samsung TV Plus playlist...");

  const response = await fetch(PLAYLIST_URL, {
    method: "GET",
    headers: HEADERS,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT)
  });

  if (!response.ok) {
    throw new Error(
      `Playlist fetch failed: HTTP ${response.status}`
    );
  }

  return await response.text();
}

// ==================================================
// CHECK CDN DESTINATION
// ==================================================

async function checkDestination(url) {
  console.log(
    `    Checking destination: ${url}`
  );

  const response = await fetch(url, {
    method: "GET",
    redirect: "manual",
    headers: HEADERS,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT)
  });

  const status = response.status;

  await response.body?.cancel();

  if (!response.ok) {
    throw new Error(
      `Destination failed: HTTP ${status}`
    );
  }

  console.log(
    `    Destination responded: HTTP ${status}`
  );

  return true;
}

// ==================================================
// REDIRECT RESOLVER
// ==================================================

async function extractFinalUrl(originalUrl) {
  let currentUrl = originalUrl;

  // Samsung URL is retained only as a fallback.
  let samsungFallbackUrl = null;

  // Last non-Samsung 302 destination.
  let fallback302Url = null;

  for (let i = 0; i < MAX_REDIRECTS; i++) {
    const requestUrl = new URL(currentUrl);

    // --------------------------------------------------
    // SAMSUNG INTERMEDIATE URL
    // REMOVE QUERY BEFORE REQUEST
    // --------------------------------------------------

    if (isSamsungDomain(requestUrl.hostname)) {
      requestUrl.search = "";
    }

    console.log(
      `    Request ${i + 1}: ${requestUrl.href}`
    );

    let response;

    try {
      response = await fetch(requestUrl.href, {
        method: "GET",
        redirect: "manual",
        headers: HEADERS,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT)
      });
    } catch (error) {
      console.log(
        `    Request error: ${error.message}`
      );

      // Try the last known non-Samsung 302 destination.
      if (fallback302Url) {
        try {
          await checkDestination(fallback302Url);

          return normalizeFinalUrl(fallback302Url);
        } catch {
          console.log(
            "    Saved 302 destination unavailable."
          );
        }
      }

      // Samsung fallback is used only if no other CDN works.
      if (samsungFallbackUrl) {
        return samsungFallbackUrl;
      }

      throw error;
    }

    const status = response.status;
    const location = response.headers.get("location");

    await response.body?.cancel();

    // ==================================================
    // HTTP 302 / 307
    // ==================================================

    if (status === 302 || status === 307) {
      if (!location) {
        console.log(
          `    HTTP ${status}: Location header missing`
        );

        break;
      }

      const redirectUrl = new URL(
        location,
        requestUrl.href
      );

      const redirectHost =
        redirectUrl.hostname.toLowerCase();

      console.log(
        `    HTTP ${status}: ${redirectUrl.href}`
      );

      // --------------------------------------------------
      // SAMSUNG REDIRECT
      // SAVE AS FALLBACK, BUT CONTINUE RESOLVING
      // --------------------------------------------------

      if (isSamsungDomain(redirectHost)) {
        redirectUrl.search = "";

        samsungFallbackUrl = redirectUrl.href;

        console.log(
          "    Samsung URL saved as fallback."
        );

        console.log(
          `    Samsung fallback: ${samsungFallbackUrl}`
        );
      } else {
        // --------------------------------------------------
        // NON-SAMSUNG REDIRECT
        // --------------------------------------------------

        if (status === 302) {
          fallback302Url = redirectUrl.href;
        }

        console.log(
          `    Following HTTP ${status}: ${redirectUrl.href}`
        );
      }

      currentUrl = redirectUrl.href;

      continue;
    }

    // ==================================================
    // SUCCESSFUL RESPONSE
    // ==================================================

    if (response.ok) {
      // --------------------------------------------------
      // SAMSUNG SUCCESS
      // KEEP ONLY AS FALLBACK
      // --------------------------------------------------

      if (isSamsungDomain(requestUrl.hostname)) {
        samsungFallbackUrl = normalizeFinalUrl(
          requestUrl.href
        );

        console.log(
          "    Samsung endpoint reached. Keeping as fallback."
        );

        break;
      }

      // --------------------------------------------------
      // ACTUAL CDN FOUND
      // --------------------------------------------------

      const finalUrl = normalizeFinalUrl(
        requestUrl.href
      );

      console.log(
        `    Final CDN URL: ${finalUrl}`
      );

      return finalUrl;
    }

    // ==================================================
    // FAILED RESPONSE
    // ==================================================

    console.log(
      `    HTTP ${status}`
    );

    break;
  }

  // ==================================================
  // MAXIMUM REDIRECTS / FAILED RESOLUTION
  // ==================================================

  // Try last non-Samsung 302 URL first.
  if (fallback302Url) {
    try {
      await checkDestination(fallback302Url);

      const finalUrl = normalizeFinalUrl(
        fallback302Url
      );

      if (!isSamsungDomain(new URL(finalUrl).hostname)) {
        console.log(
          `    Using saved 302 CDN fallback: ${finalUrl}`
        );

        return finalUrl;
      }
    } catch (error) {
      console.log(
        `    Saved 302 fallback failed: ${error.message}`
      );
    }
  }

  // Samsung is allowed only when no other CDN is available.
  if (samsungFallbackUrl) {
    console.log(
      `    Using Samsung fallback: ${samsungFallbackUrl}`
    );

    return samsungFallbackUrl;
  }

  throw new Error(
    "Unable to resolve a valid CDN URL"
  );
}

// ==================================================
// EXTRACT CHANNELS
// ==================================================

function extractChannels(content) {
  const lines = content.split(/\r?\n/);
  const channels = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    if (!line.startsWith("#EXTINF:")) {
      continue;
    }

    let urlIndex = i + 1;

    while (
      urlIndex < lines.length &&
      (
        !lines[urlIndex].trim() ||
        lines[urlIndex].trim().startsWith("#")
      )
    ) {
      urlIndex++;
    }

    if (urlIndex >= lines.length) {
      continue;
    }

    const url = lines[urlIndex].trim();

    if (!/^https?:\/\//i.test(url)) {
      continue;
    }

    channels.push({
      extinfIndex: i,
      urlIndex,
      originalUrl: url,
      name: line.split(",").pop()?.trim() || "Unknown",
      remove: false
    });
  }

  return {
    lines,
    channels
  };
}

// ==================================================
// PROCESS CHANNELS
// ==================================================

async function processChannels(lines, channels) {
  let completed = 0;
  let successful = 0;
  let failed = 0;
  let removed = 0;

  console.log(
    `Total channels found: ${channels.length}`
  );

  console.log(
    "Starting URL resolution...\n"
  );

  for (
    let i = 0;
    i < channels.length;
    i += CONCURRENCY
  ) {
    const batch = channels.slice(
      i,
      i + CONCURRENCY
    );

    await Promise.all(
      batch.map(async (channel) => {
        try {
          // Resolve the original jmp2.uk URL.
          const finalUrl = await extractFinalUrl(
            channel.originalUrl
          );

          // Store the processed URL.
          lines[channel.urlIndex] = finalUrl;

          successful++;

          // --------------------------------------------------
          // EXCLUDE ONLY IF FINAL URL IS STILL JMP2.UK
          // --------------------------------------------------

          if (isJmp2Url(finalUrl)) {
            channel.remove = true;
            removed++;

            console.log(
              `[REMOVED] ${channel.name}`
            );

            console.log(
              `  Final URL still uses jmp2.uk: ${finalUrl}`
            );

            return;
          }

          console.log(
            `[SUCCESS] ${channel.name}`
          );

          console.log(
            `  ${finalUrl}`
          );

        } catch (error) {
          failed++;

          // --------------------------------------------------
          // FAILED RESOLUTION
          // CHECK THE URL THAT WOULD OTHERWISE BE RETAINED
          // --------------------------------------------------

          const retainedUrl =
            lines[channel.urlIndex] || channel.originalUrl;

          if (isJmp2Url(retainedUrl)) {
            channel.remove = true;
            removed++;

            console.log(
              `[REMOVED] ${channel.name}`
            );

            console.log(
              `  Resolution failed and URL remains jmp2.uk`
            );

            console.log(
              `  ${retainedUrl}`
            );
          } else {
            // Preserve original behavior for other failed URLs.
            console.log(
              `[FAILED] ${channel.name}`
            );

            console.log(
              `  ${error.message}`
            );
          }
        } finally {
          completed++;

          console.log(
            `[${completed}/${channels.length}] Completed`
          );
        }
      })
    );
  }

  return {
    total: channels.length,
    successful,
    failed,
    removed
  };
}

// ==================================================
// FORMAT OUTPUT PLAYLIST
// ==================================================

function formatPlaylist(lines, channels) {
  const output = [
    `#EXTM3U x-tvg-url="${EPG_URL}"`,
    ""
  ];

  for (const channel of channels) {

    // --------------------------------------------------
    // SAFETY CHECK
    // NEVER WRITE JMP2.UK CHANNELS
    // --------------------------------------------------

    const finalUrl = lines[channel.urlIndex];

    if (
      channel.remove ||
      isJmp2Url(finalUrl)
    ) {
      continue;
    }

    let extinf = lines[channel.extinfIndex];

    // --------------------------------------------------
    // REMOVE TVG-CHNO ATTRIBUTE
    // --------------------------------------------------

    extinf = extinf.replace(
      /\s+tvg-chno="[^"]*"/gi,
      ""
    );

    // --------------------------------------------------
    // REMOVE CHANNEL NUMBER FROM DISPLAY NAME
    // --------------------------------------------------

    const commaIndex = extinf.lastIndexOf(",");

    if (commaIndex !== -1) {
      const attributes = extinf.slice(
        0,
        commaIndex
      );

      let channelName = extinf
        .slice(commaIndex + 1)
        .trim();

      channelName = channelName.replace(
        /^\d+\.\s*/,
        ""
      );

      extinf =
        `${attributes},${channelName}`;
    }

    // --------------------------------------------------
    // ADD CHANNEL INFORMATION
    // --------------------------------------------------

    output.push(extinf);

    // VLC User-Agent
    output.push(VLC_USER_AGENT_LINE);

    // Resolved channel URL
    output.push(finalUrl);

    // Blank line between channels
    output.push("");
  }

  return output.join("\n").trimEnd() + "\n";
}

// ==================================================
// SAVE PLAYLIST
// ==================================================

function savePlaylist(content) {
  fs.mkdirSync(path.dirname(OUTPUT_FILE), {
    recursive: true
  });

  fs.writeFileSync(
    OUTPUT_FILE,
    content,
    "utf8"
  );

  console.log(
    `\nPlaylist saved: ${path.relative(BASE_DIR, OUTPUT_FILE)}`
  );
}

// ==================================================
// MAIN
// ==================================================

async function main() {
  const startTime = Date.now();

  console.log("================================");
  console.log("SAMSUNG TV PLUS PLAYLIST GENERATOR");
  console.log("================================");

  console.log(`Base directory : ${BASE_DIR}`);
  console.log(`Timezone       : ${TIMEZONE}`);
  console.log(`Output         : ${path.relative(BASE_DIR, OUTPUT_FILE)}`);

  try {
    const playlist = await fetchPlaylist();

    const {
      lines,
      channels
    } = extractChannels(playlist);

    if (channels.length === 0) {
      throw new Error(
        "No channels found in playlist"
      );
    }

    // Resolve channel URLs.
    const summary = await processChannels(
      lines,
      channels
    );

    // Format final playlist.
    const outputContent = formatPlaylist(
      lines,
      channels
    );

    // Save output.
    savePlaylist(outputContent);

    // --------------------------------------------------
    // SUMMARY
    // --------------------------------------------------

    const duration = (
      (Date.now() - startTime) / 1000
    ).toFixed(2);

    console.log("\n================================");
    console.log("SAMSUNG TV PLUS RESOLVER SUMMARY");
    console.log("================================");

    console.log(
      `Total channels : ${summary.total}`
    );

    console.log(
      `Successful     : ${summary.successful}`
    );

    console.log(
      `Failed         : ${summary.failed}`
    );

    console.log(
      `Removed        : ${summary.removed}`
    );

    console.log(
      `Kept           : ${summary.total - summary.removed}`
    );

    console.log(
      `Output         : ${path.relative(BASE_DIR, OUTPUT_FILE)}`
    );

    console.log(
      `Duration       : ${duration}s`
    );

    console.log("================================");

  } catch (error) {
    console.error(
      "\nFATAL ERROR:",
      error.stack || error.message
    );

    process.exitCode = 1;
  }
}

// ==================================================
// APPLICATION ENTRY POINT
// ==================================================

main();