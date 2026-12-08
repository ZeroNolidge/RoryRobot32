// Rory's cloud server (Cloudflare Worker).
//
//   POST /ask     the robot sends the recorded question (WAV), or plain text for testing
//                 -> { heard, say, face, audio, history }
//   POST /talk    what the robot uses: same as /ask, but the reply IS her spoken answer -
//                 raw 24 kHz audio streamed back on the same connection (face, words and
//                 history in X-Rory-* headers), so she starts talking as soon as possible
//   GET  /speak   streams Rory's spoken answer as MP3 (signed link from /ask)
//   POST /say     MP3 of any short line in Rory's voice (used to make her "hmm" clips)
//   GET  /        health check
//
// Secrets (set with `npx wrangler secret put NAME`):
//   ANTHROPIC_API_KEY, OPENAI_API_KEY, RORY_DEVICE_TOKEN (a long random password shared with the robot)
import Anthropic from "@anthropic-ai/sdk";
import { appendLog, applyForget, defaultSettings, handlePortal, isQuiet, loadForget, loadSettings, saveLearned, stillRemembered, type PortalEnv } from "./portal";
import { robotForToken, robots, type Robot } from "./robots";
import { askRory, BUILTIN_GAMES, LINES, type Look, type Reply, storyGoingOn, storyTurnText, wantsLook, wantsRead, wantsStory, wantsStoryStop } from "./rory";
import { heardNothing, transcribe } from "./stt";
import { bearer, packHistory, safeEqual, signSpeakUrl, unpackHistory, verifySpeakUrl } from "./util";
import { PCM_RATE, speak } from "./voice";

export interface Env {
  ANTHROPIC_API_KEY: string;
  OPENAI_API_KEY: string;
  RORY_DEVICE_TOKEN?: string; // the first robot's token
  RORY_ROBOTS?: string; // more robots (JSON, a secret) - see robots.ts
  RORY_MODEL?: string;
  TTS_FALLBACK_VOICE?: string;
  RORY_FRIENDS?: string;
  STT_MODEL?: string; // e.g. "gpt-4o-mini-transcribe" (faster, a little less accurate)
  PORTAL?: KVNamespace; // parent portal settings (see portal.ts)
  PARENT_PASSWORD?: string; // parent portal password (a secret)
}

const MAX_AUDIO_BYTES = 1_000_000; // ~30 s of 16 kHz mono 16-bit audio
const MAX_PHOTO_BYTES = 2_000_000;

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const DEFAULT_MODEL = "claude-opus-5-5";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

interface Answer {
  heard: string;
  reply: Reply;
  history: string;
  sttMs: number;
  claudeMs: number;
  forget: string[]; // learned lines the grown-ups want her to delete from her SD card
  quiet: boolean; // bedtime quiet hours
  story: boolean; // story time (longer replies)
}

/**
 * Hear the question and decide Rory's reply (shared by /ask and /talk).
 * With `canLook`, a question like "Rory, look!" that came without a photo
 * gets a quick 202 + X-Rory-Look asking the robot to send one.
 */
