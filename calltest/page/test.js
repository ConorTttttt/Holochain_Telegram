// Plain script, no build step. Each check adds a line to the page, and the lines go to the computer.
"use strict";
const $ = (id) => document.getElementById(id);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const key = new URLSearchParams(location.search).get("key") ?? "";
const telegram = window.Telegram?.WebApp;
telegram?.ready?.();
telegram?.expand?.();
telegram?.disableVerticalSwipes?.();

const ICE = [{ urls: "stun:stun.cloudflare.com:3478" }, { urls: "stun:stun.services.mozilla.com:3478" }];
const MARK = { good: "✅", bad: "❌", mixed: "⚠️", note: "ℹ️" };

// --- Results ---
const results = new Map();
let sending;

function result(list, name, state, detail) {
  let line = results.get(name)?.line;
  if (!line) {
    line = document.createElement("li");
    line.append(document.createElement("strong"), document.createElement("span"));
    $(list).append(line);
  }
  line.dataset.state = state;
  line.firstChild.textContent = `${MARK[state]} ${name}`;
  line.lastChild.textContent = detail;
  const before = results.get(name);
  results.set(name, { line, state, detail });
  // A running call updates its numbers every two seconds, which needn't all be sent
  sendWithin(before?.state === state && list === "calls" ? 20_000 : 1500);
}

let sendAt = Infinity;
function sendWithin(ms) {
  if (Date.now() + ms >= sendAt) return;
  sendAt = Date.now() + ms;
  clearTimeout(sending);
  sending = setTimeout(send, ms);
}

async function send() {
  sendAt = Infinity;
  const text = [...results].map(([name, r]) => `${MARK[r.state]} ${name}: ${r.detail}`).join("\n");
  try {
    const response = await fetch(address("report"), { method: "POST", body: text });
    if (!response.ok) throw new Error(`status ${response.status}`);
    $("sent").textContent = "Sent to your computer.";
  } catch (err) {
    $("sent").textContent = `Couldn't send them (${err.message}). A screenshot works too.`;
  }
}

function address(path, socket = false) {
  const url = new URL(path, location.href);
  url.search = new URLSearchParams({ key });
  url.hash = "";
  if (socket) url.protocol = url.protocol.replace("http", "ws");
  return url;
}

/** Runs one check. A check that breaks is reported and doesn't stop the others. */
async function check(name, run, seconds = 20) {
  let timer;
  try {
    const late = new Promise(
      (_, fail) => (timer = setTimeout(() => fail(new Error("no answer in time")), seconds * 1000)),
    );
    const [state, detail] = await Promise.race([run(), late]);
    result("device", name, state, detail);
  } catch (err) {
    result("device", name, "bad", explain(err));
  } finally {
    clearTimeout(timer);
  }
}

function explain(err) {
  if (err.name === "NotAllowedError") return "Not allowed. Either you or the app refused.";
  if (err.name === "NotFoundError") return "None was found on this device.";
  if (err.name === "NotReadableError") return "Another app is using it.";
  return `${err.name}: ${err.message}`;
}

// --- Camera and microphone ---
let stream;
let peak = 0;
let front = true;

async function openMedia() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("this browser doesn't offer the camera to pages");
  const audio = { echoCancellation: true, noiseSuppression: true };
  const video = { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } };
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio, video });
  } catch (err) {
    // Find out which one it was. Either is still useful alone.
    for (const [name, only] of [
      ["Microphone", { audio }],
      ["Camera", { video }],
    ]) {
      stream = await navigator.mediaDevices.getUserMedia(only).catch(() => null);
      if (stream) {
        result("device", `${name} allowed`, "good", "On its own.");
        break;
      }
    }
    throw err;
  }
}

