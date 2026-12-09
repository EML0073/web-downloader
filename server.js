process.env.PLAYWRIGHT_BROWSERS_PATH = "0";

const express = require("express");
const archiver = require("archiver");
const cheerio = require("cheerio");
const { chromium } = require("playwright");
const dns = require("node:dns").promises;
const net = require("node:net");
const ipaddr = require("ipaddr.js");
const crypto = require("node:crypto");
const path = require("node:path");

const app = express();
app.use(express.json({ limit: "16kb" }));
app.use(express.static(path.join(__dirname, "public")));

const PORT = Number(process.env.PORT || 3000);
const MAX_FILES = 350;
const MAX_TOTAL_BYTES = 80 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const NAVIGATION_TIMEOUT = 45000;

function isPublicAddress(address) {
  try {
    const parsed = ipaddr.parse(address);
    return parsed.range() === "unicast";
  } catch {
    return false;
  }
}

async function validatePublicUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("Introduce una URL válida."); }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Solo se admiten direcciones HTTP y HTTPS.");
  if (url.username || url.password) throw new Error("No se admiten credenciales dentro de la URL.");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("No se permiten direcciones privadas o locales.");
  }
  if (net.isIP(host)) {
    if (!isPublicAddress(host)) throw new Error("No se permiten direcciones IP privadas.");
  } else {
    let records;
    try { records = await dns.lookup(host, { all: true, verbatim: true }); }
    catch { throw new Error("No se ha podido resolver el dominio."); }
    if (!records.length || records.some(record => !isPublicAddress(record.address))) {
      throw new Error("El dominio resuelve a una dirección no pública y se ha bloqueado por seguridad.");
    }
  }
  return url.href;
}

function safeExtension(url, contentType) {
  try {
    const ext = path.extname(new URL(url).pathname).slice(0, 10);
    if (/^\.[a-z0-9]{1,8}$/i.test(ext)) return ext.toLowerCase();
  } catch {}
  const mime = (contentType || "").split(";")[0].trim().toLowerCase();
  const map = {
    "text/css": ".css", "application/javascript": ".js", "text/javascript": ".js",
    "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif",
    "image/svg+xml": ".svg", "image/x-icon": ".ico", "font/woff": ".woff",
    "font/woff2": ".woff2", "application/font-woff": ".woff", "application/json": ".json",
    "audio/mpeg": ".mp3", "video/mp4": ".mp4"
  };
  return map[mime] || ".bin";
}

function assetPath(url, contentType) {
  const parsed = new URL(url);
  const digest = crypto.createHash("sha256").update(url).digest("hex").slice(0, 20);
  return "assets/" + parsed.hostname.replace(/[^a-z0-9.-]/gi, "_") + "/" + digest + safeExtension(url, contentType);
}