async function think(req: Request, env: Env, robot: Robot, canLook = false, ctx?: ExecutionContext): Promise<Answer | Response> {
  const parent = (await loadSettings(env.PORTAL, robot.id)) ?? defaultSettings(robot.id);
  const started = Date.now();
  const type = req.headers.get("Content-Type") ?? "";
  const history = unpackHistory(req.headers.get("X-Rory-History"));
  const look: Look = { eyesOff: req.headers.get("X-Rory-Eyes") === "off", read: req.headers.get("X-Rory-Read") === "1" };

  // 1. what did he say?
  let heard: string;
  if (type.startsWith("image/jpeg")) {
    // second step of "Rory, look!": the photo, with the question we already heard
    const photo = await req.arrayBuffer();
    if (photo.byteLength > MAX_PHOTO_BYTES) return json({ error: "photo too big" }, 413);
    look.photo = toBase64(photo);
    heard = decodeURIComponent(req.headers.get("X-Rory-Question") ?? "").trim().slice(0, 500);
  } else if (type.startsWith("text/plain")) {
    heard = (await req.text()).trim().slice(0, 500); // handy for testing with curl
  } else {
    const audio = await req.arrayBuffer();
    if (audio.byteLength > MAX_AUDIO_BYTES) return json({ error: "recording too long" }, 413);
    if (audio.byteLength < 1000) heard = "";
    else
      heard = await transcribe(
        audio,
        env.OPENAI_API_KEY,
        fetch,
        {
          lastReply: history.at(-1)?.a.replace(/\[secret:[^\]]*\]/gi, "").trim(),
          memory: readMemory(req),
          child: `${parent.age}-year-old ${parent.pronoun === "he" ? "boy" : parent.pronoun === "she" ? "girl" : "child"}`,
          words: [
            parent.childName,
            ...parent.builtins.flatMap((g) => BUILTIN_GAMES[g]?.words ?? []),
            ...(parent.friends || (robot.id === "main" ? env.RORY_FRIENDS ?? "" : "")).split(/[^A-Za-z' ]+/).filter((w) => /^[A-Z]/.test(w.trim())).map((w) => w.trim()).slice(0, 10),
            ...parent.games.map((g) => g.name),
          ],
        },
        env.STT_MODEL || undefined,
      );
  }
  const tHeard = Date.now();

  // "read me a story" (no book) is story time; "read this story" / "read my book" is read mode
  const reading = wantsRead(heard) && !(wantsStory(heard) && !/\b(book|page|this|that|it)\b/i.test(heard));
  if (canLook && !look.photo && !look.eyesOff && (reading || wantsLook(heard))) {
    // "read" asks the robot for a sharper photo, so small print is readable
    console.log(JSON.stringify({ event: reading ? "read" : "look", sttMs: tHeard - started }));
    return new Response(null, {
      status: 202,
      headers: { "X-Rory-Look": reading ? "read" : "1", "X-Rory-Heard": encodeURIComponent(heard), "Cache-Control": "no-store" },
    });
  }
  if (look.photo && reading) look.read = true;
  // story time: asked for a story, or answering her in the middle of one
  const story = !look.photo && !heardNothing(heard) && (wantsStory(heard) || (storyGoingOn(history) && !wantsStoryStop(heard)));

  // 2. what does Rory say back?
  const forget = await loadForget(env.PORTAL, robot.id);
  const rawMemory = readMemory(req);
  const memory = applyForget(rawMemory, forget);
  const quiet = isQuiet(parent, new Date());
  // keep a copy of what she's learned, for the parent portal to show
  const saving = saveLearned(env.PORTAL, rawMemory, forget, robot.id).catch(() => {});
  if (ctx) ctx.waitUntil(saving);
  let reply: Reply;
  if (heardNothing(heard)) {
    reply = LINES.didntHear;
  } else {
    try {
      const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1 });
      reply = await askRory(client, env.RORY_MODEL || DEFAULT_MODEL, heard, history, parent.friends || (robot.id === "main" ? env.RORY_FRIENDS : undefined), look, memory, parent, quiet, story);
    } catch (err) {
      if (err instanceof Anthropic.RateLimitError) console.error("Claude rate limited");
      else if (err instanceof Anthropic.APIError) console.error(`Claude API error ${err.status}: ${err.message}`);
      else console.error("Claude call failed", err);
      reply = LINES.error;
    }
  }
  const tReply = Date.now();

  const newHistory = reply === LINES.didntHear || reply.refused ? history : [...history, { q: heard, a: storyTurnText(reply) }];
  if (parent.keepLog && heard && reply !== LINES.didntHear) {
    const logging = appendLog(env.PORTAL, { at: new Date().toISOString(), q: heard, a: reply.say, looked: !!look.photo }, robot.id).catch(() => {});
    if (ctx) ctx.waitUntil(logging);
  }
  return {
    heard, reply, history: packHistory(newHistory), sttMs: tHeard - started, claudeMs: tReply - tHeard,
    forget: stillRemembered(rawMemory, forget), quiet, story,
  };
}

/** Key for the short-lived speech links (any robot's token works; it never leaves the server). */
const speakKey = (env: Env) => robots(env)[0]?.token ?? "";

/** Rory's memory file from her SD card, sent along with each question (URL-encoded). */
function readMemory(req: Request): string | null {
  const m = req.headers.get("X-Rory-Memory");
  if (!m) return null;
  try {
    return decodeURIComponent(m).slice(0, 6000);
  } catch {
    return null;
  }
}

