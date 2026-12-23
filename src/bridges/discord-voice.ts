/**
 * 7.17.0: Native Discord Voice Channel Presence Engine (pure Node 24 + FFmpeg libopus).
 *
 * Lets a companion join a Discord voice channel with the owner or a group, hear per-speaker audio
 * (Discord tags every RTP stream with an SSRC mapped via OP 5 Speaking to exact user IDs), transcribe
 * utterances on VAD silence end via `speechOf(app).transcribe(...)`, run a normal companion turn, and
 * speak back in her own voice via `speechOf(app).speak(...)` + FFmpeg libopus + 20ms RTP packets
 * encrypted with Node 24's built-in `aes-256-gcm` (`aead_aes256_gcm_rtpsize`), with instant barge-in
 * cancellation when someone interrupts.
 *
 * Security & privacy invariants:
 * - Zero new npm dependencies; uses `openWebSocket` and `openUdpSocket` from `src/net-guard.ts`
 *   (strictly refused in private local mode and counted by the privacy ledger).
 * - Opt-in via `discord.voiceChannels` (off by default); joins/leaves only when requested.
 * - Zero voice audio persisted to disk (ephemeral tmpdir cleaned immediately in `finally`).
 * - Immediately disconnects if `privateLocalOn()` turns on.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onPrivateLocalChange, openUdpSocket, openWebSocket, privateLocalOn, type UdpSocket } from '../net-guard.ts';
import { videoTools } from './perception.ts';

/** Discord Voice Gateway opcodes (v4/v8). */
const VOP_IDENTIFY = 0;
const VOP_SELECT_PROTOCOL = 1;
const VOP_READY = 2;
const VOP_HEARTBEAT = 3;
const VOP_SESSION_DESCRIPTION = 4;
const VOP_SPEAKING = 5;
const VOP_HEARTBEAT_ACK = 6;
const VOP_HELLO = 8;

const VOICE_MODE = 'aead_aes256_gcm_rtpsize';
const OPUS_SAMPLE_RATE = 48_000;
const OPUS_FRAME_SAMPLES = 960; // 20ms @ 48kHz
const OPUS_SILENCE = Buffer.from([0xf8, 0xff, 0xfe]);
const VAD_SILENCE_MS = 900;
const MAX_UTTERANCE_PACKETS = 750; // ~15 seconds per utterance

export interface VoiceStatePayload {
  guild_id?: string;
  channel_id?: string | null;
  user_id?: string;
  session_id?: string;
}

export interface VoiceServerPayload {
  guild_id: string;
  token: string;
  endpoint?: string | null;
}

export interface VoiceUtterance {
  guildId: string;
  channelId: string;
  userId: string;
  wav: Buffer;
}

export interface VoiceSessionStatus {
  connected: boolean;
  guildId: string | null;
  channelId: string | null;
  speaking: boolean;
  speakers: number;
  error: string | null;
}

/**
 * Pure-Node RTP encryption for Discord's `aead_aes256_gcm_rtpsize` mode:
 * - 12-byte RTP header is used as AAD.
 * - 12-byte GCM nonce = 4-byte little-endian incrementing counter + 8 zero bytes.
 * - Packet = [12-byte RTP header] + [ciphertext] + [16-byte auth tag] + [4-byte LE nonce suffix].
 */
export function encryptVoiceRtp(header: Buffer, opus: Buffer, secretKey: Buffer, nonceCounter: number): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeUInt32LE(nonceCounter >>> 0, 0);
  const cipher = createCipheriv('aes-256-gcm', secretKey, nonce);
  cipher.setAAD(header);
  const enc = Buffer.concat([cipher.update(opus), cipher.final()]);
  const tag = cipher.getAuthTag();
  const suffix = Buffer.alloc(4);
  suffix.writeUInt32LE(nonceCounter >>> 0, 0);
  return Buffer.concat([header, enc, tag, suffix]);
}

/**
 * Pure-Node RTP decryption for Discord's `aead_aes256_gcm_rtpsize` mode.
 * Strips optional RTP CSRC entries and RFC 3550 header extensions before returning raw Opus payload.
 */
