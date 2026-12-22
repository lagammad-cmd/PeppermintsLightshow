/**
 * Rams Light Show: live control (Cloudflare Worker + one Durable Object).
 *
 * Phones keep a live connection (WebSocket) to this object. When you press a scene button
 * (or NEXT) the object tells every connected phone which scene to play and when.
 *
 *   GET  /ws                     phones: live connection
 *   GET  /                       phones: fallback "what is playing?" (used only if the live connection is down)
 *   POST /  {action, key, ...}   you (needs ADMIN_KEY):
 *       cue    {scene, lead}     play a scene (lead = seconds from now, 0 to 60)
 *       next   {lead}            play the next scene in the usual order
 *       close                    END THE SHOW: tells every phone, disconnects them, refuses new ones
 *       reopen                   let phones in again
 *       reset                    back to the start (NEXT begins with the fade-in again)
 *       stats / check            phone count and status / is my key right?
 */
import { DurableObject } from "cloudflare:workers";

const SCENES = ["black", "fade", "twinkle", "sparkle", "waves", "rotate", "candy", "snow", "school", "gorams", "end"];
const ORDER = SCENES.slice(1);            // what NEXT walks through (black is a side button)
const MAX_FAILS = 5;                      // wrong keys allowed from one address...
const LOCK_MS = 60 * 1000;                // ...before that address is locked out for a minute
const CHUNK = 150;                        // phones told per "turn" (keeps every turn tiny, even on the free plan)

const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "cache-control": "no-store",
};
const send = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: HEADERS });

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: HEADERS });
    const stub = env.SHOW.get(env.SHOW.idFromName("main"));
    return stub.fetch(request);
  },
};

export class Show extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.s = { seq: 0, cues: [], closed: false, pos: -1 };
    this.fails = new Map();
    this.bcast = { done: new WeakSet(), passes: 0 };   // which phones the current "tell everyone" round has reached
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get("s");
      if (saved) this.s = saved;
    });
  }

  msg(now) {
    return JSON.stringify({ type: "state", closed: this.s.closed, cues: this.s.cues, serverNow: now });
  }

  async fetch(request) {
    const now = Date.now();
    try {
      if (request.method === "POST") return await this.admin(request, now);
      if ((request.headers.get("Upgrade") || "").toLowerCase() === "websocket") {
        if (this.s.closed) return new Response("The show has ended.", { status: 410, headers: HEADERS });
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        this.ctx.acceptWebSocket(server);
        server.send(this.msg(now));
        return new Response(null, { status: 101, webSocket: client });
      }
      return new Response(this.msg(now), { status: 200, headers: HEADERS });
    } catch (e) {
      return send({ error: (e && e.message) || String(e) });
    }
  }

  // Phones never need to say anything (the "ping" keep-alive is answered automatically without waking us).
  async webSocketMessage() {}
  async webSocketClose(ws, code) { try { ws.close(code, "bye"); } catch (e) { /* already closed */ } }
  async webSocketError() {}

  status(now) {
    const last = this.s.cues.filter((c) => c.at <= now).pop() || null;
    return {
      phones: this.ctx.getWebSockets().length,
      closed: this.s.closed,
      scene: last ? last.scene : null,
      next: ORDER[this.s.pos + 1] || null,
      pos: this.s.pos,
      serverNow: now,
    };
  }

  async save() { await this.ctx.storage.put("s", this.s); }

  /** Start telling every phone the new state, a few at a time. */
  startBroadcast() {
    this.bcast = { done: new WeakSet(), passes: 0 };
    return this.ctx.storage.setAlarm(Date.now());
  }

  async alarm() {
    const now = Date.now();
    if (!this.bcast.done) this.bcast = { done: new WeakSet(), passes: 0 };
    const text = this.msg(now);
    const todo = this.ctx.getWebSockets().filter((ws) => !this.bcast.done.has(ws));   // phones not told yet in this round
    const batch = todo.slice(0, CHUNK);
    for (const ws of batch) {
      this.bcast.done.add(ws);
      try { ws.send(text); if (this.s.closed) ws.close(1000, "The show has ended."); } catch (e) { /* that phone is gone */ }
    }
    this.bcast.passes += 1;
    if (todo.length > batch.length && this.bcast.passes < 80) await this.ctx.storage.setAlarm(Date.now());
  }

  async admin(request, now) {
    let b;
    try { b = JSON.parse(await request.text()); } catch (e) { throw new Error("Bad request."); }
    this.checkKey(String(b.key || ""), request.headers.get("cf-connecting-ip") || "local", now);
    const act = b.action;
    if (act === "check" || act === "stats") return send({ ok: true, status: this.status(now) });

    if (act === "cue" || act === "next") {
      if (this.s.closed) throw new Error("The show is closed. Press Reopen first.");
      let scene = String(b.scene || "");
      if (act === "next") {
        scene = ORDER[this.s.pos + 1];
        if (!scene) throw new Error("That was the last scene.");
      } else if (!SCENES.includes(scene)) throw new Error("Unknown scene.");
      const lead = Math.min(60, Math.max(0, Number(b.lead) || 0));
      const at = now + Math.round(lead * 1000);
      const idx = ORDER.indexOf(scene);
      if (idx >= 0) this.s.pos = idx;
      this.s.seq += 1;
      const past = this.s.cues.filter((c) => c.at <= now).slice(-2);      // a new cue replaces any not-yet-started one
      this.s.cues = [...past, { seq: this.s.seq, scene, at }];
      await this.save();
      await this.startBroadcast();
      return send({ ok: true, status: this.status(now) });
    }
    if (act === "close") { this.s.closed = true; await this.save(); await this.startBroadcast(); return send({ ok: true, status: this.status(now) }); }
    if (act === "reopen") { this.s.closed = false; await this.save(); return send({ ok: true, status: this.status(now) }); }
    if (act === "reset") {
      this.s = { seq: this.s.seq + 1, cues: [], closed: false, pos: -1 };
      await this.save(); await this.startBroadcast();
      return send({ ok: true, status: this.status(now) });
    }
    throw new Error("Unknown request.");
  }

  checkKey(key, ip, now) {
    const real = this.env.ADMIN_KEY;
    if (!real) throw new Error("No admin key yet. Set ADMIN_KEY in Cloudflare.");
    const f = this.fails.get(ip) || { n: 0, until: 0 };
    if (f.until > now) throw new Error("Too many wrong keys. Wait a minute and try again.");
    if (!safeEqual(key, String(real))) {
      f.n += 1;
      if (f.n >= MAX_FAILS) { f.until = now + LOCK_MS; f.n = 0; }
      if (this.fails.size > 500) this.fails.clear();
      this.fails.set(ip, f);
      throw new Error("Wrong admin key.");
    }
    this.fails.delete(ip);
  }
}

function safeEqual(a, b) {
  let d = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