function rewriteCss(css, baseUrl, paths) {
  return css.replace(/url\(\s*(["']?)(.*?)\1\s*\)/gi, (whole, quote, raw) => {
    const value = raw.trim();
    if (!value || value.startsWith("data:") || value.startsWith("#")) return whole;
    try {
      const absolute = new URL(value, baseUrl).href;
      return paths.has(absolute) ? "url(" + quote + paths.get(absolute) + quote + ")" : whole;
    } catch { return whole; }
  });
}

function rewriteSrcset(value, baseUrl, paths) {
  return value.split(",").map(part => {
    const bits = part.trim().split(/\s+/);
    try {
      const absolute = new URL(bits[0], baseUrl).href;
      if (paths.has(absolute)) bits[0] = paths.get(absolute);
    } catch {}
    return bits.join(" ");
  }).join(", ");
}

app.get("/health", (_req, res) => res.json({ ok: true, service: "web-downloader" }));

app.post("/api/download", async (req, res) => {
  let target;
  try { target = await validatePublicUrl(String(req.body?.url || "")); }
  catch (error) { return res.status(400).json({ error: error.message }); }

  let browser;
  const assets = new Map();
  let totalBytes = 0;
  let truncated = false;
  const failed = [];
  try {
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    const context = await browser.newContext({ ignoreHTTPSErrors: false });
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT);

    await page.route("**/*", async route => {
      const requestUrl = route.request().url();
      if (!requestUrl.startsWith("http://") && !requestUrl.startsWith("https://")) return route.continue();
      try { await validatePublicUrl(requestUrl); await route.continue(); }
      catch { failed.push({ url: requestUrl, reason: "blocked-private-or-invalid-url" }); await route.abort("blockedbyclient"); }
    });

    page.on("requestfailed", request => {
      if (failed.length < 100) failed.push({ url: request.url(), reason: request.failure()?.errorText || "request-failed" });
    });

    page.on("response", async response => {
      if (assets.size >= MAX_FILES || totalBytes >= MAX_TOTAL_BYTES) { truncated = true; return; }
      const url = response.url();
      if (!url.startsWith("http://") && !url.startsWith("https://")) return;
      const request = response.request();
      if (request.method() !== "GET" || response.status() >= 400) return;
      const type = response.headers()["content-type"] || "";
      if (/text\/html/i.test(type) || /event-stream/i.test(type)) return;
      try {
        const body = await response.body();
        if (!body.length || body.length > MAX_FILE_BYTES || totalBytes + body.length > MAX_TOTAL_BYTES) { truncated = true; return; }
        if (!assets.has(url)) {
          assets.set(url, { path: assetPath(url, type), body, type, url });
          totalBytes += body.length;
        }
      } catch {}
    });

    await page.goto(target, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT });
    await page.waitForTimeout(1800);
    for (let i = 0; i < 7; i++) {
      await page.evaluate(() => window.scrollBy(0, Math.max(window.innerHeight, 700)));
      await page.waitForTimeout(350);
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(500);
    const html = await page.content();
    const finalUrl = page.url();
    const paths = new Map([...assets.entries()].map(([url, asset]) => [url, asset.path]));
    const $ = cheerio.load(html, { decodeEntities: false });

    $("*").each((_i, element) => {
      for (const attr of ["src", "href", "poster", "data-src", "data-original"]) {
        const value = $(element).attr(attr);
        if (!value || value.startsWith("data:") || value.startsWith("javascript:")) continue;
        try {
          const absolute = new URL(value, finalUrl).href;
          if (paths.has(absolute)) $(element).attr(attr, paths.get(absolute));
        } catch {}
      }
      const srcset = $(element).attr("srcset");
      if (srcset) $(element).attr("srcset", rewriteSrcset(srcset, finalUrl, paths));
      const style = $(element).attr("style");
      if (style) $(element).attr("style", rewriteCss(style, finalUrl, paths));
    });

    for (const asset of assets.values()) {
      if (/text\/css/i.test(asset.type)) {
        asset.body = Buffer.from(rewriteCss(asset.body.toString("utf8"), asset.url, paths));
      }
    }

    $("base").remove();
    $("head").prepend('<meta name="downloaded-from" content="' + finalUrl.replace(/&/g, "&amp;").replace(/"/g, "&quot;") + '">');

    const report = {
      requestedUrl: target,
      finalUrl,
      capturedAt: new Date().toISOString(),
      assetCount: assets.size,
      assetBytes: totalBytes,
      truncated,
      failedRequests: failed.slice(0, 100),
      limitations: ["Los iframes y documentos HTML secundarios no se empaquetan como páginas independientes.", "Las llamadas POST, APIs, contenido generado en canvas/WebGL, DRM y recursos protegidos pueden no funcionar sin conexión.", "Las referencias a recursos que el navegador no pudo obtener permanecen como enlaces originales."]
    };

    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", 'attachment; filename="web-capture.zip"');
    const zip = archiver("zip", { zlib: { level: 6 } });
    zip.on("error", error => { if (!res.headersSent) res.status(500); res.end(); });
    zip.pipe(res);
    zip.append($.html(), { name: "site/index.html" });
    for (const asset of assets.values()) zip.append(asset.body, { name: "site/" + asset.path });
    zip.append(JSON.stringify(report, null, 2), { name: "DOWNLOAD-REPORT.json" });
    await zip.finalize();
  } catch (error) {
    if (!res.headersSent) res.status(500).json({ error: "No se pudo capturar la página. " + (error.message || "") });
    else res.end();
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("Web Downloader listening on port " + PORT);
});
