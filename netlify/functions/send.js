// Netlify Function: receives the order from the form and texts it.
// Pick ONE way to send by setting environment variables in Netlify:
//
//  A) Your spare Android phone (SMS Gateway for Android app, cloud mode):
//       SMSGATE_USERNAME, SMSGATE_PASSWORD   (shown in the app's Cloud Server section)
//  B) Semaphore (paid SMS service):
//       SEMAPHORE_API_KEY, optional SEMAPHORE_SENDER
//
//  Both need:  SMS_RECIPIENTS = number(s) to receive orders, e.g. 09171234567 or 09171234567,09181234567

const hits = new Map(); // simple per-IP limit (resets when the function restarts)
function limited(ip) {
  const now = Date.now(), windowMs = 10 * 60 * 1000, max = 6;
  const recent = (hits.get(ip) || []).filter(t => now - t < windowMs);
  if (recent.length >= max) { hits.set(ip, recent); return true; }
  recent.push(now); hits.set(ip, recent); return false;
}

// Keep text SMS-friendly: non-GSM characters (like the peso sign or emoji) turn one SMS into many.
const clean = (v, n) => String(v == null ? "" : v)
  .replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014]/g, "-")
  .replace(/\u20B1/g, "PHP ")
  .replace(/[^\x20-\x7E\u00F1\u00D1]/g, " ")
  .replace(/\s+/g, " ").trim().slice(0, n);
const php = n => "PHP " + Number(n).toLocaleString("en-US");

const toLocal = n => { const d = String(n).replace(/\D/g, ""); return d.startsWith("63") ? "0" + d.slice(2) : d; };
const toIntl = n => "+63" + toLocal(n).slice(1);

const reply = (statusCode, obj) => ({ statusCode, headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) });

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "Method not allowed" });

  let b;
  try { b = JSON.parse(event.body || "{}"); } catch (e) { return reply(400, { ok: false, error: "Bad request" }); }
  if (b.website) return reply(200, { ok: true }); // honeypot filled: bot, pretend success

  const h = event.headers || {};
  const ip = h["x-nf-client-connection-ip"] || String(h["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  if (limited(ip)) return reply(429, { ok: false, error: "Too many orders. Please try again later." });

  const items = Array.isArray(b.items) ? b.items.slice(0, 10) : [];
  const total = Number(b.total), placePrice = Number(b.placePrice);
  const customer = clean(b.customer, 80), place = clean(b.place, 100);
  const valid = customer && place && items.length && b.agreed === true &&
    total >= 0 && total <= 100000 && placePrice >= 0 && placePrice <= 100000 &&
    items.every(it => clean(it && it.name, 80) && clean(it && it.ref, 80));
  if (!valid) return reply(400, { ok: false, error: "Incomplete order" });

  let date = "-";
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(b.date || ""))) {
    date = new Date(b.date + "T00:00:00Z").toLocaleDateString("en-US", { dateStyle: "medium", timeZone: "UTC" });
  }

  const lines = [
    "KAWIT DELIVERY FORM",
    "Name: " + customer,
    "Tel: " + (clean(b.phone, 30) || "-"),
    "Address: " + (clean(b.address, 250) || "-"),
    "Date: " + date,
    "Place: " + place + " (" + php(placePrice) + ")",
    "Items:",
    ...items.map((it, i) => {
      const extra = clean(it.extra, 60);
      return (i + 1) + ". " + clean(it.name, 80) + " | Ref: " + clean(it.ref, 80) +
        (extra ? " | +" + extra + " " + php(Number(it.extraPrice) || 0) : "");
    }),
  ];
  const notes = clean(b.notes, 250);
  if (notes) lines.push("Notes: " + notes);
  lines.push("TOTAL: " + php(total), "Agreed: no time commitment; no carrying to 2nd floor");
  const message = lines.join("\n");

  const env = process.env;
  const recipients = String(env.SMS_RECIPIENTS || "").split(",").map(s => s.trim()).filter(Boolean);
  if (!recipients.length) { console.error("Missing SMS_RECIPIENTS"); return reply(500, { ok: false, error: "Not set up" }); }

  try {
    let r;
    if (env.SMSGATE_USERNAME && env.SMSGATE_PASSWORD) {
      const auth = Buffer.from(env.SMSGATE_USERNAME + ":" + env.SMSGATE_PASSWORD).toString("base64");
      r = await fetch("https://api.sms-gate.app/3rdparty/v1/message", {
        method: "POST",
        headers: { "Authorization": "Basic " + auth, "Content-Type": "application/json" },
        body: JSON.stringify({ textMessage: { text: message }, phoneNumbers: recipients.map(toIntl) }),
      });
      if (!r.ok) { console.error("SMS Gateway error", r.status, await r.text().catch(() => "")); return reply(502, { ok: false, error: "SMS failed" }); }
    } else if (env.SEMAPHORE_API_KEY) {
      const body = new URLSearchParams({ apikey: env.SEMAPHORE_API_KEY, number: recipients.map(toLocal).join(","), message });
      if (env.SEMAPHORE_SENDER) body.set("sendername", env.SEMAPHORE_SENDER);
      r = await fetch("https://api.semaphore.co/api/v4/messages", { method: "POST", body });
      const data = await r.json().catch(() => null);
      if (!r.ok || !Array.isArray(data)) { console.error("Semaphore error", r.status, JSON.stringify(data)); return reply(502, { ok: false, error: "SMS failed" }); }
    } else {
      console.error("No SMS provider configured");
      return reply(500, { ok: false, error: "Not set up" });
    }
    return reply(200, { ok: true });
  } catch (e) {
    console.error("SMS request failed", e);
    return reply(502, { ok: false, error: "SMS failed" });
  }
};
