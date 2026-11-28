// Cloudflare Pages "advanced mode" worker: Cashfree online payments for Anushree store.
// Secrets live in Cloudflare (Settings > Variables and Secrets):
//   CASHFREE_APP_ID, CASHFREE_SECRET_KEY, and CASHFREE_ENV ("sandbox" for testing, "production" for live).
const FIREBASE_PROJECT = "anushree-shop";
const FIREBASE_API_KEY = "AIzaSyD0FR_zVbcFpfnhsv12xL8AmcjRjN67Pow"; // public web key, same as in index.html

const J = (o, s = 200) => new Response(JSON.stringify(o), {
  status: s, headers: { "content-type": "application/json", "cache-control": "no-store" }
});

const fv = v => {
  if (!v) return null;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("stringValue" in v) return v.stringValue;
  if ("booleanValue" in v) return v.booleanValue;
  return null;
};

// Read prices and stock from Firestore on the server, so the customer cannot change the amount.
async function loadProducts() {
  const out = {};
  let tok = "";
  do {
    const u = "https://firestore.googleapis.com/v1/projects/" + FIREBASE_PROJECT +
      "/databases/(default)/documents/products?pageSize=300&key=" + FIREBASE_API_KEY +
      (tok ? "&pageToken=" + encodeURIComponent(tok) : "");
    const r = await fetch(u);
    if (!r.ok) throw new Error("products " + r.status);
    const j = await r.json();
    for (const d of j.documents || []) {
      const f = d.fields || {};
      const id = fv(f.id);
      if (id == null) continue;
      out[String(id)] = { p: fv(f.p), q: fv(f.q), oos: fv(f.oos) };
    }
    tok = j.nextPageToken || "";
  } while (tok);
  return out;
}

// Technician prices: the shop page sends the technician's Firebase login token. It is verified here, and
// prices are read with that token, so only an active technician can ever get the lower price.
const TECH_DOMAIN = "@tech.anushreee.in";
async function techPrices(token) {
  const bad = () => new Error("tech_auth");
  const lk = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + FIREBASE_API_KEY, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken: token })
  });
  if (!lk.ok) throw bad();
  const u = ((await lk.json()).users || [])[0];
  if (!u || u.disabled || !String(u.email || "").toLowerCase().endsWith(TECH_DOMAIN)) throw bad();
  const H = { authorization: "Bearer " + token };
  const base = "https://firestore.googleapis.com/v1/projects/" + FIREBASE_PROJECT + "/databases/(default)/documents/";
  const d = await fetch(base + "technicians/" + encodeURIComponent(u.localId), { headers: H });
  if (!d.ok) throw bad();
  if (fv(((await d.json()).fields || {}).active) === false) throw bad();
  const out = {};
  let tok = "";
  do {
    const r = await fetch(base + "techprices?pageSize=300" + (tok ? "&pageToken=" + encodeURIComponent(tok) : ""), { headers: H });
    if (!r.ok) throw bad();
    const j = await r.json();
    for (const doc of j.documents || []) {
      const g = doc.fields || {};
      const id = fv(g.id), p = fv(g.p);
      if (id != null && typeof p === "number" && p > 0) out[String(id)] = p;
    }
    tok = j.nextPageToken || "";
  } while (tok);
  return out;
}


// Customers of the Anushree Service Manager app (a separate Firebase project) get the same recharge discount as technicians.
// The app sends its login token in "x-app-token"; it is verified here and the customer's account must be active (until > now).
const APP_API_KEY = "AIzaSyA4mTdnJMF3uAo2otfWxpRMkkYvmvZ3188", APP_PROJECT = "anushree-8db55"; // public web key of the app
async function appCheck(token) {
  const bad = () => new Error("app_auth");
  const lk = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + APP_API_KEY, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken: token })
  });
  if (!lk.ok) throw bad();
  const u = ((await lk.json()).users || [])[0];
  if (!u || u.disabled) throw bad();
  if (String(u.email || "").toLowerCase() === "rohidas.shendage@gmail.com") return true; // the shop owner (admin of the app) has no accounts record
  const d = await fetch("https://firestore.googleapis.com/v1/projects/" + APP_PROJECT + "/databases/(default)/documents/accounts/" +
    encodeURIComponent(u.localId), { headers: { authorization: "Bearer " + token } });
  if (!d.ok) throw bad();
  const f = (await d.json()).fields || {};
  const until = f.until && f.until.timestampValue ? Date.parse(f.until.timestampValue) : 0;
  if (!(until > Date.now())) throw bad();
  return true;
}