/** A moving picture and a quiet tone replace whatever is missing, so the other device still has something to receive. */
function fillGaps() {
  stream ??= new MediaStream();
  const missing = [];
  if (!stream.getVideoTracks().length) {
    const canvas = document.createElement("canvas");
    Object.assign(canvas, { width: 640, height: 480 });
    const paint = canvas.getContext("2d");
    const draw = () => {
      paint.fillStyle = `hsl(${(Date.now() / 50) % 360} 60% 35%)`;
      paint.fillRect(0, 0, 640, 480);
      paint.fillStyle = "white";
      paint.font = "48px sans-serif";
      paint.textAlign = "center";
      paint.fillText("Test picture", 320, 220);
      paint.fillText(new Date().toLocaleTimeString(), 320, 290);
    };
    draw();
    setInterval(draw, 100);
    stream.addTrack(canvas.captureStream(10).getVideoTracks()[0]);
    missing.push("a test picture");
  }
  if (!stream.getAudioTracks().length) {
    const context = new (window.AudioContext ?? window.webkitAudioContext)();
    void context.resume();
    const tone = context.createOscillator();
    const volume = context.createGain();
    const out = context.createMediaStreamDestination();
    tone.frequency.value = 440;
    volume.gain.value = 0.05;
    tone.connect(volume).connect(out);
    tone.start();
    stream.addTrack(out.stream.getAudioTracks()[0]);
    missing.push("a quiet tone");
  }
  if (missing.length)
    result("device", "Sending instead", "note", `The other device will get ${missing.join(" and ")} from here.`);
}

function showMine() {
  $("mine").srcObject = stream;
  $("videos").hidden = false;
  $("mine")
    .play()
    .catch(() => {});
}

function meter() {
  const context = new (window.AudioContext ?? window.webkitAudioContext)();
  void context.resume();
  const analyser = context.createAnalyser();
  context.createMediaStreamSource(new MediaStream(stream.getAudioTracks())).connect(analyser);
  const samples = new Uint8Array(analyser.fftSize);
  setInterval(() => {
    analyser.getByteTimeDomainData(samples);
    const loudest = Math.max(...samples.map((s) => Math.abs(s - 128))) / 128;
    peak = Math.max(peak, loudest);
    $("level").style.width = `${Math.min(100, loudest * 200)}%`;
  }, 100);
  $("sound").hidden = false;
}

async function cameraMoves() {
  const track = stream.getVideoTracks()[0];
  const video = $("mine");
  const start = video.currentTime;
  const began = Date.now();
  // Some phones take a few seconds to show the first picture
  while (Date.now() - began < 8000 && !(video.videoWidth && video.currentTime > start + 0.3)) {
    if (video.paused) void video.play().catch(() => {});
    await wait(100);
  }
  const { width, height, frameRate } = track.getSettings();
  const size = `${width}×${height}${frameRate ? ` at ${Math.round(frameRate)} frames a second` : ""}`;
  return video.videoWidth && video.currentTime > start + 0.3
    ? ["good", `${size}, showing after ${((Date.now() - began) / 1000).toFixed(1)} s.`]
    : ["bad", `Allowed, but it isn't shown here (${size}).`];
}

async function openCamera() {
  const old = stream.getVideoTracks()[0];
  old?.stop(); // Many phones can't have both cameras open, so the first has to stop
  const video = { facingMode: { ideal: front ? "user" : "environment" }, width: { ideal: 640 } };
  const [track] = (await navigator.mediaDevices.getUserMedia({ video })).getVideoTracks();
  if (old) stream.removeTrack(old);
  stream.addTrack(track);
  showMine();
  const sender = call?.pc.getSenders().find((s) => s.track === old || s.track?.kind === "video");
  await sender?.replaceTrack(track);
  return track;
}

async function flip() {
  $("flip").disabled = true;
  front = !front;
  try {
    const track = await openCamera();
    result("device", "Switching cameras", "good", track.label || "Worked.");
  } catch (err) {
    result("device", "Switching cameras", "bad", explain(err));
  }
  $("flip").disabled = false;
}