export function decryptVoiceRtp(packet: Buffer, secretKey: Buffer): { ssrc: number; sequence: number; timestamp: number; opus: Buffer } | undefined {
  if (packet.length < 12 + 16 + 4) return undefined;
  const vpxcc = packet[0];
  if ((vpxcc >> 6) !== 2) return undefined;
  const pt = packet[1] & 0x7f;
  if (pt < 96 || pt > 127) return undefined; // Ignore RTCP / keepalive packets
  const csrcCount = vpxcc & 0x0f;
  const hasExt = (vpxcc & 0x10) !== 0;
  let aadLen = 12 + csrcCount * 4;
  if (hasExt) aadLen += 4; // RFC 5285 extension header prefix sits inside AAD in rtpsize mode
  if (packet.length < aadLen + 16 + 4) return undefined;

  const aad = packet.subarray(0, aadLen);
  const suffix = packet.subarray(packet.length - 4);
  const tag = packet.subarray(packet.length - 20, packet.length - 4);
  const ciphertext = packet.subarray(aadLen, packet.length - 20);

  const nonce = Buffer.alloc(12);
  suffix.copy(nonce, 0, 0, 4);
  try {
    const decipher = createDecipheriv('aes-256-gcm', secretKey, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    let plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (hasExt) {
      const extWords = packet.readUInt16BE(12 + csrcCount * 4 + 2);
      const extBytes = extWords * 4;
      if (plain.length < extBytes) return undefined;
      plain = plain.subarray(extBytes);
    }
    return {
      ssrc: packet.readUInt32BE(8),
      sequence: packet.readUInt16BE(2),
      timestamp: packet.readUInt32BE(4),
      opus: plain,
    };
  } catch {
    return undefined;
  }
}

/** Build a minimal RFC 7845 Ogg/Opus byte stream from raw 20ms Opus frames so FFmpeg decodes them cleanly. */
export function wrapOpusAsOgg(frames: Buffer[], channels = 2): Buffer {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    crcTable[i] = r >>> 0;
  }
  const oggCrc = (buf: Buffer): number => {
    let crc = 0;
    for (let i = 0; i < buf.length; i++) crc = ((crc << 8) ^ crcTable[((crc >>> 24) ^ buf[i]) & 0xff]) >>> 0;
    return crc >>> 0;
  };
  const makePage = (headerType: number, granule: bigint, serial: number, seq: number, packets: Buffer[]): Buffer => {
    const laces: number[] = [];
    for (const p of packets) {
      let rem = p.length;
      while (rem >= 255) {
        laces.push(255);
        rem -= 255;
      }
      laces.push(rem);
    }
    const header = Buffer.alloc(27 + laces.length);
    header.write('OggS', 0, 'ascii');
    header[4] = 0; // version
    header[5] = headerType;
    header.writeBigInt64LE(granule, 6);
    header.writeUInt32LE(serial >>> 0, 14);
    header.writeUInt32LE(seq >>> 0, 18);
    header.writeUInt32LE(0, 22); // CRC placeholder
    header[26] = laces.length;
    for (let i = 0; i < laces.length; i++) header[27 + i] = laces[i];
    const page = Buffer.concat([header, ...packets]);
    page.writeUInt32LE(oggCrc(page), 22);
    return page;
  };
  const serial = 0x53415241;
  // OpusHead (19 bytes)
  const opusHead = Buffer.alloc(19);
  opusHead.write('OpusHead', 0, 'ascii');
  opusHead[8] = 1;
  opusHead[9] = channels;
  opusHead.writeUInt16LE(312, 10); // pre-skip
  opusHead.writeUInt32LE(OPUS_SAMPLE_RATE, 12);
  opusHead.writeInt16LE(0, 16);
  opusHead[18] = 0;
  // OpusTags
  const vendor = Buffer.from('Noetrel', 'ascii');
  const opusTags = Buffer.alloc(8 + 4 + vendor.length + 4);
  opusTags.write('OpusTags', 0, 'ascii');
  opusTags.writeUInt32LE(vendor.length, 8);
  vendor.copy(opusTags, 12);
  opusTags.writeUInt32LE(0, 12 + vendor.length);

  const pages: Buffer[] = [makePage(0x02, 0n, serial, 0, [opusHead]), makePage(0x00, 0n, serial, 1, [opusTags])];
  let seq = 2;
  let granule = 0n;
  for (let i = 0; i < frames.length; i += 25) {
    const chunk = frames.slice(i, i + 25);
    granule += BigInt(chunk.length * OPUS_FRAME_SAMPLES);
    const isLast = i + 25 >= frames.length;
    pages.push(makePage(isLast ? 0x04 : 0x00, granule, serial, seq++, chunk));
  }
  return Buffer.concat(pages);
}