// Only checks that the token belongs to an active technician (no price list needed).
async function techCheck(token) {
  const bad = () => new Error("tech_auth");
  const lk = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + FIREBASE_API_KEY, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken: token })
  });
  if (!lk.ok) throw bad();
  const u = ((await lk.json()).users || [])[0];
  if (!u || u.disabled || !String(u.email || "").toLowerCase().endsWith(TECH_DOMAIN)) throw bad();
  const d = await fetch("https://firestore.googleapis.com/v1/projects/" + FIREBASE_PROJECT + "/databases/(default)/documents/technicians/" +
    encodeURIComponent(u.localId), { headers: { authorization: "Bearer " + token } });
  if (!d.ok) throw bad();
  if (fv(((await d.json()).fields || {}).active) === false) throw bad();
  return true;
}

// ===== Per-product pages: /p/<id> (+ /p/<id>/img for the share-preview photo) and a dynamic /sitemap.xml =====
const SITE = "https://anushreee.in";
const SHOP = "Anushree Electronic & Dish Store";
const DOCS = "https://firestore.googleapis.com/v1/projects/" + FIREBASE_PROJECT + "/databases/(default)/documents/products";

const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// Product text in the shop is stored with HTML entities/tags: turn it into plain text first.
const plain = s => String(s == null ? "" : s).replace(/<[^>]*>/g, " ")
  .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, "&")
  .replace(/\s+/g, " ").trim();

async function loadProduct(id) {
  const r = await fetch(DOCS + "/" + encodeURIComponent(id) + "?key=" + FIREBASE_API_KEY);
  if (!r.ok) return null;
  const f = (await r.json()).fields || {};
  if (fv(f.hide) === true || fv(f.n) == null) return null;
  return {
    id: String(fv(f.id) != null ? fv(f.id) : id), n: fv(f.n), p: fv(f.p), m: fv(f.m), k: fv(f.k), tag: fv(f.tag),
    d: fv(f.d) || fv(f.desc) || fv(f.description), img: fv(f.img), q: fv(f.q), oos: fv(f.oos)
  };
}

async function productPage(req, env, id) {
  const x = await loadProduct(id).catch(() => null);
  if (!x) return Response.redirect(SITE + "/", 302);
  const res = await env.ASSETS.fetch(new Request(new URL("/", req.url), { method: "GET" }));
  let html = await res.text();

  const name = plain(x.n);
  const title = name + " | " + SHOP;
  const price = typeof x.p === "number" ? x.p : null;
  const out = !!x.oos || (x.q != null && x.q <= 0);
  const bits = [name];
  if (price != null) bits.push("₹" + price.toLocaleString("en-IN"));
  if (x.tag) bits.push(plain(x.tag));
  if (x.d) bits.push(plain(x.d));
  let desc = bits.join(" - ") + ". " + SHOP + ", Kumbhari, Jath, Sangli. Cash on Delivery / UPI.";
  if (desc.length > 300) desc = desc.slice(0, 297) + "...";
  const url = SITE + "/p/" + encodeURIComponent(x.id);
  const image = SITE + "/p/" + encodeURIComponent(x.id) + "/img";

  const ld = { "@context": "https://schema.org", "@type": "Product", name, sku: x.id, image: [image],
    brand: { "@type": "Brand", name: SHOP },
    offers: { "@type": "Offer", url, priceCurrency: "INR",
      availability: out ? "https://schema.org/OutOfStock" : "https://schema.org/InStock",
      seller: { "@type": "Organization", name: SHOP } } };
  if (price != null) ld.offers.price = String(price);
  if (x.k) ld.category = plain(x.k);
  if (x.d || x.tag) ld.description = plain(x.d || x.tag);

  const inject =
    // The shop page opens a product from #p<id>, so move the address to that form before the app starts.
    '<script>try{history.replaceState(null,"","/#p"+' + JSON.stringify(x.id).replace(/</g, "\\u003c") + ')}catch(e){}</script>\n' +
    '<meta property="og:type" content="product">\n' +
    '<meta property="og:site_name" content="' + esc(SHOP) + '">\n' +
    '<meta property="og:title" content="' + esc(title) + '">\n' +
    '<meta property="og:description" content="' + esc(desc) + '">\n' +
    '<meta property="og:url" content="' + esc(url) + '">\n' +
    '<meta property="og:image" content="' + esc(image) + '">\n' +
    (price != null ? '<meta property="product:price:amount" content="' + price + '">\n<meta property="product:price:currency" content="INR">\n' : "") +
    '<meta name="twitter:card" content="summary_large_image">\n' +
    '<script type="application/ld+json">' + JSON.stringify(ld).replace(/</g, "\\u003c") + '</script>\n';

  html = html.replace(/<title>[\s\S]*?<\/title>/i, () => "<title>" + esc(title) + "</title>")
    .replace(/<meta name="description"[^>]*>/i, () => '<meta name="description" content="' + esc(desc) + '">')
    .replace(/<link rel="canonical"[^>]*>/i, () => '<link rel="canonical" href="' + esc(url) + '">')
    .replace(/<head>/i, () => "<head>\n" + inject);

  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });
}