// --- WebRTC ---
async function received(pc) {
  const found = { frames: 0, sound: 0, video: "", audio: "", lost: 0, packets: 0 };
  const stats = await pc.getStats();
  stats.forEach((s) => {
    if (s.type !== "inbound-rtp") return;
    const codec = stats.get(s.codecId)?.mimeType?.split("/")[1] ?? "";
    found.lost += s.packetsLost ?? 0;
    found.packets += s.packetsReceived ?? 0;
    if (s.kind === "video")
      Object.assign(found, { frames: s.framesDecoded ?? 0, video: codec, width: s.frameWidth, height: s.frameHeight });
    else Object.assign(found, { sound: s.packetsReceived ?? 0, audio: codec });
  });
  return found;
}

/** A call from the page to itself: proves the machinery works, whatever the network is like. */
async function selfCall() {
  if (!window.RTCPeerConnection) return ["bad", "Not available, so no direct calls."];
  const [a, b] = [new RTCPeerConnection(), new RTCPeerConnection()];
  try {
    a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate).catch(() => {});
    b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate).catch(() => {});
    const video = document.createElement("video");
    Object.assign(video, { muted: true, playsInline: true });
    b.ontrack = (e) => {
      video.srcObject = e.streams[0];
      video.play().catch(() => {});
    };
    for (const track of stream.getTracks()) a.addTrack(track, stream);
    await a.setLocalDescription(await a.createOffer());
    await b.setRemoteDescription(a.localDescription);
    await b.setLocalDescription(await b.createAnswer());
    await a.setRemoteDescription(b.localDescription);
    const wantsVideo = stream.getVideoTracks().length > 0;
    for (const end = Date.now() + 12_000; Date.now() < end; await wait(250)) {
      const got = await received(b);
      if (got.sound > 20 && (!wantsVideo || got.frames > 10)) {
        return ["good", `Sound (${got.audio})${wantsVideo ? ` and video (${got.video})` : ""} went through.`];
      }
    }
    const got = await received(b);
    return ["bad", `Connection ${b.connectionState}, ${got.frames} pictures and ${got.sound} pieces of sound arrived.`];
  } finally {
    a.close();
    b.close();
  }
}

/** Whether this network lets devices reach each other directly. */
async function network() {
  const pc = new RTCPeerConnection({ iceServers: ICE });
  try {
    pc.createDataChannel("x");
    const outside = [];
    const finished = new Promise((done) => {
      pc.onicecandidate = ({ candidate }) => {
        if (!candidate) return done();
        if (candidate.type === "srflx" && candidate.protocol === "udp") outside.push(candidate);
      };
    });
    await pc.setLocalDescription(await pc.createOffer());
    await Promise.race([finished, wait(8000)]);
    if (!outside.length)
      return ["mixed", "Couldn't be reached from outside, so calls between networks would need a relay server."];
    // One inside port that looks different to each server means nobody else can guess it
    const ports = new Map();
    for (const c of outside) {
      if (!c.relatedPort || c.relatedPort === 9) continue;
      const inside = `${c.relatedAddress}:${c.relatedPort}`;
      ports.set(inside, (ports.get(inside) ?? new Set()).add(c.port));
    }
    if ([...ports.values()].some((p) => p.size > 1)) {
      return ["mixed", "This network is strict. Calls to other strict networks would need a relay server."];
    }
    return ["good", "Reachable from outside. No sign of a strict network."];
  } finally {
    pc.close();
  }
}

// --- What a MoQ client needs ---
const CODECS = { H264: "avc1.42E01F", VP8: "vp8", VP9: "vp09.00.10.08", AV1: "av01.0.04M.08" };
const encoding = (codec) => ({
  codec,
  width: 640,
  height: 480,
  bitrate: 800_000,
  framerate: 30,
  latencyMode: "realtime",
});

async function codecs() {
  if (!window.VideoEncoder || !window.VideoDecoder)
    return ["bad", "WebCodecs isn't available, so MoQ video couldn't be made here."];
  const usable = [];
  for (const [name, codec] of Object.entries(CODECS)) {
    const [out, back] = await Promise.all([
      VideoEncoder.isConfigSupported(encoding(codec)).catch(() => null),
      VideoDecoder.isConfigSupported({ codec }).catch(() => null),
    ]);
    if (!out?.supported || !back?.supported) continue;
    const made = await encodeAndDecode(codec).catch(() => null);
    if (made?.shown > 40) usable.push(`${name} (${made.rate} frames a second)`);
  }
  return usable.length
    ? ["good", `Made and played back: ${usable.join(", ")}.`]
    : ["bad", "No video format could be made and played back."];
}

