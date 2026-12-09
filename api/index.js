/**
 * LINCE TV WEB — Proxy portable (Deno Deploy / cualquier runtime con fetch global)
 * ================================================================================
 * POR QUÉ EXISTE ESTE ARCHIVO
 * ---------------------------
 * El proxy original vive en Cloudflare Workers (lince-proxy), pero ese Worker NO
 * puede descargar los streams de red4tv: el proveedor redirige cada .m3u8 a un
 * servidor de video en una IP con puerto 8780 (http://121.91.235.58:8780/...) y
 * desde dentro de la red de Cloudflare esa petición falla (403 "error code:
 * 1003" o se queda colgada). Desde cualquier conexión normal (curl, navegador,
 * otro hosting) ese mismo video baja bien. Por eso el proxy de STREAMS tiene
 * que correr FUERA de Cloudflare. Este archivo es el mismo proxy, adaptado
 * para Deno Deploy (o cualquier runtime con fetch/Request/Response estándar):
 * no usa service bindings; lee la config del panel por HTTPS directo.
 *
 * QUÉ HACE (rutas) — igual que lince-proxy
 * ----------------------------------------
 *  GET /api/config   -> lista de servidores SIN URL ({slot,id,name,enabled})
 *  GET /api/xtream?server=ID&username=U&password=P&action=...
 *                    -> player_api.php del proveedor, devuelve el JSON tal cual
 *  GET /api/stream?server=ID&path=live/U/P/123.m3u8[&base=ORIGEN]
 *                    -> video del proveedor; si es .m3u8 reescribe las URL
 *                       para que los segmentos pasen por este proxy.
 *
 * DIFERENCIA CLAVE RESPECTO AL WORKER DE CLOUDFLARE
 * -------------------------------------------------
 * Muchos proveedores (red4tv) responden al .m3u8 con un 302 hacia OTRO host
 * (IP:puerto con token). Este proxy:
 *   1. Usa la URL FINAL tras los redirects (res.url) como base para resolver
 *      los segmentos, no la URL original.
 *   2. Si un segmento vive en otro origen distinto al del panel, lo marca
 *      con &base=<origen> para que /api/stream lo pida a ese origen y no al
 *      del panel (la ruta sola no basta: /h/<token>/... no existe en el panel).
 *
 * DESPLIEGUE (Deno Deploy)
 * -------------------------
 *  1. Sube este archivo a un repo de GitHub (p. ej. lince-tv-proxy).
 *  2. En dash.deno.com crea un proyecto desde ese repo (o sube el archivo
 *     directo como playground). Deno Deploy te da una URL https://....deno.dev
 *  3. Esa URL es la nueva "URL base del proxy" en el reproductor web.
 * No hay secretos ni variables que configurar.
 */

const CONFIG_URL = "https://lince-servidores.edwinjesusmaderamorales.workers.dev/api/config";
const ALLOWED_ORIGIN = "*";

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Range",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
  };
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders() },
  });
}

function errorResponse(message, status = 400) {
  return jsonResponse({ error: message }, status);
}

// Caché en memoria de la config del panel (90 s). Sin esto, CADA petición de
// video esperaba primero la lectura completa de la config (~0,5-1 s medidos)
// antes de pedir el stream al proveedor. Con caché, solo la primera petición
// de cada ventana paga esa lectura; un cambio en el panel se refleja en
// máximo 90 segundos. Las peticiones simultáneas comparten una sola lectura.
const CONFIG_CACHE_MS = 90 * 1000;
let configCache = null; // { at: number, data: object }
let configInFlight = null;

async function fetchConfig() {
  const now = Date.now();
  if (configCache && now - configCache.at < CONFIG_CACHE_MS) {
    return configCache.data;
  }
  if (configInFlight) return configInFlight;
  configInFlight = (async () => {
    try {
      const res = await fetch(CONFIG_URL, { headers: { Accept: "application/json" } });
      if (!res.ok) throw new Error("No se pudo leer la config del panel (HTTP " + res.status + ")");
      const data = await res.json();
      configCache = { at: Date.now(), data };
      return data;
    } catch (err) {
      // Si el panel falla pero hay una copia anterior, usarla antes que
      // tumbar el video: la config cambia rara vez.
      if (configCache) return configCache.data;
      throw err;
    } finally {
      configInFlight = null;
    }
  })();
  return configInFlight;
}

function findServer(config, id) {
  if (!config || !Array.isArray(config.servers)) return null;
  return config.servers.find((s) => String(s.id) === String(id) && s.enabled !== false) || null;
}

function joinUrl(base, path) {
  return base.replace(/\/+$/, "") + "/" + String(path).replace(/^\/+/, "");
}

function proxiedStreamUrl(absoluteUrl, serverId, selfOrigin, serverOrigin) {
  const u = new URL(absoluteUrl);
  const path = (u.pathname + u.search).replace(/^\/+/, "");
  let out =
    selfOrigin +
    "/api/stream?server=" +
    encodeURIComponent(serverId) +
    "&path=" +
    encodeURIComponent(path);
  // Si el segmento vive en otro origen (p. ej. el nodo de video con token),
  // hay que recordar ese origen: la ruta sola no existe en el panel.
  if (u.origin !== serverOrigin) {
    out += "&base=" + encodeURIComponent(u.origin);
  }
  return out;
}