async function handleAsk(req: Request, env: Env, robot: Robot, ctx?: ExecutionContext): Promise<Response> {
  const a = await think(req, env, robot, false, ctx);
  if (a instanceof Response) return a;
  // a link the robot (or you, testing with curl) can play her voice from
  const origin = new URL(req.url).origin;
  const audioUrl = await signSpeakUrl(origin, a.reply.say, speakKey(env), Math.floor(Date.now() / 1000));
  console.log(JSON.stringify({ event: "ask", sttMs: a.sttMs, claudeMs: a.claudeMs, face: a.reply.face }));
  return json({ heard: a.heard, say: a.reply.say, face: a.reply.face, remember: a.reply.remember ?? null, audio: audioUrl, history: a.history });
}

async function handleTalk(req: Request, env: Env, robot: Robot, ctx?: ExecutionContext): Promise<Response> {
  const a = await think(req, env, robot, req.headers.get("X-Rory-Can-Look") === "1", ctx);
  if (a instanceof Response) return a;
  const t0 = Date.now();
  const res = await speak(a.reply.say, env.OPENAI_API_KEY, env.TTS_FALLBACK_VOICE || "coral", fetch, "pcm");
  const looked = (req.headers.get("Content-Type") ?? "").startsWith("image/jpeg");
  console.log(JSON.stringify({ event: "talk", looked, sttMs: a.sttMs, claudeMs: a.claudeMs, voiceMs: Date.now() - t0, face: a.reply.face, remembered: !!a.reply.remember }));
  const headers: Record<string, string> = {
    "X-Rory-Face": a.reply.face,
    "X-Rory-Say": encodeURIComponent(a.reply.say),
    "X-Rory-Heard": encodeURIComponent(a.heard),
    "X-Rory-History": a.history,
    "Cache-Control": "no-store",
  };
  if (a.reply.remember) headers["X-Rory-Remember"] = encodeURIComponent(a.reply.remember);
  if (a.forget.length) headers["X-Rory-Forget"] = encodeURIComponent(a.forget.join("\n"));
  if (a.quiet) headers["X-Rory-Quiet"] = "1";
  if (a.story) headers["X-Rory-Story"] = "1";  // a long part: a tap on her face stops it
  if (!res.ok || !res.body) {
    console.error(`speech failed: ${res.status}`);
    return new Response("speech failed", { status: 502, headers });
  }
  return new Response(res.body, { headers: { ...headers, "Content-Type": `audio/L16; rate=${PCM_RATE}; channels=1` } });
}

/** A short line in Rory's voice as MP3 - for making clips like "Hmm, let me think!". */
async function handleSay(req: Request, env: Env): Promise<Response> {
  const text = (await req.text()).trim().slice(0, 200);
  if (!text) return new Response("nothing to say", { status: 400 });
  const res = await speak(text, env.OPENAI_API_KEY, env.TTS_FALLBACK_VOICE || "coral");
  if (!res.ok || !res.body) return new Response("speech failed", { status: 502 });
  return new Response(res.body, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" } });
}

async function handleSpeak(req: Request, env: Env): Promise<Response> {
  const text = await verifySpeakUrl(new URL(req.url).searchParams, speakKey(env), Math.floor(Date.now() / 1000));
  if (!text) return new Response("link expired or invalid", { status: 403 });
  const res = await speak(text, env.OPENAI_API_KEY, env.TTS_FALLBACK_VOICE || "coral");
  if (!res.ok || !res.body) {
    console.error(`speech failed: ${res.status}`);
    return new Response("speech failed", { status: 502 });
  }
  // Stream the MP3 straight through so Rory starts talking as soon as possible.
  return new Response(res.body, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" } });
}

export default {
  async fetch(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/parent" || url.pathname.startsWith("/parent/")) return handlePortal(req, env as PortalEnv);
    if (req.method === "GET" && url.pathname === "/") return new Response("Rory is awake!\n");
    if (req.method === "GET" && url.pathname === "/speak") return handleSpeak(req, env);
    if (req.method === "POST" && ["/ask", "/talk", "/say"].includes(url.pathname)) {
      const robot = robotForToken(env, bearer(req));
      if (!robot) return json({ error: "unauthorized" }, 401);
      if (url.pathname === "/talk") return handleTalk(req, env, robot, ctx);
      if (url.pathname === "/say") return handleSay(req, env);
      return handleAsk(req, env, robot, ctx);
    }
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