async function encodeAndDecode(codec) {
  const FRAMES = 60;
  let shown = 0;
  let problem;
  const error = (err) => (problem = err);
  const decoder = new VideoDecoder({ output: (frame) => (shown++, frame.close()), error });
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (meta?.decoderConfig) decoder.configure(meta.decoderConfig);
      decoder.decode(chunk);
    },
    error,
  });
  try {
    encoder.configure(encoding(codec));
    const canvas = document.createElement("canvas");
    Object.assign(canvas, { width: 640, height: 480 });
    const paint = canvas.getContext("2d");
    const start = performance.now();
    for (let i = 0; i < FRAMES && !problem; i++) {
      paint.fillStyle = `hsl(${i * 6} 70% 50%)`;
      paint.fillRect(0, 0, 640, 480);
      paint.fillStyle = "white";
      paint.fillRect(i * 9, 200, 60, 60);
      const frame = new VideoFrame(canvas, { timestamp: i * 33_333 });
      encoder.encode(frame, { keyFrame: i === 0 });
      frame.close();
      while (encoder.encodeQueueSize > 4 && !problem) await wait(1);
    }
    const settle = Promise.race([encoder.flush().then(() => decoder.flush()), wait(5000)]);
    await settle;
    if (problem) throw problem;
    return { shown, rate: Math.round((FRAMES * 1000) / (performance.now() - start)) };
  } finally {
    if (encoder.state !== "closed") encoder.close();
    if (decoder.state !== "closed") decoder.close();
  }
}

async function soundCodec() {
  if (!window.AudioEncoder || !window.AudioDecoder)
    return ["bad", "Sound can't be encoded with WebCodecs here. It would need a bundled encoder."];
  const config = { codec: "opus", sampleRate: 48_000, numberOfChannels: 1, bitrate: 32_000 };
  const both = await Promise.all([AudioEncoder.isConfigSupported(config), AudioDecoder.isConfigSupported(config)]);
  return both.every((c) => c.supported) ? ["good", "Opus is offered."] : ["mixed", "Opus isn't offered."];
}

/** MoQ without QUIC runs over a WebSocket. This sends about as much as a video call and times its return. */
async function socketSpeed() {
  let hidden = document.hidden;
  const notice = () => (hidden ||= document.hidden);
  document.addEventListener("visibilitychange", notice);
  const PIECES = 200;
  const socket = new WebSocket(address("echo", true));
  socket.binaryType = "arraybuffer";
  try {
    await new Promise((done, fail) => {
      socket.onopen = done;
      socket.onerror = socket.onclose = () => fail(new Error("couldn't connect"));
    });
    const times = [];
    socket.onmessage = ({ data }) => times.push(performance.now() - new DataView(data).getFloat64(0));
    for (let i = 0; i < PIECES; i++) {
      const piece = new ArrayBuffer(3750); // Every 20 ms, that's 1.5 Mbit/s
      new DataView(piece).setFloat64(0, performance.now());
      socket.send(piece);
      if (hidden) return ["note", "Not measured: browsers slow a page down while it's in the background."];
      await wait(20);
    }
    for (const end = Date.now() + 5000; times.length < PIECES && Date.now() < end;) await wait(50);
    if (times.length < PIECES) return ["bad", `Only ${times.length} of ${PIECES} pieces came back.`];
    times.sort((a, b) => a - b);
    const [middle, slow] = [0.5, 0.95].map((p) => Math.round(times[Math.floor(times.length * p)]));
    const detail = `There and back in ${middle} ms, or ${slow} ms for the slowest 5%.`;
    return [slow < 400 ? "good" : "mixed", detail];
  } finally {
    document.removeEventListener("visibilitychange", notice);
    socket.close();
  }
}