function rewriteM3u8(text, playlistUrl, serverId, selfOrigin, serverOrigin) {
  const lines = text.split(/\r?\n/);
  const out = lines.map((line) => {
    if (line.startsWith("#")) {
      return line.replace(/URI="([^"]+)"/g, (_m, uri) => {
        const abs = new URL(uri, playlistUrl).toString();
        return 'URI="' + proxiedStreamUrl(abs, serverId, selfOrigin, serverOrigin) + '"';
      });
    }
    const trimmed = line.trim();
    if (!trimmed) return line;
    const abs = new URL(trimmed, playlistUrl).toString();
    return proxiedStreamUrl(abs, serverId, selfOrigin, serverOrigin);
  });
  return out.join("\n");
}

async function handle(request) {
  const url = new URL(request.url);
  const selfOrigin = url.origin;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (request.method !== "GET") {
    return errorResponse("Método no permitido", 405);
  }

  try {
    if (url.pathname === "/api/config") {
      const config = await fetchConfig();
      const servers = (config.servers || [])
        .filter((s) => s.enabled !== false)
        .map((s) => ({ slot: s.slot, id: s.id, name: s.name, enabled: s.enabled !== false }));
      return jsonResponse({ version: config.version || 1, servers });
    }

    if (url.pathname === "/api/xtream") {
      const serverId = url.searchParams.get("server");
      if (!serverId) return errorResponse("Falta el parámetro server");
      const config = await fetchConfig();
      const server = findServer(config, serverId);
      if (!server) return errorResponse("Servidor no encontrado o deshabilitado", 404);

      const qs = new URLSearchParams(url.searchParams);
      qs.delete("server");
      const upstream = joinUrl(server.url, "player_api.php") + "?" + qs.toString();
      const res = await fetch(upstream, { headers: { Accept: "application/json" } });
      const body = await res.text();
      return new Response(body, {
        status: res.status,
        headers: { "Content-Type": "application/json", ...corsHeaders() },
      });
    }

    if (url.pathname === "/api/stream") {
      const serverId = url.searchParams.get("server");
      const path = url.searchParams.get("path");
      const base = url.searchParams.get("base");
      if (!serverId || !path) return errorResponse("Faltan los parámetros server y path");
      if (/^(https?:)?\/\//i.test(path)) {
        return errorResponse("El parámetro path debe ser una ruta relativa", 400);
      }
      if (base && !/^https?:\/\/[^/]+$/i.test(base)) {
        return errorResponse("Parámetro base no válido", 400);
      }
      const config = await fetchConfig();
      const server = findServer(config, serverId);
      if (!server) return errorResponse("Servidor no encontrado o deshabilitado", 404);

      const serverOrigin = new URL(server.url).origin;
      const upstream = joinUrl(base || server.url, path);
      const headers = {};
      const range = request.headers.get("Range");
      if (range) headers["Range"] = range;
      const res = await fetch(upstream, { headers });

      const contentType = res.headers.get("Content-Type") || "";
      const isM3u8 =
        contentType.includes("mpegurl") ||
        contentType.includes("application/x-mpegURL") ||
        path.endsWith(".m3u8");

      const outHeaders = { ...corsHeaders() };
      // No copiar Content-Length: en .m3u8 el cuerpo reescrito cambia de tamaño
      // y Vercel rechaza la respuesta con 502 si el tamaño declarado no coincide.
      for (const h of ["Content-Range", "Accept-Ranges"]) {
        const v = res.headers.get(h);
        if (v) outHeaders[h] = v;
      }

      if (isM3u8) {
        const text = await res.text();
        // Base = URL final tras redirects (el proveedor redirige a otro host).
        const playlistUrl = res.url || upstream;
        const rewritten = rewriteM3u8(text, playlistUrl, serverId, selfOrigin, serverOrigin);
        outHeaders["Content-Type"] = "application/vnd.apple.mpegurl";
        outHeaders["Cache-Control"] = "no-store";
        return new Response(rewritten, { status: res.status, headers: outHeaders });
      }

      outHeaders["Content-Type"] = contentType || "application/octet-stream";
      return new Response(res.body, { status: res.status, headers: outHeaders });
    }

    return errorResponse("Ruta no encontrada", 404);
  } catch (err) {
    return errorResponse("Error del proxy: " + err.message, 502);
  }
}


// ---- Adaptador Vercel (Node.js runtime, corre en AWS Lambda, no en Cloudflare) ----
import { Readable } from "node:stream";

function toWebRequest(req) {
  const proto = req.headers["x-forwarded-proto"] || "https";
  const host = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
  const headers = new Headers();
  const skip = new Set(["host", "connection", "content-length", "transfer-encoding"]);
  for (const [k, v] of Object.entries(req.headers || {})) {
    if (!skip.has(k.toLowerCase())) headers.set(k, v);
  }
  return new Request(`${proto}://${host}${req.url}`, { method: req.method || "GET", headers });
}

export default async function handler(req, res) {
  try {
    const response = await handle(toWebRequest(req));
    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      try { res.setHeader(key, value); } catch (e) {}
    });
    if (response.body) {
      const nodeStream = Readable.fromWeb(response.body);
      nodeStream.on("error", () => { try { res.end(); } catch (e) {} });
      res.on("error", () => {});
      // Esperar a que el stream termine: en serverless, si el handler
      // regresa antes de que el cuerpo se vacíe, Vercel corta la respuesta (502).
      await new Promise((resolve) => {
        nodeStream.on("end", resolve);
        nodeStream.on("error", resolve);
        res.on("finish", resolve);
        nodeStream.pipe(res);
      });
    } else {
      res.end();
    }
  } catch (err) {
    res.statusCode = 502;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "Error del proxy: " + err.message }));
  }
}