async function productImage(id) {
  const x = await loadProduct(id).catch(() => null);
  const img = x && typeof x.img === "string" ? x.img : "";
  const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(img);
  if (m) {
    const bin = atob(m[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Response(bytes, { headers: { "content-type": m[1], "cache-control": "public, max-age=86400" } });
  }
  if (/^https:\/\//i.test(img)) return Response.redirect(img, 302);
  return Response.redirect(SITE + "/apple-touch-icon.png", 302);
}

async function sitemap() {
  const urls = [
    { loc: SITE + "/", lastmod: "2026-10-20", cf: "weekly", pr: "1.0" },
    { loc: SITE + "/dish-tv-new-connection", lastmod: "2026-10-21", cf: "monthly", pr: "0.9" },
    { loc: SITE + "/contact", cf: "yearly", pr: "0.4" },
    { loc: SITE + "/terms", cf: "yearly", pr: "0.3" },
    { loc: SITE + "/refund-policy", cf: "yearly", pr: "0.3" },
    { loc: SITE + "/privacy-policy", cf: "yearly", pr: "0.3" }
  ];
  try {
    let tok = "";
    do {
      const u = DOCS + "?pageSize=300&mask.fieldPaths=id&mask.fieldPaths=hide&key=" + FIREBASE_API_KEY +
        (tok ? "&pageToken=" + encodeURIComponent(tok) : "");
      const r = await fetch(u);
      if (!r.ok) break;
      const j = await r.json();
      for (const d of j.documents || []) {
        const f = d.fields || {};
        const id = fv(f.id);
        if (id == null || fv(f.hide) === true) continue;
        urls.push({ loc: SITE + "/p/" + encodeURIComponent(String(id)), cf: "weekly", pr: "0.7" });
      }
      tok = j.nextPageToken || "";
    } while (tok);
  } catch (e) {}
  const body = urls.map(u => "  <url>\n    <loc>" + esc(u.loc) + "</loc>\n" + (u.lastmod ? "    <lastmod>" + u.lastmod + "</lastmod>\n" : "") +
    "    <changefreq>" + u.cf + "</changefreq>\n    <priority>" + u.pr + "</priority>\n  </url>").join("\n");
  return new Response('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + body + "\n</urlset>\n",
    { headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=3600" } });
}

// ===== Google Merchant Center product feed: /feed.xml (RSS 2.0 with g: fields) =====
const xtext = s => esc(String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ""));

async function feed() {
  const items = [];
  try {
    let tok = "";
    do {
      // small pages: the photo field can be large, and only its presence/URL is needed here
      const u = DOCS + "?pageSize=40&key=" + FIREBASE_API_KEY +
        ["id", "n", "p", "m", "k", "tag", "d", "desc", "description", "img", "q", "oos", "hide", "brand"].map(k => "&mask.fieldPaths=" + k).join("") +
        (tok ? "&pageToken=" + encodeURIComponent(tok) : "");
      const r = await fetch(u);
      if (!r.ok) break;
      const j = await r.json();
      for (const d of j.documents || []) {
        const f = d.fields || {};
        const id = fv(f.id);
        const name = plain(fv(f.n));
        const p = fv(f.p), m = fv(f.m);
        const img = fv(f.img);
        if (id == null || !name || typeof p !== "number" || !(p > 0) || fv(f.hide) === true) continue;
        if (typeof img !== "string" || !img) continue; // Google rejects products without a real photo
        const direct = /^https:\/\//i.test(img) && img.length < 1500;
        const q = fv(f.q), oos = fv(f.oos);
        const out = !!oos || (q != null && q <= 0);
        const body = plain(fv(f.d) || fv(f.desc) || fv(f.description) || fv(f.tag) || name);
        const sid = String(id);
        let x = "<item>\n" +
          "<g:id>" + xtext(sid) + "</g:id>\n" +
          "<g:title>" + xtext(name.slice(0, 150)) + "</g:title>\n" +
          "<g:description>" + xtext((body || name).slice(0, 4900)) + "</g:description>\n" +
          "<g:link>" + SITE + "/p/" + encodeURIComponent(sid) + "</g:link>\n" +
          "<g:image_link>" + xtext(direct ? img : SITE + "/p/" + encodeURIComponent(sid) + "/img") + "</g:image_link>\n" +
          "<g:availability>" + (out ? "out_of_stock" : "in_stock") + "</g:availability>\n" +
          (typeof m === "number" && m > p
            ? "<g:price>" + m.toFixed(2) + " INR</g:price>\n<g:sale_price>" + p.toFixed(2) + " INR</g:sale_price>\n"
            : "<g:price>" + p.toFixed(2) + " INR</g:price>\n") +
          "<g:condition>new</g:condition>\n";
        const b = fv(f.brand);
        if (b) x += "<g:brand>" + xtext(plain(b)) + "</g:brand>\n";
        else x += "<g:identifier_exists>no</g:identifier_exists>\n";
        const k = fv(f.k);
        if (k) x += "<g:product_type>" + xtext(plain(k)) + "</g:product_type>\n";
        items.push(x + "</item>");
      }
      tok = j.nextPageToken || "";
    } while (tok);
  } catch (e) {}
  return new Response('<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">\n<channel>\n' +
    "<title>" + xtext(SHOP) + "</title>\n<link>" + SITE + "/</link>\n<description>" + xtext(SHOP + " products") + "</description>\n" +
    items.join("\n") + "\n</channel>\n</rss>\n",
    { headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=1800" } });
}

// DTH discount for TECHNICIANS ONLY: they pay less than the recharge value (e.g. recharge 200 -> pays 195). pct = percent off, min = smallest recharge that gets it.
const RC_DISC = { dth: { pct: 3, min: 200 }, mobile: { pct: 2.5, min: 0 } };
// Amount to pay in PAISE (exact, e.g. 100 -> 9750 = Rs.97.50). The discount is rounded down, so it never goes above pct.
const rcPaise = (type, rs) => { const d = RC_DISC[type], f = rs * 100; return (!d || !d.pct || rs < d.min) ? f : f - Math.floor(f * d.pct / 100); };

const CF_VERSION = "2023-08-01";
const cfBase = env => env.CASHFREE_ENV === "production" ? "https://api.cashfree.com/pg" : "https://sandbox.cashfree.com/pg";
const cfMode = env => env.CASHFREE_ENV === "production" ? "production" : "sandbox";
const cfHeaders = env => ({
  "content-type": "application/json", accept: "application/json",
  "x-api-version": CF_VERSION, "x-client-id": env.CASHFREE_APP_ID, "x-client-secret": env.CASHFREE_SECRET_KEY
});
const configured = env => !!(env.CASHFREE_APP_ID && env.CASHFREE_SECRET_KEY);

async function createOrder(req, env) {
  if (!configured(env)) return J({ error: "not_configured" }, 503);
  let b;
  try { b = await req.json(); } catch (e) { return J({ error: "bad_request" }, 400); }
  if (!b || typeof b !== "object") return J({ error: "bad_request" }, 400);
  // Cashfree needs a 10-digit Indian mobile number of the customer
  const phone = String(b.mobile || "").replace(/\D/g, "").slice(-10);
  if (!/^[6-9]\d{9}$/.test(phone)) return J({ error: "bad_mobile" }, 400);
  let amount, prefix = "AN", face = 0;
  const note = [];
  if (b.recharge) {
    // Recharge (DTH or mobile): the customer picks the amount, so operator, number and a sane range are checked here.
    const rc = b.recharge;
    const OPS = { dth: ["Dish TV", "Tata Play", "Airtel Digital TV", "d2h", "Sun Direct"], mobile: ["Jio", "Airtel", "Vi", "BSNL", "MTNL"] };
    const type = rc.type === "mobile" ? "mobile" : "dth";
    const op = String(rc.op || "");
    if (OPS[type].indexOf(op) < 0) return J({ error: "bad_operator" }, 400);
    const cid = String(rc.cid || "").replace(/\s/g, "");
    if (type === "dth" && !/^\d{6,15}$/.test(cid)) return J({ error: "bad_cid" }, 400);
    if (type === "mobile" && !/^[6-9]\d{9}$/.test(cid)) return J({ error: "bad_cid" }, 400);
    const rs = Math.floor(Number(rc.amount));
    const lo = type === "dth" ? 200 : 10, hi = type === "dth" ? 10000 : 5000;
    if (!(rs >= lo && rs <= hi)) return J({ error: "bad_amount" }, 400);
    let tech = false;
    const tt = req.headers.get("x-tech-token");
    if (tt) { try { await techCheck(tt); tech = true; } catch (e) { return J({ error: "tech_auth" }, 401); } }
    const at = req.headers.get("x-app-token");
    if (!tech && at) { try { await appCheck(at); tech = true; } catch (e) { return J({ error: "app_auth" }, 401); } }
    amount = tech ? rcPaise(type, rs) : rs * 100; // what is paid on Cashfree (discount only for a verified technician)
    face = rs;                                    // what is recharged at RXchange, kept in the order note
    prefix = "RC";
    note.push("RECHARGE " + type + " " + op + " " + cid + " " + rs);
    if (tech) note.push("TECH");
  } else {
    const items = b.items;
    if (!items || typeof items !== "object") return J({ error: "bad_request" }, 400);
    const ids = Object.keys(items);
    if (!ids.length || ids.length > 30) return J({ error: "bad_request" }, 400);
    let P;
    try { P = await loadProducts(); } catch (e) { return J({ error: "products_unavailable" }, 502); }
    let TPm = null;
    const tt = req.headers.get("x-tech-token");
    if (tt) { try { TPm = await techPrices(tt); } catch (e) { return J({ error: "tech_auth" }, 401); } note.push("TECH"); }
    let total = 0;
    for (const id of ids) {
      const q = Math.floor(Number(items[id]));
      const x = P[id];
      if (!x || typeof x.p !== "number" || !(q >= 1 && q <= 100)) return J({ error: "bad_item", id }, 400);
      if (x.oos || (x.q != null && (x.q <= 0 || q > x.q))) return J({ error: "out_of_stock", id }, 409);
      total += (TPm && TPm[id] > 0 && TPm[id] < x.p ? TPm[id] : x.p) * q;
      note.push(id + "x" + q);
    }
    amount = Math.round(total * 100); // paise (the shop page compares this with its own total)
  }
  if (!(amount >= 100)) return J({ error: "bad_amount" }, 400);
  const orderId = prefix + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 6).toUpperCase();
  const r = await fetch(cfBase(env) + "/orders", {
    method: "POST",
    headers: cfHeaders(env),
    body: JSON.stringify({
      order_id: orderId,
      order_amount: amount / 100,
      order_currency: "INR",
      customer_details: { customer_id: "C" + phone, customer_phone: phone },
      order_note: note.join(",").slice(0, 250)
    })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.payment_session_id) return J({ error: "gateway", detail: j.message || "" }, 502);
  return J({ order_id: j.order_id, amount, face, payment_session_id: j.payment_session_id, mode: cfMode(env) });
}

async function verifyPayment(req, env) {
  if (!configured(env)) return J({ error: "not_configured" }, 503);
  let b;
  try { b = await req.json(); } catch (e) { return J({ error: "bad_request" }, 400); }
  const o = b && b.order_id;
  if (typeof o !== "string" || !/^[A-Za-z0-9_-]{4,50}$/.test(o)) return J({ error: "bad_request" }, 400);
  // Ask Cashfree directly (server to server): never trust what the browser says.
  const r = await fetch(cfBase(env) + "/orders/" + encodeURIComponent(o), { headers: cfHeaders(env) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.order_status !== "PAID") return J({ ok: false }, 400);
  let paymentId = null;
  try {
    const pr = await fetch(cfBase(env) + "/orders/" + encodeURIComponent(o) + "/payments", { headers: cfHeaders(env) });
    if (pr.ok) {
      const list = await pr.json();
      const okp = (Array.isArray(list) ? list : []).find(p => p.payment_status === "SUCCESS");
      if (okp) paymentId = String(okp.cf_payment_id);
    }
  } catch (e) {}
  return J({ ok: true, amount: Math.round(Number(j.order_amount) * 100), payment_id: paymentId || o });
}

// ===== RXchange auto recharge: /api/recharge/run =====
// Cloudflare secret needed: RXCHANGE_TOKEN. Optional variable: RXCHANGE_MODE ("P2P" or "P2A", default "P2P").
// Fill the operator codes below from your RXchange panel (operator list). Operators left "" are skipped (manual recharge).
const RX_CODES = {
  dth: { "Dish TV": "8", "Tata Play": "10", "Airtel Digital TV": "7", "d2h": "6", "Sun Direct": "9" },
  mobile: { "Jio": "5", "Airtel": "1", "Vi": "2", "BSNL": "3", "MTNL": "" } // BSNL 3 = Topup (4 = Special). MTNL is not in the RXchange list.
};

// RXchange only accepts calls from a whitelisted IP. If RX_RELAY_URL and RX_RELAY_KEY are set in Cloudflare,
// the call goes through rx-relay.php on a hosting with a fixed IP; otherwise it is sent directly.
async function rxGet(env, url, ms) {
  const signal = AbortSignal.timeout(ms);
  if (env.RX_RELAY_URL && env.RX_RELAY_KEY) {
    const r = await fetch(env.RX_RELAY_URL, { method: "POST", signal,
      headers: { "content-type": "application/json", "x-relay-key": env.RX_RELAY_KEY }, body: JSON.stringify({ url }) });
    return await r.text();
  }
  return await (await fetch(url, { signal })).text();
}

async function tgSend(env, text) {
  if (!env.TG_BOT_TOKEN || !env.TG_CHAT_ID) return false;
  try {
    const r = await fetch("https://api.telegram.org/bot" + env.TG_BOT_TOKEN + "/sendMessage", { method: "POST",
      headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text: text }) });
    return r.ok;
  } catch (e) { return false; }
}

async function runRecharge(req, env) {
  if (!configured(env)) return J({ error: "not_configured" }, 503);
  if (!env.RXCHANGE_TOKEN) return J({ ok: false, state: "manual", error: "rx_not_configured" });
  let b;
  try { b = await req.json(); } catch (e) { return J({ error: "bad_request" }, 400); }
  const o = b && b.order_id;
  if (typeof o !== "string" || !/^RC[A-Za-z0-9_-]{2,48}$/.test(o)) return J({ error: "bad_request" }, 400);
  // Everything (paid or not, amount, number, operator) is read from Cashfree, never from the browser.
  const r = await fetch(cfBase(env) + "/orders/" + encodeURIComponent(o), { headers: cfHeaders(env) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.order_status !== "PAID") return J({ ok: false, error: "not_paid" }, 400);
  const m = /^RECHARGE (dth|mobile) (.+?) (\d{6,15})(?: (\d{1,5}))?(?:,TECH)?$/.exec(String(j.order_note || ""));
  if (!m) return J({ ok: false, state: "manual", error: "bad_order" });
  const type = m[1], op = m[2], cid = m[3], tech = /,TECH$/.test(String(j.order_note || ""));
  // MOBILE recharge is done MANUALLY by the shop (RXchange API is not used for it). The order is saved and the admin is alerted.
  if (type === "mobile") {
    // Phone alert (works even when the app is closed): Telegram message to the shop owner. Needs secrets TG_BOT_TOKEN and TG_CHAT_ID.
    const pay = Math.round(Number(j.order_amount) * 100) / 100, face = m[4] ? Number(m[4]) : pay;
    const sent = await tgSend(env, "\ud83d\udcf1 MOBILE RECHARGE - DO MANUALLY\n" + op + "\nNumber: " + cid + "\nRecharge: Rs." + face + "\nPaid: Rs." + pay + (tech ? "  (TECHNICIAN)" : "") + "\nOrder: " + o);
    return J({ ok: false, state: "manual_mobile", alert: sent });
  }
  const code = (RX_CODES[type] || {})[op];
  if (!code) return J({ ok: false, state: "manual", error: "no_operator_code" });
  const paid = Math.round(Number(j.order_amount) * 100); // paise
  const amount = m[4] ? Number(m[4]) : Math.round(Number(j.order_amount)); // recharge value in rupees (can be more than what was paid)
  if (!(amount >= 1) || paid !== (tech ? rcPaise(type, amount) : amount * 100)) return J({ ok: false, state: "manual", error: "amount_mismatch" });
  // RefTxnId = our order id, so RXchange rejects a second attempt (error 16): a customer can never be recharged twice.
  const u = "https://rcxchange.com/Api/Service/Recharge2?" + new URLSearchParams({
    ApiToken: env.RXCHANGE_TOKEN, MobileNo: cid, Amount: String(amount),
    OpId: code, RefTxnId: o, Mode: env.RXCHANGE_MODE || "P2P"
  }).toString();
  let d = null, raw = "";
  try { raw = await rxGet(env, u, 25000); d = JSON.parse(raw); } catch (e) { d = null; } // unknown result: the status check below finds out, we never re-send
  const st = Number(d && d.STATUS), ec = String((d && d.ERRORCODE) != null ? d.ERRORCODE : "");
  const msg = String((d && (d.MESSAGE || d.Message || d.message)) || raw || "").slice(0, 200); // RXchange reason (or raw reply) shown on the order
  if (st === 1) return J({ ok: true, state: "success", optxnid: String(d.OPTXNID || ""), txno: String(d.TXNNO || "") });
  // These RXchange error codes mean the request was rejected and nothing was recharged (18 = server IP not allowed).
  const NOT_SENT = ["1", "2", "3", "4", "5", "7", "9", "17", "18", "19", "20", "21", "22"];
  if (NOT_SENT.indexOf(ec) >= 0 || (st === 3 && ec !== "16")) return J({ ok: false, state: "failed", code: ec, msg });
  // Unclear (timeout, duplicate 16, server error 6): ask RXchange for the real status of this order.
  const s2 = await rxStatus(env, o);
  if (s2 && s2.st === 1) return J({ ok: true, state: "success", optxnid: s2.optxnid, txno: s2.txno });
  if (s2 && s2.st === 3) return J({ ok: false, state: "failed", code: ec, msg });
  return J({ ok: false, state: "pending", code: ec, msg });
}

// RXchange "Statuscheck": look up an earlier recharge by our RefTxnId (the order id).
async function rxStatus(env, ref) {
  try {
    const d = JSON.parse(await rxGet(env, "https://rcxchange.com/Api/Service/Statuscheck?" + new URLSearchParams({
      ApiToken: env.RXCHANGE_TOKEN, RefTxnId: ref }).toString(), 15000));
    return { st: Number(d.STATUS), optxnid: String(d.OPTXNID || ""), txno: String(d.TXNNO || "") };
  } catch (e) { return null; }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Old addresses -> main domain (GET/HEAD only, so payment API POSTs are never redirected)
    if ((request.method === "GET" || request.method === "HEAD") && !url.pathname.startsWith("/api/") &&
        (url.hostname === "anushree-shop.pages.dev" || url.hostname === "www.anushreee.in")) {
      return Response.redirect("https://anushreee.in" + url.pathname + url.search, 301);
    }
    if (request.method === "GET" || request.method === "HEAD") {
      if (url.pathname === "/sitemap.xml") return sitemap();
      if (url.pathname === "/feed.xml") return feed();
      const pm = /^\/p\/([^\/]+)(\/img)?\/?$/.exec(url.pathname);
      if (pm) {
        const pid = decodeURIComponent(pm[1]);
        return pm[2] ? productImage(pid) : productPage(request, env, pid);
      }
    }
    if (url.pathname === "/api/pay/ping") return J({ enabled: configured(env) });
    if (url.pathname === "/api/pay/create") return request.method === "POST" ? createOrder(request, env) : J({ error: "method" }, 405);
    if (url.pathname === "/api/recharge/run") return request.method === "POST" ? runRecharge(request, env) : J({ error: "method" }, 405);
    if (url.pathname === "/api/pay/verify") return request.method === "POST" ? verifyPayment(request, env) : J({ error: "method" }, 405);
    return env.ASSETS.fetch(request);
  }
};
