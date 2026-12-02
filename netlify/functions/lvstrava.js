const https = require("https");

const APP_URL = "https://lv-tool.skeunou.workers.dev/trail-v2/trail-v2.html"; // 26/11/2026 (ancien : /coach-renfo/, déjà mort)
const CALLBACK_URL = "https://coach-nutrition.netlify.app/.netlify/functions/lvstrava?action=callback";

function postJSON(hostname, path, bodyObj) {
  return new Promise((resolve) => {
    const body = JSON.stringify(bodyObj);
    const req = https.request(
      { hostname, path, method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } },
      (res) => { let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => { try { resolve({ status: res.statusCode, json: JSON.parse(d) }); } catch (e) { resolve({ status: res.statusCode, json: { error: "parse", raw: d.slice(0, 200) } }); } }); }
    );
    req.on("error", (e) => resolve({ status: 500, json: { error: e.message } }));
    req.write(body); req.end();
  });
}
function getJSON(hostname, path, token) {
  return new Promise((resolve) => {
    const req = https.request(
      { hostname, path, method: "GET", headers: { Authorization: `Bearer ${token}` } },
      (res) => { let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => { try { resolve({ status: res.statusCode, json: JSON.parse(d) }); } catch (e) { resolve({ status: res.statusCode, json: { error: "parse", raw: d.slice(0, 200) } }); } }); }
    );
    req.on("error", (e) => resolve({ status: 500, json: { error: e.message } }));
    req.end();
  });
}

