const express = require("express");
const archiver = require("archiver");
const cheerio = require("cheerio");
const { chromium: playwright } = require("playwright-core");
const dns = require("node:dns").promises;
const net = require("node:net");
const ipaddr = require("ipaddr.js");
const crypto = require("node:crypto");
const path = require("node:path");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");

const app = express();
const progressClients = new Map();
function sendProgress(id, data) {
  if (!id) return;
  const clients = progressClients.get(id);
  if (clients) for (const client of clients) client.write("data: " + JSON.stringify(data) + "\n\n");
}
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

app.get("/api/progress/:id", (req, res) => {
  const id = req.params.id;
  if (!/^[a-zA-Z0-9-]{8,80}$/.test(id)) return res.sendStatus(400);
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  res.flushHeaders();
  if (!progressClients.has(id)) progressClients.set(id, new Set());
  progressClients.get(id).add(res);
  res.write("data: " + JSON.stringify({ stage: "connected" }) + "\n\n");
  res.on("close", () => { const set = progressClients.get(id); if (set) { set.delete(res); if (!set.size) progressClients.delete(id); } });
});

app.post("/api/download", async (req, res) => {
  const progressId = String(req.body?.progressId || "");
  const reportProgress = data => sendProgress(progressId, data);
  let target;
  try { target = await validatePublicUrl(String(req.body?.url || "")); }
  catch (error) { return res.status(400).json({ error: error.message }); }

  reportProgress({ stage: "starting" });
  let browser;
  const assets = new Map();
  let totalBytes = 0;
  let truncated = false;
  const failed = [];
  try {
    const browserWSEndpoint = process.env.BROWSER_WS_ENDPOINT;
    if (!browserWSEndpoint) {
      throw new Error(
        "Falta configurar BROWSER_WS_ENDPOINT. Este servidor necesita conectarse a un navegador Chromium remoto; Enzonic no permite ejecutar Chromium localmente."
      );
    }
    if (!/^wss?:\\/\\//i.test(browserWSEndpoint)) {
      throw new Error("BROWSER_WS_ENDPOINT debe ser una dirección WebSocket ws:// o wss://.");
    }

    // Chromium se ejecuta en un proveedor remoto; Enzonic solo mantiene la conexión.
    try {
      browser = await playwright.connectOverCDP(browserWSEndpoint, { timeout: 30000 });
    } catch (connectionError) {
      const message = connectionError.message || String(connectionError);
      if (/Unexpected server response:\\s*503|HTTP\\s*503|status code 503/i.test(message)) {
        throw new Error(
          "Browserless ha rechazado temporalmente la conexión (HTTP 503). Comprueba el estado y los límites de tu cuenta en Browserless y que BROWSER_WS_ENDPOINT use el endpoint regional correcto. Detalle: " + message
        );
      }
      throw new Error("No se pudo conectar con Browserless: " + message);
    }

    // Browserless CDP ya proporciona un contexto predeterminado.
    // Reutilizarlo evita intentar crear un contexto aislado no soportado por el servicio.
    const contexts = browser.contexts();
    const context = contexts[0];
    if (!context) {
      throw new Error("Browserless conectó, pero no proporcionó un contexto de navegador disponible.");
    }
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
          reportProgress({ stage: "capturing", file: { path: assetPath(url, type), name: new URL(url).pathname.split("/").pop() || new URL(url).hostname, bytes: body.length }, files: assets.size, bytes: totalBytes });
        }
      } catch {}
    });

    reportProgress({ stage: "loading" });
    await page.goto(target, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT });
    reportProgress({ stage: "capturing" });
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

    reportProgress({ stage: "packaging", files: assets.size, bytes: totalBytes });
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

    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "web-downloader-"));
    const zipPath = path.join(tempDir, "web-capture.zip");
    try {
      const output = fs.createWriteStream(zipPath);
      const outputDone = new Promise((resolve, reject) => { output.on("close", resolve); output.on("error", reject); });
      const zip = archiver("zip", { zlib: { level: 6 } });
      zip.on("error", error => output.destroy(error));
      zip.pipe(output);
      zip.append($.html(), { name: "site/index.html" });
      for (const asset of assets.values()) zip.append(asset.body, { name: "site/" + asset.path });
      zip.append(JSON.stringify(report, null, 2), { name: "DOWNLOAD-REPORT.json" });
      await zip.finalize();
      await outputDone;
      const stat = await fsp.stat(zipPath);
      reportProgress({ stage: "ready", files: assets.size + 1, bytes: totalBytes, zipBytes: stat.size });
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Length", String(stat.size));
      res.setHeader("Content-Disposition", 'attachment; filename="web-capture.zip"');
      const input = fs.createReadStream(zipPath);
      let sent = 0;
      input.on("data", chunk => { sent += chunk.length; reportProgress({ stage: "transferring", sent, zipBytes: stat.size }); });
      input.pipe(res);
      await new Promise(resolve => input.on("close", resolve));
      reportProgress({ stage: "done", sent: stat.size, zipBytes: stat.size });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  } catch (error) {
    reportProgress({ stage: "error", message: error.message || "Capture error" });
    if (!res.headersSent) res.status(500).json({ error: "No se pudo capturar la página. " + (error.message || "") });
    else res.end();
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("Web Downloader listening on port " + PORT);
});