$("check").onclick = async () => {
  $("check").disabled = true;
  $("check").textContent = "Checking…";
  const version = telegram?.initData
    ? `Telegram ${telegram.platform}, Mini Apps ${telegram.version}`
    : "Not in Telegram";
  const engine = /(Chrome|Version|Firefox)\/[\d.]+/.exec(navigator.userAgent)?.[0] ?? "unknown engine";
  const system =
    /(Android|iPhone OS|iPad; CPU OS|Windows NT|Mac OS X|CrOS|Linux)[ _\d.]*/.exec(navigator.userAgent)?.[0].trim() ??
    "";
  result("device", "Where this is running", "note", `${version} · ${system} · ${engine}`);

  try {
    await openMedia(); // Untimed: it's waiting for the person to press Allow
    result("device", "Camera and microphone allowed", "good", "Both.");
  } catch (err) {
    result("device", "Camera and microphone allowed", "bad", explain(err));
  }
  const hasCamera = Boolean(stream?.getVideoTracks().length);
  const hasMicrophone = Boolean(stream?.getAudioTracks().length);
  fillGaps();
  showMine();
  $("flip").hidden = !hasCamera;
  if (hasCamera) await check("Camera picture", cameraMoves);
  if (hasMicrophone) {
    try {
      meter();
    } catch (err) {
      result("device", "Microphone sound", "bad", explain(err));
    }
  }
  await check("WebRTC on this device", selfCall);
  $("call").disabled = !window.RTCPeerConnection;
  $("call-status").textContent = window.RTCPeerConnection ? "Ready when you are." : "This browser can't make calls.";
  if (window.RTCPeerConnection) await check("Network", network);
  await check("MoQ: video formats", codecs, 60);
  await check("MoQ: sound format", soundCodec);
  await check("MoQ: WebSocket route", socketSpeed);
  result(
    "device",
    "MoQ: QUIC route",
    "note",
    window.WebTransport
      ? "WebTransport is offered. A real connection needs a relay, so that isn't tested here."
      : "No WebTransport here, so MoQ would use the WebSocket route.",
  );
  if (hasMicrophone) {
    result(
      "device",
      "Microphone sound",
      peak > 0.02 ? "good" : "mixed",
      peak > 0.02 ? "It heard something." : "Allowed, but only silence so far.",
    );
  }
  $("check").textContent = "Checks finished";
};
$("flip").onclick = flip;

// --- A call between two devices ---
let call;

$("call").onclick = () => (call ? hangUp("You left the call.") : joinCall());

/** Telegram's browser only plays sound that a press led to. */
async function playTheirs(how) {
  try {
    await $("theirs").play();
    $("hear").hidden = true;
    result("calls", "Playing the other side", "good", how);
  } catch (err) {
    if (err.name === "AbortError") return; // The call ended first
    $("hear").hidden = false;
    result("calls", "Playing the other side", "mixed", "It has to be started with a tap. Press the button.");
  }
}
$("hear").onclick = () => playTheirs("Started after a tap.");

function joinCall() {
  // Played now, during the press, so that it may start by itself once the other side arrives
  void $("theirs")
    .play()
    .catch(() => {});
  const socket = new WebSocket(address("signal", true));
  const mine = (call = { socket, pc: newConnection(socket), ended: false });
  $("call").textContent = "Leave the call";
  $("call-status").textContent = "Waiting for the other device…";
  // One at a time: each step has to finish before the next message is dealt with
  let queue = Promise.resolve();
  socket.onmessage = ({ data }) => {
    queue = queue
      .then(() => handle(mine, JSON.parse(data)))
      .catch((err) => {
        if (!mine.ended) result("calls", "Call", "bad", explain(err));
      });
  };
  socket.onclose = () => call === mine && !mine.started && hangUp("The connection to your computer was lost.");
}