exports.handler = async (event) => {
  const h = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type", "Content-Type": "application/json" };
  const q = event.queryStringParameters || {};
  const action = q.action;
  const CLIENT_ID = process.env.STRAVA_CLIENT_ID || "260864";
  const CLIENT_SECRET = process.env.STRAVA_CLIENT_SECRET;

  // 1) Démarrer l'auth — force le ré-affichage des cases pour tout cocher
  if (action === "connect") {
    const url = `https://www.strava.com/oauth/authorize?client_id=${CLIENT_ID}&response_type=code&redirect_uri=${encodeURIComponent(CALLBACK_URL)}&scope=read,activity:read_all&approval_prompt=force`;
    return { statusCode: 302, headers: { Location: url, ...h }, body: "" };
  }

  // 2) Callback — échange code -> tokens, renvoie access + refresh + expiry à l'appli
  if (action === "callback" && q.code) {
    const r = await postJSON("www.strava.com", "/api/v3/oauth/token", {
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET, code: q.code, grant_type: "authorization_code",
    });
    if (r.json && r.json.access_token) {
      const loc = `${APP_URL}?strava_token=${r.json.access_token}&strava_refresh=${r.json.refresh_token}&strava_exp=${r.json.expires_at}`;
      return { statusCode: 302, headers: { Location: loc, ...h }, body: "" };
    }
    return { statusCode: 302, headers: { Location: `${APP_URL}?strava_error=${encodeURIComponent((r.json && r.json.message) || "oauth")}`, ...h }, body: "" };
  }

  // 3) Refresh — renvoie un nouveau access token
  if (action === "refresh" && q.refresh) {
    const r = await postJSON("www.strava.com", "/api/v3/oauth/token", {
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: q.refresh, grant_type: "refresh_token",
    });
    return { statusCode: 200, headers: h, body: JSON.stringify(r.json) };
  }

  // 4) Data — cumul de la semaine + dernières activités
  if (action === "data" && q.token) {
    const ws = parseInt(q.weekStart || "0");
    const r = await getJSON("www.strava.com", "/api/v3/athlete/activities?per_page=60", q.token);
    const acts = r.json;
    if (!Array.isArray(acts)) {
      return { statusCode: 200, headers: h, body: JSON.stringify({ error: (acts && acts.message) || "no_data", detail: acts }) };
    }
    let wk = 0, wd = 0, wc = 0;
    acts.forEach((a) => {
      const ts = Date.parse(a.start_date) / 1000;
      if (ws && ts >= ws) { if (a.distance) wk += a.distance / 1000; if (a.total_elevation_gain) wd += a.total_elevation_gain; wc++; }
    });
    return {
      statusCode: 200, headers: h,
      body: JSON.stringify({
        weekKm: wk.toFixed(1), weekD: Math.round(wd), weekCount: wc,
        activities: acts.slice(0, 3).map((a) => ({ name: a.name, type: a.sport_type || a.type, km: (a.distance / 1000).toFixed(1), dplus: Math.round(a.total_elevation_gain || 0), date: (a.start_date || "").split("T")[0] })),
        all: acts.map((a) => ({
          id: a.id,
          name: a.name || "",
          type: a.sport_type || a.type || "",
          km: +(a.distance / 1000).toFixed(2),
          dplus: Math.round(a.total_elevation_gain || 0),
          movingMin: Math.round((a.moving_time || 0) / 60),
          elapsedMin: Math.round((a.elapsed_time || 0) / 60),
          hrAvg: a.average_heartrate ? Math.round(a.average_heartrate) : null,
          hrMax: a.max_heartrate ? Math.round(a.max_heartrate) : null,
          date: (a.start_date_local || a.start_date || "").split("T")[0],
        })),
      }),
    };
  }

  // 5) Act — détail d'une activité (splits par km + reps de côte) pour l'analyse coach
  if (action === "act" && q.token && q.id) {
    const r = await getJSON("www.strava.com", "/api/v3/activities/" + encodeURIComponent(q.id) + "?include_all_efforts=true", q.token);
    const a = r.json;
    if (!a || a.errors || a.message) {
      return { statusCode: 200, headers: h, body: JSON.stringify({ error: (a && a.message) || "no_act" }) };
    }

    // Détection des reps de côte : on regroupe les segment_efforts par segment,
    // on ne garde que les segments montants (pente moy ≥ 5%) refaits ≥ 3 fois.
    // On retient le segment le plus répété (tie-break : plus gros dénivelé).
    const bySeg = {};
    (a.segment_efforts || []).forEach((e) => {
      const seg = e.segment || {};
      const grade = seg.average_grade || 0;
      if (grade < 5) return; // ignorer plat / descente
      const climb = (typeof seg.elevation_high === "number" && typeof seg.elevation_low === "number")
        ? (seg.elevation_high - seg.elevation_low) : 0;
      const id = seg.id;
      if (!bySeg[id]) bySeg[id] = { name: seg.name || "Côte", climb: Math.round(climb), dist: Math.round(seg.distance || 0), efforts: [] };
      bySeg[id].efforts.push({
        t: e.start_date || e.start_date_local || "",
        sec: e.moving_time || e.elapsed_time || 0,
        w: e.average_watts ? Math.round(e.average_watts) : null,
        cad: e.average_cadence ? Math.round(e.average_cadence * 2) : null, // ×2 → pas/min
        hr: e.average_heartrate ? Math.round(e.average_heartrate) : null,
      });
    });
    let best = null;
    Object.keys(bySeg).forEach((id) => {
      const s = bySeg[id];
      if (s.efforts.length < 3) return;
      if (!best || s.efforts.length > best.efforts.length ||
         (s.efforts.length === best.efforts.length && s.climb > best.climb)) best = s;
    });
    let reps = null;
    if (best) {
      best.efforts.sort((x, y) => Date.parse(x.t) - Date.parse(y.t));
      reps = { name: best.name, climb: best.climb, dist: best.dist,
        list: best.efforts.map((e) => ({ sec: e.sec, w: e.w, cad: e.cad, hr: e.hr })) };
    }

    /* 28 nov. 2026 : tours de la montre (intervalles) — allure, FC moy/min/max, FC des 30 dernières s, cadence.
       FC min / fin via le flux FC seconde par seconde (1 appel de plus, seulement s'il y a plusieurs tours). */
    const isRun = /run|walk|hike/i.test(a.sport_type || a.type || "");
    /* 2 déc. 2026 : certaines montres envoient déjà des pas/min (≈ 170-180) → ne doubler que la cadence « par jambe » (< 120) */
    const dblCad = isRun && !(a.average_cadence > 120);
    let laps = null;
    if (Array.isArray(a.laps) && a.laps.length > 1) {
      /* 1er déc. 2026 : fenêtres par TEMPS (pas par index) — la FR935 enregistre en « smart recording »
         (un point toutes les 3-7 s), les index ne correspondent plus à des secondes. */
      let hrS = null, tS = null;
      try {
        const sr = await getJSON("www.strava.com", "/api/v3/activities/" + encodeURIComponent(q.id) + "/streams?keys=heartrate,time&key_by_type=true", q.token);
        hrS = sr.json && sr.json.heartrate && Array.isArray(sr.json.heartrate.data) ? sr.json.heartrate.data : null;
        tS = sr.json && sr.json.time && Array.isArray(sr.json.time.data) ? sr.json.time.data : null;
        if (!tS || !hrS || tS.length !== hrS.length) { hrS = null; tS = null; }
      } catch (e) { hrS = null; tS = null; }
      const t0act = Date.parse(a.start_date || "");
      laps = a.laps.map((l) => {
        const o = {
          sec: l.moving_time || l.elapsed_time || 0,
          d: Math.round(l.distance || 0),
          spd: l.average_speed || 0,
          hr: l.average_heartrate ? Math.round(l.average_heartrate) : null,
          hrMax: l.max_heartrate ? Math.round(l.max_heartrate) : null,
          cad: l.average_cadence ? Math.round(l.average_cadence * (dblCad ? 2 : 1)) : null,
          hrMin: null, hrEnd: null,
        };
        const ls = Date.parse(l.start_date || "");
        if (hrS && isFinite(ls) && isFinite(t0act)) {
          const a0 = (ls - t0act) / 1000, a1 = a0 + (l.elapsed_time || o.sec);
          const seg = [], end = [];
          for (let i = 0; i < tS.length; i++) {
            const t = tS[i], v = hrS[i];
            if (t < a0 || t > a1 || typeof v !== "number" || v <= 0) continue;
            seg.push(v); if (t >= a1 - 30) end.push(v);
          }
          if (seg.length) {
            o.hrMin = Math.min.apply(null, seg);
            if (o.hrMax != null && o.hrMin > o.hrMax) o.hrMin = null; // incohérence → on n'affiche pas
            if (end.length) o.hrEnd = Math.round(end.reduce((s, x) => s + x, 0) / end.length);
          }
        }
        return o;
      });
    }

    return {
      statusCode: 200, headers: h,
      body: JSON.stringify({
        laps: laps,
        id: a.id,
        name: a.name || "",
        type: a.sport_type || a.type || "",
        temp: (typeof a.average_temp === "number") ? a.average_temp : null,
        hrAvg: a.average_heartrate ? Math.round(a.average_heartrate) : null,
        hrMax: a.max_heartrate ? Math.round(a.max_heartrate) : null,
        wAvg: a.average_watts ? Math.round(a.average_watts) : null,
        movingMin: Math.round((a.moving_time || 0) / 60),
        dplus: Math.round(a.total_elevation_gain || 0),
        km: +(a.distance / 1000).toFixed(2),
        reps: reps,
        splits: (a.splits_metric || []).map((s) => ({
          d: Math.round(s.distance || 0),
          sec: s.moving_time || s.elapsed_time || 0,
          hr: s.average_heartrate ? Math.round(s.average_heartrate) : null,
          elev: Math.round(s.elevation_difference || 0),
          spd: s.average_speed || 0,
        })),
      }),
    };
  }

  return { statusCode: 400, headers: h, body: JSON.stringify({ error: "Invalid action" }) };
};
