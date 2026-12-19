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
    this.bcast = { i: 0 };                       // where the current "tell everyone" pass has got to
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
    const last =
