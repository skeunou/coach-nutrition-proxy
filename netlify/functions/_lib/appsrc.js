/* Charge le code du P.P.L (trail-v2.html) pour les moteurs côté serveur.
   26/11/2026 — migration vers le repo PRIVÉ skeunou/lv-tool (Cloudflare) :
   1) API GitHub authentifiée (LV_GH_TOKEN) sur lv-tool/site/trail-v2/trail-v2.html
   2) repli : ancien repo public skeunou/trail-v2 (tant qu'il existe). */
const https = require("https");

function get(opts) {
  return new Promise((resolve) => {
    const r = https.request(opts, (res) => {
      let d = ""; res.setEncoding("utf8"); res.on("data", (c) => (d += c));
      res.on("end", () => resolve({ status: res.statusCode, raw: d }));
    });
    r.on("error", (e) => resolve({ status: 500, raw: "", err: e.message }));
    r.setTimeout(20000, () => r.destroy(new Error("timeout")));
    r.end();
  });
}

async function loadApp(file) {
  const f = file || "trail-v2.html";
  const token = process.env.LV_GH_TOKEN;
  if (token) {
    const a = await get({ hostname: "api.github.com", path: "/repos/skeunou/lv-tool/contents/site/trail-v2/" + f, method: "GET",
      headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github.raw", "User-Agent": "lv-appsrc" } });
    if (a.status === 200 && a.raw) return { status: 200, raw: a.raw, source: "lv-tool" };
  }
  const b = await get({ hostname: "raw.githubusercontent.com", path: "/skeunou/trail-v2/main/" + f, method: "GET", headers: { "User-Agent": "lv-appsrc" } });
  return { status: b.status, raw: b.raw, source: "trail-v2-public" };
}

module.exports = { loadApp, APP_BASE: "https://lv-tool.skeunou.workers.dev" };