function newConnection(socket) {
  const pc = new RTCPeerConnection({ iceServers: ICE });
  for (const track of stream.getTracks()) pc.addTrack(track, stream);
  pc.onicecandidate = ({ candidate }) => candidate && socket.send(JSON.stringify({ type: "candidate", candidate }));
  pc.ontrack = ({ streams }) => {
    if ($("theirs").srcObject === streams[0]) return; // Once for sound, once for video
    $("theirs").srcObject = streams[0];
    $("other").hidden = false;
    $("call-status").after($("videos")); // So both pictures are beside the call
    $("videos").hidden = false;
    $("mine")
      .play()
      .catch(() => {});
    void playTheirs("Started by itself.");
  };
  pc.onconnectionstatechange = () => {
    if (call?.pc !== pc) return;
    const mine = call;
    if (pc.connectionState === "connected") {
      if (mine.broke) {
        result("calls", "Reconnecting", "good", `Came back after ${Math.round((Date.now() - mine.broke) / 1000)} s.`);
      }
      mine.connected = true;
      mine.broke = undefined;
      $("call-status").textContent = "Connected.";
    } else if (mine.connected && ["disconnected", "failed"].includes(pc.connectionState)) {
      if (!mine.broke) void reconnect(mine);
    } else if (pc.connectionState === "failed") {
      const why = "The devices couldn't reach each other directly. This pair of networks needs a relay server.";
      result("calls", "Call", "bad", why);
      hangUp("The call couldn't connect.");
    }
  };
  return pc;
}

/** For a connection that worked and then broke, for example when a phone changes network. */
async function reconnect(mine) {
  mine.broke = Date.now();
  $("call-status").textContent = "Interrupted. Trying to reconnect…";
  while (!mine.ended && mine.broke && Date.now() - mine.broke < 120_000) {
    // Only one side makes offers, so that two don't cross
    if (mine.offers) await offer(mine, true).catch(() => {});
    else if (mine.socket.readyState === WebSocket.OPEN) mine.socket.send(JSON.stringify({ type: "reconnect" }));
    await wait(6000);
  }
  if (mine.ended || !mine.broke) return;
  result("calls", "Reconnecting", "bad", "The call worked, then broke, and didn't come back.");
  hangUp("The call was lost.");
}

async function offer({ pc, socket }, iceRestart = false) {
  if (pc.signalingState === "have-local-offer") await pc.setLocalDescription({ type: "rollback" });
  await pc.setLocalDescription(await pc.createOffer({ iceRestart }));
  socket.send(JSON.stringify({ type: "description", description: pc.localDescription }));
}

async function handle(mine, message) {
  const { pc, socket } = mine;
  if (message.type === "full") return hangUp("Two devices are already in the call.");
  if (message.type === "left") return hangUp("The other device left.");
  if (message.type === "start") {
    mine.started = performance.now();
    $("call-status").textContent = "Connecting…";
    void measure(mine);
    mine.offers = message.offer;
    if (message.offer) await offer(mine);
  } else if (message.type === "reconnect") {
    if (mine.offers && !mine.broke) await offer(mine, true);
  } else if (message.type === "description") {
    await pc.setRemoteDescription(message.description);
    if (message.description.type === "offer") {
      await pc.setLocalDescription(await pc.createAnswer());
      socket.send(JSON.stringify({ type: "description", description: pc.localDescription }));
    }
  } else if (message.type === "candidate") {
    await pc.addIceCandidate(message.candidate).catch(() => {}); // One bad route doesn't matter
  }
}