/** Parse individual raw Opus packets out of an FFmpeg-encoded Ogg/Opus stream (skipping OpusHead & OpusTags). */
export function extractOpusPacketsFromOgg(ogg: Buffer): Buffer[] {
  const packets: Buffer[] = [];
  let pos = 0;
  let pageIdx = 0;
  let carry = Buffer.alloc(0);
  while (pos + 27 <= ogg.length) {
    if (ogg.toString('ascii', pos, pos + 4) !== 'OggS') break;
    const segCount = ogg[pos + 26];
    const tableStart = pos + 27;
    const dataStart = tableStart + segCount;
    if (dataStart > ogg.length) break;
    let cursor = dataStart;
    for (let i = 0; i < segCount; i++) {
      const len = ogg[tableStart + i];
      const seg = ogg.subarray(cursor, cursor + len);
      cursor += len;
      carry = carry.length ? Buffer.concat([carry, seg]) : Buffer.from(seg);
      if (len < 255) {
        if (pageIdx >= 2 && carry.length > 0) packets.push(carry);
        carry = Buffer.alloc(0);
      }
    }
    pos = cursor;
    pageIdx++;
  }
  return packets;
}

/** Decode raw Opus frames into a 16 kHz mono WAV buffer via FFmpeg for `speechOf(app).transcribe`. */
export async function decodeOpusFramesToWav(frames: Buffer[]): Promise<Buffer | undefined> {
  const bin = videoTools.ffmpeg();
  if (!bin || !frames.length) return undefined;
  const dir = mkdtempSync(join(tmpdir(), 'noetrel-vc-in-'));
  try {
    const oggPath = join(dir, 'in.ogg');
    const wavPath = join(dir, 'out.wav');
    writeFileSync(oggPath, wrapOpusAsOgg(frames), { mode: 0o600 });
    const res = await videoTools
      .run(bin, ['-hide_banner', '-loglevel', 'error', '-y', '-i', oggPath, '-ac', '1', '-ar', '16000', '-f', 'wav', wavPath])
      .catch(() => ({ code: 1 }));
    if (res.code !== 0) return undefined;
    return readFileSync(wavPath);
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Encode synthesized TTS audio (MP3/OGG/WAV) into 20ms 48 kHz stereo Opus frames via FFmpeg. */
export async function encodeAudioToOpusFrames(audioBytes: Buffer, ext = 'mp3'): Promise<Buffer[]> {
  const bin = videoTools.ffmpeg();
  if (!bin || !audioBytes.length) return [];
  const dir = mkdtempSync(join(tmpdir(), 'noetrel-vc-out-'));
  try {
    const inPath = join(dir, `in.${ext.replace(/[^a-z0-9]/gi, '') || 'mp3'}`);
    const outPath = join(dir, 'out.ogg');
    writeFileSync(inPath, audioBytes, { mode: 0o600 });
    const res = await videoTools
      .run(bin, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        inPath,
        '-c:a',
        'libopus',
        '-ar',
        String(OPUS_SAMPLE_RATE),
        '-ac',
        '2',
        '-frame_duration',
        '20',
        '-b:a',
        '64k',
        '-f',
        'ogg',
        outPath,
      ])
      .catch(() => ({ code: 1 }));
    if (res.code !== 0) return [];
    return extractOpusPacketsFromOgg(readFileSync(outPath));
  } catch {
    return [];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface PendingJoin {
  guildId: string;
  channelId: string;
  userId: string;
  sessionId?: string;
  token?: string;
  endpoint?: string;
}

/** Manages one active Discord Voice Channel connection for a companion's bot. */
export class DiscordVoiceSession {
  readonly #sendGateway: (payload: Record<string, unknown>) => void;
  readonly #onUtterance: (u: VoiceUtterance) => void;
  readonly #userChannels = new Map<string, { guildId: string; channelId: string }>();
  #pending: PendingJoin | null = null;
  #ws: WebSocket | null = null;
  #udp: UdpSocket | null = null;
  #hbTimer: NodeJS.Timeout | undefined;
  #ssrc = 0;
  #remoteIp = '';
  #remotePort = 0;
  #secretKey: Buffer | null = null;
  #seq = randomBytes(2).readUInt16BE(0);
  #timestamp = randomBytes(4).readUInt32BE(0);
  #nonceCounter = 1;
  #speaking = false;
  #playAbort: AbortController | null = null;
  #connected = false;
  #error: string | null = null;
  readonly #ssrcToUser = new Map<number, string>();
  readonly #buffers = new Map<number, { userId: string; frames: Buffer[]; timer?: NodeJS.Timeout }>();
  readonly #offPrivate: () => void;

  constructor(opts: { sendGateway: (payload: Record<string, unknown>) => void; onUtterance: (u: VoiceUtterance) => void }) {
    this.#sendGateway = opts.sendGateway;
    this.#onUtterance = opts.onUtterance;
    this.#offPrivate = onPrivateLocalChange((on) => {
      if (on && (this.#connected || this.#pending)) this.leave();
    });
  }

  status(): VoiceSessionStatus {
    return {
      connected: this.#connected,
      guildId: this.#pending?.guildId ?? null,
      channelId: this.#pending?.channelId ?? null,
      speaking: this.#speaking,
      speakers: this.#ssrcToUser.size,
      error: this.#error,
    };
  }

  /** Track where every user is sitting in voice channels (from GUILD_CREATE & VOICE_STATE_UPDATE). */
  observeVoiceState(st: VoiceStatePayload, botUserId?: string): void {
    if (st.user_id && st.guild_id) {
      if (st.channel_id) this.#userChannels.set(`${st.guild_id}:${st.user_id}`, { guildId: st.guild_id, channelId: st.channel_id });
      else this.#userChannels.delete(`${st.guild_id}:${st.user_id}`);
    }
    if (botUserId && st.user_id === botUserId && this.#pending && st.guild_id === this.#pending.guildId) {
      if (!st.channel_id) {
        this.#teardown(false);
        return;
      }
      this.#pending.channelId = st.channel_id;
      if (st.session_id) this.#pending.sessionId = st.session_id;
      this.#maybeConnectVoice();
    }
  }

  observeVoiceServer(ev: VoiceServerPayload): void {
    if (!this.#pending || ev.guild_id !== this.#pending.guildId) return;
    if (!ev.endpoint) {
      this.#error = 'Discord voice server disconnected.';
      this.#teardown(false);
      return;
    }
    this.#pending.token = ev.token;
    this.#pending.endpoint = ev.endpoint;
    this.#maybeConnectVoice();
  }

  /** Look up which voice channel a user is currently in within a guild. */
  channelOfUser(guildId: string, userId: string): string | undefined {
    return this.#userChannels.get(`${guildId}:${userId}`)?.channelId;
  }

  /** Ask Discord's main gateway to join a voice channel (`OP 4`). */
  join(guildId: string, channelId: string, botUserId: string): void {
    if (privateLocalOn()) {
      this.#error = 'Voice channels are paused in private local mode.';
      return;
    }
    this.#teardown(false);
    this.#error = null;
    this.#pending = { guildId, channelId, userId: botUserId };
    this.#sendGateway({
      op: 4,
      d: { guild_id: guildId, channel_id: channelId, self_mute: false, self_deaf: false },
    });
  }

  /** Leave the current voice channel cleanly. */
  leave(): void {
    const guildId = this.#pending?.guildId;
    this.#teardown(true);
    if (guildId) {
      this.#sendGateway({ op: 4, d: { guild_id: guildId, channel_id: null, self_mute: false, self_deaf: false } });
    }
  }

  dispose(): void {
    this.#offPrivate();
    this.#teardown(true);
  }

  /** Immediately stop current voice playback (barge-in when a human starts speaking). */
  stopSpeaking(): void {
    this.#playAbort?.abort();
    this.#playAbort = null;
    if (this.#speaking) {
      this.#speaking = false;
      this.#sendVoiceOp(VOP_SPEAKING, { speaking: 0, delay: 0, ssrc: this.#ssrc });
    }
  }

  /** Speak synthesized TTS audio into the connected voice channel (20ms paced Opus RTP). */
  async speakAudio(audioBytes: Buffer, ext = 'mp3'): Promise<boolean> {
    if (!this.#connected || !this.#udp || !this.#secretKey) return false;
    const frames = await encodeAudioToOpusFrames(audioBytes, ext);
    if (!frames.length) return false;
    this.stopSpeaking();
    const ctl = new AbortController();
    this.#playAbort = ctl;
    this.#speaking = true;
    this.#sendVoiceOp(VOP_SPEAKING, { speaking: 1, delay: 0, ssrc: this.#ssrc });
    try {
      const start = performance.now();
      const all = [...frames, OPUS_SILENCE, OPUS_SILENCE, OPUS_SILENCE];
      for (let i = 0; i < all.length; i++) {
        if (ctl.signal.aborted || !this.#connected || !this.#udp || !this.#secretKey) return false;
        const header = Buffer.alloc(12);
        header[0] = 0x80;
        header[1] = 0x78;
        header.writeUInt16BE(this.#seq & 0xffff, 2);
        header.writeUInt32BE(this.#timestamp >>> 0, 4);
        header.writeUInt32BE(this.#ssrc >>> 0, 8);
        this.#seq = (this.#seq + 1) & 0xffff;
        this.#timestamp = (this.#timestamp + OPUS_FRAME_SAMPLES) >>> 0;
        const packet = encryptVoiceRtp(header, all[i], this.#secretKey, this.#nonceCounter++);
        this.#udp.send(packet, this.#remotePort, this.#remoteIp);
        const nextDue = start + (i + 1) * 20;
        const waitMs = nextDue - performance.now();
        if (waitMs > 1) await new Promise((r) => setTimeout(r, waitMs));
      }
      return true;
    } finally {
      if (this.#playAbort === ctl) this.#playAbort = null;
      this.#speaking = false;
      if (this.#connected) this.#sendVoiceOp(VOP_SPEAKING, { speaking: 0, delay: 0, ssrc: this.#ssrc });
    }
  }

  #maybeConnectVoice(): void {
    const p = this.#pending;
    if (!p?.sessionId || !p.token || !p.endpoint || this.#ws) return;
    const host = p.endpoint.replace(/^wss?:\/\//i, '').replace(/\/.*$/, '');
    try {
      const ws = openWebSocket(`wss://${host}/?v=4`);
      this.#ws = ws;
      ws.addEventListener('open', () => {
        this.#sendVoiceOp(VOP_IDENTIFY, {
          server_id: p.guildId,
          user_id: p.userId,
          session_id: p.sessionId,
          token: p.token,
        });
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as { op: number; d?: Record<string, unknown> };
          void this.#handleVoiceOp(msg.op, msg.d ?? {});
        } catch {
          /* ignore malformed frame */
        }
      });
      ws.addEventListener('close', () => {
        if (this.#ws === ws) this.#teardown(false);
      });
      ws.addEventListener('error', () => {
        this.#error = 'Voice WebSocket error.';
      });
    } catch (err) {
      this.#error = (err as Error).message;
    }
  }

  async #handleVoiceOp(op: number, d: Record<string, unknown>): Promise<void> {
    if (op === VOP_HELLO) {
      const interval = Math.max(5000, Number(d.heartbeat_interval ?? 15_000));
      clearInterval(this.#hbTimer);
      this.#hbTimer = setInterval(() => this.#sendVoiceOp(VOP_HEARTBEAT, Date.now()), interval);
      this.#hbTimer.unref?.();
      return;
    }
    if (op === VOP_HEARTBEAT_ACK) return;
    if (op === VOP_READY) {
      this.#ssrc = Number(d.ssrc ?? 0);
      this.#remoteIp = String(d.ip ?? '');
      this.#remotePort = Number(d.port ?? 0);
      const modes = Array.isArray(d.modes) ? (d.modes as string[]) : [];
      if (!modes.includes(VOICE_MODE)) {
        this.#error = `Discord voice server does not advertise ${VOICE_MODE}.`;
        this.#teardown(false);
        return;
      }
      await this.#startUdpDiscovery();
      return;
    }
    if (op === VOP_SESSION_DESCRIPTION) {
      const rawKey = Array.isArray(d.secret_key) ? Buffer.from(d.secret_key as number[]) : null;
      if (!rawKey || rawKey.length !== 32) {
        this.#error = 'Invalid Discord voice secret key.';
        return;
      }
      this.#secretKey = rawKey;
      this.#connected = true;
      this.#error = null;
      return;
    }
    if (op === VOP_SPEAKING) {
      const ssrc = Number(d.ssrc ?? 0);
      const userId = String(d.user_id ?? '');
      if (ssrc && userId) {
        this.#ssrcToUser.set(ssrc, userId);
        // Barge-in: if another real user starts speaking while she is speaking, stop playback cleanly!
        if (Number(d.speaking ?? 0) > 0 && userId !== this.#pending?.userId && this.#speaking) {
          this.stopSpeaking();
        }
      }
    }
  }

  async #startUdpDiscovery(): Promise<void> {
    if (!this.#remoteIp || !this.#remotePort) return;
    const sock = await openUdpSocket(this.#remoteIp, this.#remotePort, 'discord voice');
    this.#udp = sock;
    let discovered = false;
    sock.on('message', (msg) => {
      if (!discovered && msg.length >= 74 && msg.readUInt16BE(0) === 2) {
        discovered = true;
        const ipEnd = msg.indexOf(0, 8);
        const myIp = msg.toString('ascii', 8, ipEnd > 8 ? ipEnd : 72);
        const myPort = msg.readUInt16BE(72);
        this.#sendVoiceOp(VOP_SELECT_PROTOCOL, {
          protocol: 'udp',
          data: { address: myIp, port: myPort, mode: VOICE_MODE },
        });
        return;
      }
      if (!this.#secretKey || !this.#pending) return;
      const decoded = decryptVoiceRtp(msg, this.#secretKey);
      if (!decoded || !decoded.opus.length) return;
      const userId = this.#ssrcToUser.get(decoded.ssrc);
      if (!userId || userId === this.#pending.userId) return;
      this.#collectFrame(decoded.ssrc, userId, decoded.opus);
    });
    sock.on('error', (err) => {
      this.#error = err.message;
    });
    // Send 74-byte Discord IP Discovery request (type = 0x0001, length = 70, ssrc)
    const req = Buffer.alloc(74);
    req.writeUInt16BE(1, 0);
    req.writeUInt16BE(70, 2);
    req.writeUInt32BE(this.#ssrc >>> 0, 4);
    sock.send(req, this.#remotePort, this.#remoteIp);
  }

  #collectFrame(ssrc: number, userId: string, opus: Buffer): void {
    // Ignore 3-byte Opus silence frames at the start of an utterance
    if (opus.equals(OPUS_SILENCE) && !this.#buffers.has(ssrc)) return;
    let slot = this.#buffers.get(ssrc);
    if (!slot) {
      slot = { userId, frames: [] };
      this.#buffers.set(ssrc, slot);
    }
    if (slot.frames.length < MAX_UTTERANCE_PACKETS) slot.frames.push(Buffer.from(opus));
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = setTimeout(() => void this.#flushSpeaker(ssrc), VAD_SILENCE_MS);
    slot.timer.unref?.();
    if (slot.frames.length >= MAX_UTTERANCE_PACKETS) {
      clearTimeout(slot.timer);
      void this.#flushSpeaker(ssrc);
    }
  }

  async #flushSpeaker(ssrc: number): Promise<void> {
    const slot = this.#buffers.get(ssrc);
    this.#buffers.delete(ssrc);
    if (!slot || slot.frames.length < 8 || !this.#pending) return; // Skip <160ms noise bursts
    const { guildId, channelId } = this.#pending;
    const wav = await decodeOpusFramesToWav(slot.frames);
    if (wav && wav.length > 100) {
      this.#onUtterance({ guildId, channelId, userId: slot.userId, wav });
    }
  }

  #sendVoiceOp(op: number, d: unknown): void {
    try {
      if (this.#ws && this.#ws.readyState === 1) this.#ws.send(JSON.stringify({ op, d }));
    } catch {
      /* ignore closed socket */
    }
  }

  #teardown(clearPending: boolean): void {
    this.stopSpeaking();
    clearInterval(this.#hbTimer);
    this.#hbTimer = undefined;
    for (const b of this.#buffers.values()) if (b.timer) clearTimeout(b.timer);
    this.#buffers.clear();
    this.#ssrcToUser.clear();
    try {
      this.#ws?.close();
    } catch { /* ignore */ }
    this.#ws = null;
    try {
      this.#udp?.close();
    } catch { /* ignore */ }
    this.#udp = null;
    this.#secretKey = null;
    this.#connected = false;
    if (clearPending) this.#pending = null;
  }
}