/** Which way the call goes. Says what kind of route it is, never the addresses. */
async function route(pc) {
  const stats = await pc.getStats();
  let pair;
  stats.forEach((s) => {
    if (s.type === "transport" && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId);
  });
  stats.forEach((s) => {
    if (!pair && s.type === "candidate-pair" && s.nominated && s.state === "succeeded") pair = s;
  });
  if (!pair) return null;
  const ends = [stats.get(pair.localCandidateId), stats.get(pair.remoteCandidateId)];
  const viaTailscale = ends.some(({ address = "" } = {}) => {
    const [a, b] = address.split(".").map(Number);
    return (a === 100 && b >= 64 && b < 128) || address.startsWith("fd7a:115c:a1e0:");
  });
  const kinds = ends.map((e) => e?.candidateType);
  const how = kinds.includes("relay")
    ? "through a relay server"
    : viaTailscale
      ? "over Tailscale"
      : kinds.every((k) => k === "host")
        ? "directly, on the same network"
        : "directly, across the internet or a router";
  const delay = pair.currentRoundTripTime;
  return { how, delay: delay === undefined ? "" : `, ${Math.round(delay * 1000)} ms there and back` };
}

async function measure(mine) {
  const { pc } = mine;
  let connected;
  let before = await received(pc);
  while (!mine.ended) {
    await wait(2000);
    if (mine.ended || pc.connectionState !== "connected") continue;
    connected ??= performance.now();
    const seconds = Math.round((performance.now() - connected) / 1000);
    const [now, way] = [await received(pc), await route(pc)];
    if (mine.ended) return;
    mine.got = now;
    const loss = now.packets ? ((100 * now.lost) / (now.packets + now.lost)).toFixed(1) : "0";
    const arriving = [now.sound > before.sound && "sound", now.frames > before.frames && "video"].filter(Boolean);
    if (way)
      result(
        "calls",
        "How it connected",
        way.how === "through a relay server" ? "mixed" : "good",
        `${way.how[0].toUpperCase()}${way.how.slice(1)}${way.delay}.`,
      );
    result(
      "calls",
      "Call",
      arriving.length ? "good" : "bad",
      arriving.length
        ? `Receiving ${arriving.join(" and ")}${now.width ? `, ${now.width}×${now.height}` : ""}. ${loss}% lost. Running for ${seconds} s.`
        : "Connected, but nothing is arriving.",
    );
    before = now;
  }
}

function hangUp(why) {
  if (!call) return;
  call.ended = true;
  const { pc, socket } = call;
  call = undefined;
  pc.close();
  socket.close();
  $("other").hidden = true;
  $("hear").hidden = true;
  $("theirs").srcObject = null;
  $("call").textContent = "Join the test call";
  $("call-status").textContent = why;
}

// --- Leaving the app ---
let left;
let ticks = 0;
setInterval(() => left && ticks++, 1000);

document.addEventListener("visibilitychange", async () => {
  if (document.hidden) {
    ticks = 0;
    left = { at: Date.now(), call, got: call && (await received(call.pc).catch(() => null)) };
    return;
  }
  if (!left) return;
  const { at, call: was, got } = left;
  left = undefined;
  const ran = ticks;
  const seconds = Math.round((Date.now() - at) / 1000);
  if (seconds < 3 || !stream) return;
  const kept = was?.got && got ? was.got : null;
  const during = was
    ? kept && kept.sound > got.sound
      ? "sound kept arriving"
      : "nothing was seen arriving"
    : "no call was running";
  await wait(3000);
  for (let i = 0; i < 15 && call && call === was && was.pc.connectionState !== "connected"; i++) await wait(1000);
  const lost = stream
    .getTracks()
    .filter((t) => t.readyState !== "live" || t.muted)
    .map((t) => (t.kind === "audio" ? "microphone" : "camera"));
  let camera = "";
  if (lost.includes("camera") && !$("flip").hidden) {
    try {
      await openCamera();
      camera = " The camera works again after reopening it.";
    } catch (err) {
      camera = ` The camera couldn't be reopened: ${explain(err)}`;
    }
  }
  const survived = !was || (call === was && was.pc.connectionState === "connected");
  result(
    "away",
    "Away and back",
    survived && !lost.length ? "good" : "mixed",
    `Away for ${seconds} s. The page ran for about ${ran} s of it; ${during}. ` +
      `${was ? (survived ? "The call carried on afterwards. " : "The call was lost. ") : ""}` +
      (lost.length ? `Stopped while away: ${lost.join(" and ")}.${camera}` : "Camera and microphone still work."),
  );
});
