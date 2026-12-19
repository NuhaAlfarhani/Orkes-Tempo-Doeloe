require("dotenv").config();
const fs = require("fs");
const path = require("path");
const {
  ActionRowBuilder,
  ActivityType,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  ModalBuilder,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require("discord.js");
const { LavalinkManager } = require("lavalink-client");

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

const nodes = [
  {
    id: "main-node",
    host: process.env.LAVALINK_HOST || "localhost",
    port: Number(process.env.LAVALINK_PORT) || 2333,
    authorization: process.env.LAVALINK_PASSWORD || "youshallnotpass",
    secure: process.env.LAVALINK_SECURE === "true",
    requestSignalTimeoutMS: 15_000,
    retryAmount: 100,
    retryDelay: 30_000,
  },
];

// Opsional: node cadangan kalau node utama lagi down/restart
if (process.env.LAVALINK_HOST_2) {
  nodes.push({
    id: "backup-node",
    host: process.env.LAVALINK_HOST_2,
    port: Number(process.env.LAVALINK_PORT_2) || 443,
    authorization: process.env.LAVALINK_PASSWORD_2 || "youshallnotpass",
    secure: process.env.LAVALINK_SECURE_2 === "true",
    requestSignalTimeoutMS: 15_000,
    retryAmount: 100,
    retryDelay: 30_000,
  });
}

client.lavalink = new LavalinkManager({
  nodes,
  sendToShard: (guildId, payload) => {
    const guild = client.guilds.cache.get(guildId);
    if (guild) guild.shard.send(payload);
  },
  autoSkip: true,
  client: {
    id: "0",
    username: "MusicBot",
  },
  playerOptions: {
    defaultSearchPlatform: "ytsearch",
  },
});

const FILE_SESI = path.join(__dirname, "session.json");
const BATAS_UMUR_SESI_MS = 5 * 60 * 1000; // Sesi dianggap basi kalau bot mati lebih dari 5 menit

const pesanTerakhir = new Map();
const daftarPlayNext = new Map();
const cacheLirik = new Map();
const voiceChannelTerakhir = new Map();

const WAKTU_VC_KOSONG_MS = 60 * 1000; // 1 menit
const WAKTU_IDLE_MS = 3 * 60 * 1000;  // 3 menit
const WAKTU_CACHE_LIRIK_MS = 10 * 60 * 1000; // 10 menit

const timerKosong = new Map(); // guildId -> { timeout, autoPaused }
const timerIdle = new Map();   // guildId -> timeout

let sedangShutdown = false;
let sudahPulihkanSesi = false;

function batalTimerKosong(guildId) {
  const data = timerKosong.get(guildId);
  if (data) {
    clearTimeout(data.timeout);
    timerKosong.delete(guildId);
  }
  return data;
}

function batalTimerIdle(guildId) {
  const timeout = timerIdle.get(guildId);
  if (timeout) {
    clearTimeout(timeout);
    timerIdle.delete(guildId);
  }
}

function mulaiTimerIdle(player) {
  batalTimerIdle(player.guildId);

  const timeout = setTimeout(async () => {
    timerIdle.delete(player.guildId);
    const activePlayer = client.lavalink.getPlayer(player.guildId);
    if (!activePlayer || activePlayer.playing || activePlayer.queue.tracks.length > 0) return;

    const channel = client.channels.cache.get(activePlayer.textChannelId);
    await activePlayer.destroy();

    if (channel) {
      channel
        .send("💤 Antrean kosong dan nggak ada aktivitas selama 3 menit. Bot keluar otomatis biar hemat resource.")
        .catch(() => {});
    }
  }, WAKTU_IDLE_MS);

  timerIdle.set(player.guildId, timeout);
}

// --- Daftar Slash Commands ---
const commands = [
  new SlashCommandBuilder()
    .setName("play")
    .setDescription("Putar lagu dari judul atau link YouTube / YT Music / Spotify")
    .addStringOption((opt) =>
      opt
        .setName("lagu")
        .setDescription("Judul lagu atau link")
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("lyrics")
    .setDescription("Tampilkan lirik lagu yang sedang diputar (otomatis aksara Latin)")
    .addStringOption((opt) =>
      opt
        .setName("tampilan")
        .setDescription("Tampilkan ke semua orang di chat atau hanya ke kamu")
        .addChoices(
          { name: "Private (hanya aku yang lihat)", value: "private" },
          { name: "Public (tampilkan di chat)", value: "public" }
        )
        .setRequired(false)
    )
    .addStringOption((opt) =>
      opt
        .setName("judul")
        .setDescription("Cari judul lagu manual (kosongkan untuk lagu yang sedang diputar)")
        .setRequired(false)
    )
    .addBooleanOption((opt) =>
      opt
        .setName("latin")
        .setDescription("Ubah aksara Jepang/Korea/Mandarin/dll. ke huruf Latin (default: ya)")
        .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName("jump")
    .setDescription("Lompat langsung ke urutan lagu tertentu di antrean")
    .addIntegerOption((opt) =>
      opt
        .setName("nomor")
        .setDescription("Nomor urutan lagu tujuan (cek di /queue)")
        .setMinValue(1)
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("move")
    .setDescription("Pindahkan posisi lagu di antrean")
    .addIntegerOption((opt) =>
      opt
        .setName("dari")
        .setDescription("Nomor urutan lagu yang mau dipindah (cek di /queue)")
        .setMinValue(1)
        .setRequired(true)
    )
    .addIntegerOption((opt) =>
      opt
        .setName("ke")
        .setDescription("Nomor urutan tujuan")
        .setMinValue(1)
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("pause")
    .setDescription("Jeda atau lanjutkan lagu yang sedang diputar"),
  new SlashCommandBuilder()
    .setName("skip")
    .setDescription("Lewati lagu yang sedang diputar"),
  new SlashCommandBuilder()
    .setName("shuffle")
    .setDescription("Acak urutan antrean lagu"),
  new SlashCommandBuilder()
    .setName("queue")
    .setDescription("Lihat daftar antrean / playlist")
    .addIntegerOption((opt) =>
      opt
        .setName("halaman")
        .setDescription("Nomor halaman antrean")
        .setMinValue(1)
        .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName("stop")
    .setDescription("Hentikan musik dan keluarkan bot dari voice channel"),
  new SlashCommandBuilder()
    .setName("help")
    .setDescription("Lihat daftar seluruh command dan cara pakainya"),
].map((cmd) => cmd.toJSON());

// --- Fungsi Bantuan ---
function formatDurasi(track) {
  const ms = track?.info?.duration ?? track?.info?.length;
  const isStream = Boolean(track?.info?.isStream);
  if (isStream || !ms) return "LIVE";

  const totalDetik = Math.floor(ms / 1000);
  const jam = Math.floor(totalDetik / 3600);
  const menit = Math.floor((totalDetik % 3600) / 60);
  const detik = totalDetik % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return jam > 0 ? `${jam}:${pad(menit)}:${pad(detik)}` : `${menit}:${pad(detik)}`;
}

function potongTeks(teks, max = 65) {
  if (!teks) return "-";
  return teks.length > max ? `${teks.slice(0, max - 3)}...` : teks;
}

const STATUS_IDLE = "Open Req 24 jam, no VCS (Voice Chat Sepi)";

function setStatusIdle() {
  if (!client.user) return;
  client.user.setPresence({
    activities: [
      {
        name: STATUS_IDLE,
        state: STATUS_IDLE,
        type: ActivityType.Custom,
      },
    ],
    status: "online",
  });
}

function setStatusLagu(track, paused = false) {
  if (!client.user || !track) return;
  const judul = track.info.title || "Lagu Tanpa Judul";
  const artis = track.info.author || "Unknown";

  if (paused) {
    const teks = potongTeks(`⏸️ Dijeda: ${judul} — ${artis}`, 120);
    return client.user.setPresence({
      activities: [
        {
          name: teks,
          state: teks,
          type: ActivityType.Custom,
        },
      ],
      status: "idle",
    });
  }

  const teks = potongTeks(`${judul} — ${artis}`, 120);
  client.user.setPresence({
    activities: [
      {
        name: teks,
        type: ActivityType.Listening,
      },
    ],
    status: "dnd",
  });
}

function resetStatusJikaSepi(excludeGuildId = null) {
  let fallbackPaused = null;
  for (const p of client.lavalink.players.values()) {
    if (p.guildId === excludeGuildId || !p.queue.current) continue;
    if (p.playing && !p.paused) return setStatusLagu(p.queue.current, false);
    if (p.paused && !fallbackPaused) fallbackPaused = p.queue.current;
  }
  if (fallbackPaused) return setStatusLagu(fallbackPaused, true);
  setStatusIdle();
}

async function setStatusVoiceChannel(channelId, teks = "") {
  if (!channelId) return;
  try {
    await client.rest.put(`/channels/${channelId}/voice-status`, {
      body: { status: teks ? potongTeks(teks, 100) : "" },
    });
  } catch (err) {
    console.error("Gagal update status voice channel:", err.message);
  }
}

function updateStatusVoice(player, track, paused = false) {
  if (!player) return;
  const channelId = player.voiceChannelId || voiceChannelTerakhir.get(player.guildId);
  if (!channelId) return;

  if (!track) {
    voiceChannelTerakhir.delete(player.guildId);
    return setStatusVoiceChannel(channelId, "");
  }

  voiceChannelTerakhir.set(player.guildId, channelId);
  const judul = track.info.title || "Lagu Tanpa Judul";
  const artis = track.info.author || "Unknown";
  const prefix = paused ? "⏸️ Dijeda:" : "🎵";
  return setStatusVoiceChannel(channelId, `${prefix} ${judul} — ${artis}`);
}

// --- Sistem Auto-Resume Saat Update / Restart ---
function serialisasiTrack(track) {
  if (!track) return null;
  return {
    encoded: track.encoded || null,
    info: {
      title: track.info?.title || "",
      author: track.info?.author || "",
      uri: track.info?.uri || null,
      identifier: track.info?.identifier || null,
      duration: track.info?.duration ?? track.info?.length ?? 0,
      isStream: Boolean(track.info?.isStream),
      artworkUrl: track.info?.artworkUrl || null,
      sourceName: track.info?.sourceName || null,
    },
    requesterId: track.requester?.id || null,
  };
}

function kumpulkanDataSesiAktif() {
  const hasil = {};
  for (const player of client.lavalink.players.values()) {
    if (!player.queue.current) continue;
    const current = serialisasiTrack(player.queue.current);
    if (!current) continue;

    hasil[player.guildId] = {
      guildId: player.guildId,
      voiceChannelId: player.voiceChannelId,
      textChannelId: player.textChannelId,
      volume: player.volume ?? 100,
      paused: Boolean(player.paused),
      position: Number(player.position) || 0,
      current,
      tracks: player.queue.tracks.map(serialisasiTrack).filter(Boolean),
      notifMessageId: null,
      savedAt: Date.now(),
    };
  }
  return hasil;
}

function tulisFileSesi(dataSesi) {
  try {
    if (!dataSesi || Object.keys(dataSesi).length === 0) {
      if (fs.existsSync(FILE_SESI)) fs.unlinkSync(FILE_SESI);
      return;
    }
    fs.writeFileSync(FILE_SESI, JSON.stringify(dataSesi, null, 2), "utf8");
  } catch (err) {
    console.error("Gagal menulis session.json:", err.message);
  }
}

function simpanSesiOtomatis() {
  if (sedangShutdown) return;
  const dataSesi = kumpulkanDataSesiAktif();
  tulisFileSesi(dataSesi);
}

async function bangunUlangDaftarTrack(node, daftarItem) {
  const hasil = new Array(daftarItem.length).fill(null);
  const indexEncoded = [];
  const stringEncoded = [];

  daftarItem.forEach((item, idx) => {
    if (item?.encoded) {
      indexEncoded.push(idx);
      stringEncoded.push(item.encoded);
    }
  });

  // Decode massal via Lavalink (cepat & hanya 1 request)
  if (stringEncoded.length > 0) {
    try {
      const decoded = await node.decode.multipleTracks(stringEncoded, null);
      if (Array.isArray(decoded)) {
        decoded.forEach((track, i) => {
          const idxAsli = indexEncoded[i];
          const item = daftarItem[idxAsli];
          if (track) {
            track.requester = item.requesterId ? { id: item.requesterId } : null;
            hasil[idxAsli] = track;
          }
        });
      }
    } catch {
      // Fallback bangun track lokal jika endpoint decode gagal
      indexEncoded.forEach((idxAsli) => {
        const item = daftarItem[idxAsli];
        const requester = item.requesterId ? { id: item.requesterId } : null;
        if (client.lavalink.utils?.buildTrack) {
          hasil[idxAsli] = client.lavalink.utils.buildTrack(
            { encoded: item.encoded, info: item.info },
            requester
          );
        }
      });
    }
  }

  // Untuk track yang belum ter-resolve (misal sisa playlist Spotify)
  for (let i = 0; i < daftarItem.length; i++) {
    if (hasil[i]) continue;
    const item = daftarItem[i];
    if (!item?.info) continue;
    const requester = item.requesterId ? { id: item.requesterId } : null;
    if (client.lavalink.utils?.buildUnresolvedTrack) {
      hasil[i] = client.lavalink.utils.buildUnresolvedTrack(item.info, requester);
    }
  }

  return hasil.filter(Boolean);
}

async function pulihkanSesi(node) {
  if (sudahPulihkanSesi) return;
  sudahPulihkanSesi = true;

  if (!fs.existsSync(FILE_SESI)) return;

  let dataSesi;
  try {
    dataSesi = JSON.parse(fs.readFileSync(FILE_SESI, "utf8"));
  } catch (err) {
    console.error("Gagal membaca session.json:", err.message);
    return;
  } finally {
    // Hapus file langsung supaya tidak looping jika ada error
    try {
      fs.unlinkSync(FILE_SESI);
    } catch {}
  }

  for (const sesi of Object.values(dataSesi)) {
    try {
      if (!sesi?.savedAt || Date.now() - sesi.savedAt > BATAS_UMUR_SESI_MS) {
        continue;
      }

      const guild =
        client.guilds.cache.get(sesi.guildId) ||
        (await client.guilds.fetch(sesi.guildId).catch(() => null));
      if (!guild) continue;

      const voiceChannel =
        guild.channels.cache.get(sesi.voiceChannelId) ||
        (await guild.channels.fetch(sesi.voiceChannelId).catch(() => null));
      const textChannel =
        guild.channels.cache.get(sesi.textChannelId) ||
        (await guild.channels.fetch(sesi.textChannelId).catch(() => null));

      const updateNotif = async (pesanBaru) => {
        if (!textChannel) return;
        let msg = null;
        if (sesi.notifMessageId) {
          msg = await textChannel.messages
            .fetch(sesi.notifMessageId)
            .then((m) => m.edit(pesanBaru))
            .catch(() => null);
        }
        if (!msg) {
          msg = await textChannel.send(pesanBaru).catch(() => null);
        }
        if (msg) {
          setTimeout(() => msg.delete().catch(() => {}), 10000);
        }
      };

      // Kalau pas bot nyala semua member sudah keluar VC, batal masuk biar hemat resource
      const jumlahMember = voiceChannel
        ? voiceChannel.members.filter((m) => !m.user.bot).size
        : 0;
      if (!voiceChannel || jumlahMember === 0) {
        await setStatusVoiceChannel(sesi.voiceChannelId, "");
        await updateNotif(
          "✅ Bot udah selesai update, tapi voice channel-nya udah kosong jadi pemutaran dibatalin."
        );
        continue;
      }

      const semuaItem = [sesi.current, ...(sesi.tracks || [])].filter(Boolean);
      const daftarTrack = await bangunUlangDaftarTrack(node, semuaItem);
      if (!daftarTrack.length) continue;

      const [laguUtama, ...sisaAntrean] = daftarTrack;

      const player = client.lavalink.createPlayer({
        guildId: sesi.guildId,
        voiceChannelId: sesi.voiceChannelId,
        textChannelId: sesi.textChannelId,
        selfDeaf: true,
        volume: sesi.volume ?? 100,
      });

      if (!player.connected) await player.connect();

      if (sisaAntrean.length > 0) {
        await player.queue.add(sisaAntrean);
      }

      const playOptions = {
        clientTrack: laguUtama,
        paused: Boolean(sesi.paused),
      };
      if (!laguUtama.info?.isStream && sesi.position > 0) {
        playOptions.position = sesi.position;
      }

      await player.play(playOptions);

      if (sesi.paused) {
        updatePanelAktif(player);
        setStatusLagu(laguUtama, true);
        updateStatusVoice(player, laguUtama, true);
      }

      await updateNotif(
        `✅ Update beres! Melanjutkan **${laguUtama.info.title}** di menit \`${formatDurasi({ info: { duration: sesi.position, isStream: laguUtama.info?.isStream } })}\` (+${sisaAntrean.length} lagu di antrean).`
      );
    } catch (err) {
      console.error(`Gagal memulihkan sesi guild ${sesi?.guildId}:`, err);
    }
  }
}

async function tanganiShutdown(sinyal) {
  if (sedangShutdown) return;
  sedangShutdown = true;
  console.log(`Menerima sinyal ${sinyal}, mengamankan sesi musik sebelum restart...`);

  for (const guildId of timerKosong.keys()) batalTimerKosong(guildId);
  for (const guildId of timerIdle.keys()) batalTimerIdle(guildId);

  const dataSesi = kumpulkanDataSesiAktif();
  const daftarGuild = Object.keys(dataSesi);

  if (daftarGuild.length === 0) {
    tulisFileSesi({});
    client.destroy();
    process.exit(0);
  }

  // Simpan dulu ke disk SEBELUM kirim pesan (jaga-jaga kalau proses keburu diputus paksa)
  tulisFileSesi(dataSesi);

  const pekerjaan = daftarGuild.map(async (guildId) => {
    const player = client.lavalink.getPlayer(guildId);
    if (!player) return;

    // Pause lagu langsung biar nggak bocor audio saat transisi
    if (player.playing && !player.paused) {
      await player.pause().catch(() => {});
    }

    // Hapus panel Now Playing lama
    const oldMsg = pesanTerakhir.get(guildId);
    if (oldMsg) {
      await oldMsg.delete().catch(() => {});
      pesanTerakhir.delete(guildId);
    }

    // Kirim pesan izin update ke channel
    const textChannel = client.channels.cache.get(player.textChannelId);
    if (textChannel) {
      const notifMsg = await textChannel
        .send(
          "⏳ Tunggu bentar yak, bot lagi update. Bentar kok, sumpah! *(Playlist & posisi detik lagu udah diamanin)*"
        )
        .catch(() => null);

      if (notifMsg) {
        dataSesi[guildId].notifMessageId = notifMsg.id;
      }
    }
  });

  // Beri batas waktu maksimal 3.5 detik supaya proses sempat keluar rapi sebelum SIGKILL
  await Promise.race([
    Promise.allSettled(pekerjaan),
    new Promise((resolve) => setTimeout(resolve, 3500)),
  ]);

  // Simpan ulang dengan notifMessageId supaya bisa diedit pas bot nyala lagi
  tulisFileSesi(dataSesi);

  client.destroy();
  process.exit(0);
}

process.on("SIGINT", () => tanganiShutdown("SIGINT"));
process.on("SIGTERM", () => tanganiShutdown("SIGTERM"));
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err);
});

// Backup snapshot berkala tiap 15 detik selama ada lagu yang jalan
setInterval(simpanSesiOtomatis, 15000).unref();

// --- Fungsi Lirik & Romanisasi ---
const REGEX_NON_LATIN =
  /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f\u0900-\u097f]/;

function mengandungNonLatin(teks) {
  return REGEX_NON_LATIN.test(teks || "");
}

function deteksiBahasaNonLatin(teks) {
  if (/[\u3040-\u30ff]/.test(teks)) return "ja";
  if (/[\uac00-\ud7af]/.test(teks)) return "ko";
  if (/[\u4e00-\u9fff]/.test(teks)) return "zh-CN";
  if (/[\u0e00-\u0e7f]/.test(teks)) return "th";
  if (/[\u0400-\u04ff]/.test(teks)) return "ru";
  if (/[\u0600-\u06ff]/.test(teks)) return "ar";
  if (/[\u0900-\u097f]/.test(teks)) return "hi";
  return "auto";
}

function bersihkanJudulLagu(judul) {
  if (!judul) return "";
  return judul
    .replace(/\[[^\]]*(official|mv|m\/v|lyric|audio|video|hd|4k|live|ver\.?|version|sub|color coded)[^\]]*\]/gi, "")
    .replace(/\([^)]*(official|mv|m\/v|lyric|audio|video|hd|4k|live|ver\.?|version|sub|color coded)[^)]*\)/gi, "")
    .replace(/【[^】]*】/g, "")
    .replace(/\b(official\s*(music\s*)?video|official\s*audio|lyric\s*video|lyrics?)\b/gi, "")
    .replace(/\s*\|\s*.*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function bersihkanNamaArtis(artis) {
  if (!artis) return "";
  return artis
    .replace(/\s*-\s*Topic$/i, "")
    .replace(/\b(VEVO|Official)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function bagiTeksPerBlok(teks, maxKarakter = 1800) {
  const baris = teks.split("\n");
  const hasil = [];
  let buffer = "";

  for (const b of baris) {
    const potonganBaris = b.length > maxKarakter ? `${b.slice(0, maxKarakter - 3)}...` : b;
    if (buffer.length + potonganBaris.length + 1 > maxKarakter) {
      if (buffer.trim()) hasil.push(buffer.trim());
      buffer = potonganBaris;
    } else {
      buffer = buffer ? `${buffer}\n${potonganBaris}` : potonganBaris;
    }
  }
  if (buffer.trim()) hasil.push(buffer.trim());
  return hasil.length ? hasil : ["*(Lirik kosong)*"];
}

async function ubahKeAksaraLatin(teks) {
  if (!mengandungNonLatin(teks)) return teks;

  const sl = deteksiBahasaNonLatin(teks);
  const potongan = bagiTeksPerBlok(teks, 900);
  const hasilPotongan = [];

  for (const bagian of potongan) {
    if (!mengandungNonLatin(bagian)) {
      hasilPotongan.push(bagian);
      continue;
    }

    try {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=en&dt=rm`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body: new URLSearchParams({ q: bagian }).toString(),
        signal: AbortSignal.timeout(6000),
      });

      if (!res.ok) {
        hasilPotongan.push(bagian);
        continue;
      }

      const data = await res.json();
      const latin = Array.isArray(data?.[0])
        ? data[0]
            .map((item) => (typeof item?.[3] === "string" ? item[3] : ""))
            .filter(Boolean)
            .join("\n")
        : "";

      hasilPotongan.push(latin.trim() || bagian);
    } catch {
      hasilPotongan.push(bagian);
    }
  }

  return hasilPotongan.join("\n\n");
}

function ekstrakLirikDariItem(item) {
  if (item?.plainLyrics && item.plainLyrics.trim()) {
    return item.plainLyrics.trim();
  }
  if (item?.syncedLyrics && item.syncedLyrics.trim()) {
    return item.syncedLyrics
      .replace(/^\[\d{2}:\d{2}(?:\.\d{2,3})?\]\s*/gm, "")
      .trim();
  }
  return null;
}

async function queryLrclib(q) {
  const url = `https://lrclib.net/api/search?q=${encodeURIComponent(q)}`;
  const res = await fetch(url, {
    headers: { "User-Agent": "OrkesTempoDoeloeBot/1.0 (Discord Music Bot)" },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return [];
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

async function cariLirikLagu(judulMentah, artisMentah = "", durasiMs = null) {
  const judulBersih = bersihkanJudulLagu(judulMentah);
  const artisBersih = bersihkanNamaArtis(artisMentah);

  const kandidatQuery = [];
  const tambahQuery = (q) => {
    const bersih = q.replace(/\s+/g, " ").trim();
    if (bersih && !kandidatQuery.includes(bersih)) kandidatQuery.push(bersih);
  };

  const judulSudahAdaArtis =
    artisBersih && judulBersih.toLowerCase().includes(artisBersih.toLowerCase());

  if (artisBersih && !judulSudahAdaArtis && !judulBersih.includes(" - ")) {
    tambahQuery(`${judulBersih} ${artisBersih}`);
  }
  tambahQuery(judulBersih);

  if (judulBersih.includes(" - ")) {
    const bagian = judulBersih.split(" - ").map((s) => s.trim()).filter(Boolean);
    if (bagian.length >= 2) {
      tambahQuery(`${bagian[1]} ${bagian[0]}`);
      tambahQuery(bagian[1]);
    }
  }

  for (const q of kandidatQuery) {
    try {
      const hasil = await queryLrclib(q);
      const valid = hasil.filter((item) => ekstrakLirikDariItem(item));
      if (!valid.length) continue;

      if (durasiMs && durasiMs > 0) {
        valid.sort((a, b) => {
          const diffA = a.duration ? Math.abs(a.duration * 1000 - durasiMs) : Infinity;
          const diffB = b.duration ? Math.abs(b.duration * 1000 - durasiMs) : Infinity;
          return diffA - diffB;
        });
      }

      const terpilih = valid[0];
      const teksAsli = ekstrakLirikDariItem(terpilih);
      if (!teksAsli) continue;

      return {
        judul: terpilih.trackName || judulBersih,
        artis: terpilih.artistName || artisBersih || "-",
        teksAsli,
      };
    } catch {
      continue;
    }
  }

  return null;
}

function simpanCacheLirik(token, data) {
  cacheLirik.set(token, data);
  setTimeout(() => cacheLirik.delete(token), WAKTU_CACHE_LIRIK_MS);
}

function buatPesanLirik(token, halamanDiminta = 1) {
  const data = cacheLirik.get(token);
  if (!data) return null;

  const daftarHalaman =
    data.modeLatin && data.halamanLatin ? data.halamanLatin : data.halamanAsli;
  const totalHalaman = daftarHalaman.length;
  const halaman = Math.min(Math.max(1, halamanDiminta), totalHalaman);
  data.halaman = halaman;

  const labelMode = data.nonLatin
    ? data.modeLatin
      ? "Aksara Latin"
      : "Aksara Asli"
    : "Standar";

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(`📝 ${potongTeks(data.judul, 200)}`)
    .setDescription(daftarHalaman[halaman - 1])
    .setFooter({
      text: `${data.artis} • Halaman ${halaman}/${totalHalaman} • ${labelMode} • Sumber: LRCLIB`,
    });

  if (data.thumbnail) {
    embed.setThumbnail(data.thumbnail);
  }

  const tombol = [];

  if (totalHalaman > 1) {
    tombol.push(
      new ButtonBuilder()
        .setCustomId(`lyrics_page_${token}_${halaman - 1}`)
        .setLabel("Sebelumnya")
        .setEmoji("◀️")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(halaman <= 1),
      new ButtonBuilder()
        .setCustomId(`lyrics_page_${token}_${halaman + 1}`)
        .setLabel("Berikutnya")
        .setEmoji("▶️")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(halaman >= totalHalaman)
    );
  }

  if (data.nonLatin) {
    tombol.push(
      new ButtonBuilder()
        .setCustomId(`lyrics_toggle_${token}`)
        .setLabel(data.modeLatin ? "Aksara Asli" : "Aksara Latin")
        .setEmoji("🔤")
        .setStyle(ButtonStyle.Secondary)
    );
  }

  if (!data.isPublic) {
    tombol.push(
      new ButtonBuilder()
        .setCustomId(`lyrics_share_${token}`)
        .setLabel(data.sudahDibagikan ? "Sudah Dibagikan" : "Tampilkan di Chat")
        .setEmoji("📢")
        .setStyle(data.sudahDibagikan ? ButtonStyle.Secondary : ButtonStyle.Primary)
        .setDisabled(Boolean(data.sudahDibagikan))
    );
  }

  return {
    embeds: [embed],
    components: tombol.length ? [new ActionRowBuilder().addComponents(tombol)] : [],
  };
}

async function prosesTampilkanLirik(interaction, { track = null, judulManual = null, isPublic = false, pakeLatin = true }) {
  await interaction.deferReply(isPublic ? {} : { flags: MessageFlags.Ephemeral });

  const judulCari = judulManual || track?.info?.title;
  const artisCari = judulManual ? "" : track?.info?.author || "";
  const durasiCari = judulManual ? null : track?.info?.duration ?? track?.info?.length ?? null;

  const hasil = await cariLirikLagu(judulCari, artisCari, durasiCari);
  if (!hasil) {
    return interaction.editReply(
      `Lirik untuk **${judulCari}** nggak ketemu. Coba cari manual pakai \`/lyrics judul:<judul lagu>\` tanpa embel-embel remix/MV.`
    );
  }

  const nonLatin = mengandungNonLatin(hasil.teksAsli);
  let teksLatin = null;

  if (nonLatin) {
    teksLatin = await ubahKeAksaraLatin(hasil.teksAsli);
  }

  const token = interaction.id;
  simpanCacheLirik(token, {
    judul: hasil.judul,
    artis: hasil.artis,
    thumbnail: !judulManual ? track?.info?.artworkUrl || null : null,
    halamanAsli: bagiTeksPerBlok(hasil.teksAsli, 1800),
    halamanLatin: teksLatin ? bagiTeksPerBlok(teksLatin, 1800) : null,
    nonLatin,
    modeLatin: nonLatin ? pakeLatin : false,
    isPublic,
    sudahDibagikan: false,
    halaman: 1,
  });

  return interaction.editReply(buatPesanLirik(token, 1));
}

function hapusPlayNextGuild(guildId) {
  for (const [token, data] of daftarPlayNext.entries()) {
    if (data.guildId === guildId) {
      daftarPlayNext.delete(token);
    }
  }
}

function hapusPlayNextTrack(guildId, track) {
  if (!track) return;
  for (const [token, data] of daftarPlayNext.entries()) {
    if (
      data.guildId === guildId &&
      (data.track === track || data.track.encoded === track.encoded)
    ) {
      daftarPlayNext.delete(token);
    }
  }
}

function cekVoiceChannelSama(interaction, player) {
  const userVoice = interaction.member?.voice?.channelId;
  if (!userVoice || userVoice !== player.voiceChannelId) {
    return "Masuk ke voice channel yang sama dengan bot dulu!";
  }
  return null;
}

function buatPanelKontrol(player) {
  const paused = Boolean(player?.paused);

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("btn_pause")
      .setLabel(paused ? "Resume" : "Pause")
      .setEmoji(paused ? "▶️" : "⏸️")
      .setStyle(paused ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("btn_skip")
      .setLabel("Skip")
      .setEmoji("⏭️")
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId("btn_shuffle")
      .setLabel("Shuffle")
      .setEmoji("🔀")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("btn_queue")
      .setLabel("Playlist")
      .setEmoji("📜")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("btn_stop")
      .setLabel("Stop")
      .setEmoji("⏹️")
      .setStyle(ButtonStyle.Danger)
  );

  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("btn_move")
      .setLabel("Move Lagu")
      .setEmoji("↕️")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("btn_jump")
      .setLabel("Jump To")
      .setEmoji("⏩")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("btn_lyrics")
      .setLabel("Lirik")
      .setEmoji("📝")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("btn_help")
      .setLabel("Help")
      .setEmoji("❓")
      .setStyle(ButtonStyle.Secondary)
  );

  return [row1, row2];
}

function buatTombolPlayUpcoming(token, disabled = false, label = "Play Upcoming") {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`btn_playnext_${token}`)
      .setLabel(label)
      .setEmoji("⏫")
      .setStyle(disabled ? ButtonStyle.Secondary : ButtonStyle.Success)
      .setDisabled(disabled)
  );
}

function buatEmbedHelp() {
  return new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle("📖 Panduan & Daftar Command")
    .setDescription(
      "Masuk ke voice channel dulu untuk memutar atau mengatur musik. Mendukung judul lagu maupun link **YouTube**, **YT Music**, dan **Spotify** (track & playlist publik)."
    )
    .addFields(
      {
        name: "🎵 Slash Commands",
        value: [
          "`/play <lagu>` — Putar lagu/playlist dari judul atau link.",
          "`/lyrics [tampilan] [judul] [latin]` — Lihat lirik lagu (bisa Private atau Public, otomatis ubah aksara Jepang/Korea/Mandarin ke huruf Latin).",
          "`/pause` — Jeda atau lanjutkan lagu yang sedang diputar.",
          "`/skip` — Lewati lagu yang sedang diputar ke lagu berikutnya.",
          "`/jump <nomor>` — Lompat langsung ke urutan lagu tertentu di antrean.",
          "`/move <dari> <ke>` — Pindahkan posisi satu lagu ke urutan lain di antrean.",
          "`/shuffle` — Acak urutan seluruh lagu di antrean.",
          "`/queue [halaman]` — Lihat daftar antrean beserta nomor urutannya.",
          "`/stop` — Hentikan musik dan keluarkan bot dari voice channel.",
          "`/help` — Tampilkan panduan ini.",
        ].join("\n"),
      },
      {
        name: "🎛️ Tombol Cepat",
        value: [
          "⏫ **Play Upcoming** — Muncul di balasan `/play` kalau lagu masuk di urutan #2 ke atas. Klik untuk langsung menaikkan lagu itu ke urutan **#1 berikutnya**.",
          "📝 **Lirik** — Tampilkan lirik lagu yang lagi diputar secara Private, lengkap dengan tombol **Tampilkan di Chat** & **Aksara Asli / Latin**.",
          "↕️ **Move Lagu** & ⏩ **Jump To** — Buka form cepat di panel utama untuk pindah urutan atau lompat ke nomor lagu (cek nomornya dulu lewat 📜 **Playlist**).",
        ].join("\n"),
      }
    )
    .setFooter({
      text: "Auto-pause & keluar otomatis jika VC kosong 1 menit, atau idle 3 menit setelah antrean habis.",
    });
}

function buatEmbedNowPlaying(player, track) {
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle("🎵 Sekarang Memutar")
    .setDescription(
      `**[${track.info.title}](${track.info.uri || "https://music.youtube.com"})**\noleh *${track.info.author}*`
    )
    .addFields(
      {
        name: "Durasi",
        value: formatDurasi(track),
        inline: true,
      },
      {
        name: "Sisa Antrean",
        value: `${player.queue.tracks.length} lagu`,
        inline: true,
      },
      {
        name: "Diminta oleh",
        value: track.requester?.id ? `<@${track.requester.id}>` : "-",
        inline: true,
      }
    );

  if (track.info.artworkUrl) {
    embed.setThumbnail(track.info.artworkUrl);
  }

  return embed;
}

function updatePanelAktif(player) {
  if (!player) return;
  const msgNow = pesanTerakhir.get(player.guildId);
  const current = player.queue.current;
  if (!msgNow || !current) return;

  msgNow
    .edit({
      embeds: [buatEmbedNowPlaying(player, current)],
      components: buatPanelKontrol(player),
    })
    .catch(() => {});
}

function buatHalamanQueue(player, halamanDiminta = 1) {
  const perHalaman = 10;
  const totalLagu = player.queue.tracks.length;
  const totalHalaman = Math.max(1, Math.ceil(totalLagu / perHalaman));
  const halaman = Math.min(Math.max(1, halamanDiminta), totalHalaman);

  const mulai = (halaman - 1) * perHalaman;
  const potongan = player.queue.tracks.slice(mulai, mulai + perHalaman);

  const current = player.queue.current;
  const sedangDiputar = current
    ? `**${potongTeks(current.info.title, 70)}** — *${potongTeks(current.info.author, 30)}* \`[${formatDurasi(current)}]\``
    : "Tidak ada lagu yang diputar.";

  const daftarAntrean = potongan.length
    ? potongan
        .map(
          (t, idx) =>
            `**#${mulai + idx + 1}.** ${potongTeks(t.info.title, 55)} — *${potongTeks(t.info.author, 25)}* \`[${formatDurasi(t)}]\``
        )
        .join("\n")
    : "*Antrean berikutnya masih kosong.*";

  const embed = new EmbedBuilder()
    .setColor(0x2b2d31)
    .setTitle("📜 Daftar Antrean / Playlist")
    .addFields(
      { name: "🎵 Sedang Diputar", value: sedangDiputar },
      { name: "⏭️ Berikutnya", value: daftarAntrean }
    )
    .setFooter({
      text: `Halaman ${halaman}/${totalHalaman} • Total ${totalLagu} lagu di antrean`,
    });

  const navRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`queue_page_${halaman - 1}`)
      .setLabel("Sebelumnya")
      .setEmoji("◀️")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(halaman <= 1),
    new ButtonBuilder()
      .setCustomId(`queue_page_${halaman + 1}`)
      .setLabel("Berikutnya")
      .setEmoji("▶️")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(halaman >= totalHalaman)
  );

  return { embeds: [embed], components: totalHalaman > 1 ? [navRow] : [] };
}

async function tambahLagu(interaction, query) {
  const voiceChannel = interaction.member?.voice?.channel;
  if (!voiceChannel) {
    return interaction.reply({
      content: "Masuk ke voice channel dulu baru panggil aku!",
      flags: MessageFlags.Ephemeral,
    });
  }

  const existingPlayer = client.lavalink.getPlayer(interaction.guildId);
  if (existingPlayer && existingPlayer.voiceChannelId !== voiceChannel.id) {
    return interaction.reply({
      content: "Bot lagi dipakai di voice channel lain!",
      flags: MessageFlags.Ephemeral,
    });
  }

  await interaction.deferReply();

  const player =
    existingPlayer ||
    client.lavalink.createPlayer({
      guildId: interaction.guildId,
      voiceChannelId: voiceChannel.id,
      textChannelId: interaction.channelId,
      selfDeaf: true,
      volume: 100,
    });

  if (!player.connected) await player.connect();

  const res = await player.search({ query }, interaction.user);

  if (!res || !res.tracks.length) {
    if (!player.playing && !player.paused && player.queue.tracks.length === 0) {
      mulaiTimerIdle(player);
    }
    return interaction.editReply("Lagu nggak ketemu, coba kata kunci atau link lain.");
  }

  const sudahJalan = player.playing || player.paused;

  if (res.loadType === "playlist") {
    await player.queue.add(res.tracks);
    await interaction.editReply(
      `✅ Menambahkan playlist **${res.playlist?.name || "Playlist"}** (${res.tracks.length} lagu) ke antrean.`
    );
  } else {
    const track = res.tracks[0];
    await player.queue.add(track);

    const posisiAntrean = player.queue.tracks.length;

    if (sudahJalan && posisiAntrean > 1) {
      const token = interaction.id;
      daftarPlayNext.set(token, {
        guildId: interaction.guildId,
        track,
      });

      await interaction.editReply({
        content: `✅ Masuk antrean (**#${posisiAntrean}**): **${track.info.title}** — *${track.info.author}*`,
        components: [buatTombolPlayUpcoming(token)],
      });
    } else if (sudahJalan) {
      await interaction.editReply(
        `✅ Masuk antrean (**#1 berikutnya**): **${track.info.title}** — *${track.info.author}*`
      );
    } else {
      await interaction.editReply(
        `✅ Memutar: **${track.info.title}** — *${track.info.author}*`
      );
    }
  }

  if (!sudahJalan) {
    await player.play();
  } else {
    updatePanelAktif(player);
    simpanSesiOtomatis();
  }
}

async function pindahLagu(player, dari, ke) {
  const total = player.queue.tracks.length;
  if (total < 2) {
    return { ok: false, pesan: "Minimal harus ada 2 lagu di antrean buat dipindah." };
  }
  if (
    !Number.isInteger(dari) ||
    !Number.isInteger(ke) ||
    dari < 1 ||
    ke < 1 ||
    dari > total ||
    ke > total
  ) {
    return {
      ok: false,
      pesan: `Nomor urutan nggak valid. Pilih angka antara **1** sampai **${total}**.`,
    };
  }
  if (dari === ke) {
    return { ok: false, pesan: "Nomor asal dan tujuan sama, nggak ada yang dipindah." };
  }

  const [laguDipindah] = player.queue.tracks.splice(dari - 1, 1);
  player.queue.tracks.splice(ke - 1, 0, laguDipindah);
  if (player.queue.utils?.save) {
    await player.queue.utils.save();
  }

  updatePanelAktif(player);
  simpanSesiOtomatis();

  return {
    ok: true,
    pesan: `↕️ Memindahkan **${laguDipindah.info.title}** dari urutan **#${dari}** ke **#${ke}**.`,
  };
}

async function lompatKeLagu(player, nomor) {
  const total = player.queue.tracks.length;
  if (total === 0) {
    return { ok: false, pesan: "Antrean berikutnya masih kosong, nggak ada lagu buat dituju." };
  }
  if (!Number.isInteger(nomor) || nomor < 1 || nomor > total) {
    return {
      ok: false,
      pesan: `Nomor urutan nggak valid. Pilih angka antara **1** sampai **${total}**.`,
    };
  }

  const target = player.queue.tracks[nomor - 1];
  if (nomor > 1) {
    player.queue.tracks.splice(0, nomor - 1);
    if (player.queue.utils?.save) {
      await player.queue.utils.save();
    }
  }

  await player.skip();

  return {
    ok: true,
    pesan: `⏩ Melompat ke urutan **#${nomor}**: **${target.info.title}** — *${target.info.author}*`,
  };
}

function hapusPesanTerakhir(guildId) {
  const oldMsg = pesanTerakhir.get(guildId);
  if (oldMsg) {
    oldMsg.delete().catch(() => {});
    pesanTerakhir.delete(guildId);
  }
}

// --- Event Lavalink ---
client.on("raw", (d) => client.lavalink.sendRawData(d));

client.lavalink.nodeManager.on("connect", (node) => {
  console.log(`Lavalink "${node.id}" berhasil tersambung!`);
  pulihkanSesi(node);
});

client.lavalink.nodeManager.on("error", (node, error) => {
  console.error(`Error di Lavalink "${node.id}":`, error.message);
});

client.lavalink.on("trackStart", async (player, track) => {
  const channel = client.channels.cache.get(player.textChannelId);
  if (!channel) return;

  batalTimerIdle(player.guildId);
  hapusPlayNextTrack(player.guildId, track);
  hapusPesanTerakhir(player.guildId);
  setStatusLagu(track, Boolean(player.paused));
  updateStatusVoice(player, track, Boolean(player.paused));

  const newMsg = await channel
    .send({
      embeds: [buatEmbedNowPlaying(player, track)],
      components: buatPanelKontrol(player),
    })
    .catch(() => null);

  if (newMsg) {
    pesanTerakhir.set(player.guildId, newMsg);
  }

  simpanSesiOtomatis();
});

client.lavalink.on("queueEnd", (player) => {
  hapusPlayNextGuild(player.guildId);
  hapusPesanTerakhir(player.guildId);
  mulaiTimerIdle(player);
  resetStatusJikaSepi(player.guildId);
  updateStatusVoice(player, null);
  simpanSesiOtomatis();
});

client.lavalink.on("playerDestroy", (player) => {
  if (sedangShutdown) return;
  batalTimerKosong(player.guildId);
  batalTimerIdle(player.guildId);
  hapusPlayNextGuild(player.guildId);
  hapusPesanTerakhir(player.guildId);
  resetStatusJikaSepi(player.guildId);
  updateStatusVoice(player, null);
  simpanSesiOtomatis();
});

client.lavalink.on("trackError", (player, track, payload) => {
  console.error("Gagal memutar lagu:", track?.info?.title, payload);

  const channel = client.channels.cache.get(player.textChannelId);
  if (channel && track?.info?.title) {
    channel
      .send(`⚠️ Gagal memutar **${track.info.title}** (video dibatasi region/tidak tersedia), otomatis dilewati.`)
      .then((msg) => setTimeout(() => msg.delete().catch(() => {}), 10000))
      .catch(() => {});
  }
});

// --- Event Discord Ready ---
client.once(Events.ClientReady, async (readyClient) => {
  console.log(`Bot online sebagai ${readyClient.user.tag}!`);
  setStatusIdle();

  await client.lavalink.init({
    id: readyClient.user.id,
    username: readyClient.user.username,
  });

  for (const guild of readyClient.guilds.cache.values()) {
    await guild.commands.set(commands);
  }
  console.log("Bot siap dipakai!");
});

// --- Handler Slash Commands, Tombol, dan Modal ---
client.on(Events.InteractionCreate, async (interaction) => {
  try {
    // 1. SLASH COMMANDS
    if (interaction.isChatInputCommand()) {
      const { commandName } = interaction;

      if (commandName === "help") {
        return interaction.reply({
          embeds: [buatEmbedHelp()],
          flags: MessageFlags.Ephemeral,
        });
      }

      if (commandName === "lyrics") {
        const tampilan = interaction.options.getString("tampilan") || "private";
        const judulManual = interaction.options.getString("judul");
        const pakeLatin = interaction.options.getBoolean("latin") ?? true;
        const player = client.lavalink.getPlayer(interaction.guildId);

        if (!judulManual && (!player || !player.queue.current)) {
          return interaction.reply({
            content:
              "Lagi nggak ada lagu yang diputar. Kamu tetap bisa cari manual pakai `/lyrics judul:<nama lagu>`.",
            flags: MessageFlags.Ephemeral,
          });
        }

        return await prosesTampilkanLirik(interaction, {
          track: player?.queue?.current || null,
          judulManual,
          isPublic: tampilan === "public",
          pakeLatin,
        });
      }

      if (commandName === "play") {
        const query = interaction.options.getString("lagu");
        return await tambahLagu(interaction, query);
      }

      const player = client.lavalink.getPlayer(interaction.guildId);

      if (commandName === "queue") {
        if (!player || !player.queue.current) {
          return interaction.reply({
            content: "Antrean lagi kosong.",
            flags: MessageFlags.Ephemeral,
          });
        }
        const halaman = interaction.options.getInteger("halaman") || 1;
        return interaction.reply(buatHalamanQueue(player, halaman));
      }

      // Perintah kontrol berikut butuh player aktif & berada di VC yang sama
      if (!player || (commandName !== "stop" && !player.queue.current)) {
        return interaction.reply({
          content:
            commandName === "stop"
              ? "Bot lagi nggak ada di voice channel."
              : "Lagi nggak ada lagu yang diputar.",
          flags: MessageFlags.Ephemeral,
        });
      }

      const errorVoice = cekVoiceChannelSama(interaction, player);
      if (errorVoice) {
        return interaction.reply({
          content: errorVoice,
          flags: MessageFlags.Ephemeral,
        });
      }

      if (commandName === "jump") {
        const nomor = interaction.options.getInteger("nomor");
        const hasil = await lompatKeLagu(player, nomor);
        return interaction.reply({
          content: hasil.pesan,
          flags: hasil.ok ? undefined : MessageFlags.Ephemeral,
        });
      }

      if (commandName === "move") {
        const dari = interaction.options.getInteger("dari");
        const ke = interaction.options.getInteger("ke");
        const hasil = await pindahLagu(player, dari, ke);
        return interaction.reply({
          content: hasil.pesan,
          flags: hasil.ok ? undefined : MessageFlags.Ephemeral,
        });
      }

      if (commandName === "pause") {
        if (player.paused) {
          await player.resume();
        } else {
          await player.pause();
        }
        updatePanelAktif(player);
        setStatusLagu(player.queue.current, player.paused);
        updateStatusVoice(player, player.queue.current, player.paused);
        simpanSesiOtomatis();
        return interaction.reply(
          player.paused ? "⏸️ Lagu dijeda." : "▶️ Lagu dilanjutkan."
        );
      }

      if (commandName === "skip") {
        if (player.queue.tracks.length === 0) {
          await player.stopPlaying();
          hapusPesanTerakhir(player.guildId);
          mulaiTimerIdle(player);
          resetStatusJikaSepi(player.guildId);
          updateStatusVoice(player, null);
          simpanSesiOtomatis();
          return interaction.reply("⏭️ Lagu dilewati. Antrean udah kosong.");
        }
        await player.skip();
        return interaction.reply("⏭️ Lagu dilewati!");
      }

      if (commandName === "shuffle") {
        if (player.queue.tracks.length < 2) {
          return interaction.reply({
            content: "Minimal butuh 2 lagu di antrean buat di-shuffle.",
            flags: MessageFlags.Ephemeral,
          });
        }
        await player.queue.shuffle();
        updatePanelAktif(player);
        simpanSesiOtomatis();
        return interaction.reply(
          `🔀 Berhasil mengacak **${player.queue.tracks.length}** lagu di antrean!`
        );
      }

      if (commandName === "stop") {
        await player.destroy();
        return interaction.reply("⏹️ Musik dihentikan dan bot keluar dari voice channel.");
      }
    }

    // 2. TOMBOL INTERAKTIF (BUTTONS)
    if (interaction.isButton()) {
      // Tombol Help (siapa saja boleh lihat kapan pun)
      if (interaction.customId === "btn_help") {
        return interaction.reply({
          embeds: [buatEmbedHelp()],
          flags: MessageFlags.Ephemeral,
        });
      }

      // Navigasi halaman lirik
      if (interaction.customId.startsWith("lyrics_page_")) {
        const sisa = interaction.customId.replace("lyrics_page_", "");
        const lastUnderscore = sisa.lastIndexOf("_");
        const token = sisa.slice(0, lastUnderscore);
        const targetHalaman = parseInt(sisa.slice(lastUnderscore + 1), 10);

        const payload = buatPesanLirik(token, targetHalaman);
        if (!payload) {
          return interaction.update({
            content: "Sesi lirik sudah kedaluwarsa. Jalankan `/lyrics` lagi ya.",
            components: [],
          });
        }
        return interaction.update(payload);
      }

      // Toggle Aksara Latin <-> Aksara Asli
      if (interaction.customId.startsWith("lyrics_toggle_")) {
        const token = interaction.customId.replace("lyrics_toggle_", "");
        const data = cacheLirik.get(token);
        if (!data) {
          return interaction.update({
            content: "Sesi lirik sudah kedaluwarsa. Jalankan `/lyrics` lagi ya.",
            components: [],
          });
        }
        data.modeLatin = !data.modeLatin;
        return interaction.update(buatPesanLirik(token, data.halaman));
      }

      // Bagikan lirik private ke chat publik
      if (interaction.customId.startsWith("lyrics_share_")) {
        const token = interaction.customId.replace("lyrics_share_", "");
        const data = cacheLirik.get(token);
        if (!data) {
          return interaction.update({
            content: "Sesi lirik sudah kedaluwarsa. Jalankan `/lyrics` lagi ya.",
            components: [],
          });
        }

        const pubToken = `pub${interaction.id}`;
        simpanCacheLirik(pubToken, {
          ...data,
          isPublic: true,
          sudahDibagikan: false,
        });

        data.sudahDibagikan = true;
        await interaction.update(buatPesanLirik(token, data.halaman));

        const payloadPublik = buatPesanLirik(pubToken, data.halaman);
        if (interaction.channel) {
          await interaction.channel
            .send({
              content: `📝 Lirik dibagikan oleh <@${interaction.user.id}>:`,
              ...payloadPublik,
            })
            .catch(() => {});
        }
        return;
      }

      const player = client.lavalink.getPlayer(interaction.guildId);

      // Tombol Lirik di panel utama (tampil Private dulu + ada opsi bagikan ke chat)
      if (interaction.customId === "btn_lyrics") {
        if (!player || !player.queue.current) {
          return interaction.reply({
            content: "Lagi nggak ada lagu yang diputar.",
            flags: MessageFlags.Ephemeral,
          });
        }
        return await prosesTampilkanLirik(interaction, {
          track: player.queue.current,
          isPublic: false,
          pakeLatin: true,
        });
      }

      // Navigasi halaman antrean (Prev / Next)
      if (interaction.customId.startsWith("queue_page_")) {
        if (!player || !player.queue.current) {
          return interaction.update({
            content: "Antrean udah kosong.",
            embeds: [],
            components: [],
          });
        }
        const targetHalaman = parseInt(
          interaction.customId.replace("queue_page_", ""),
          10
        );
        return interaction.update(buatHalamanQueue(player, targetHalaman));
      }

      // Tombol lihat Playlist / Queue (siapa saja boleh lihat)
      if (interaction.customId === "btn_queue") {
        if (!player || !player.queue.current) {
          return interaction.reply({
            content: "Antrean lagi kosong.",
            flags: MessageFlags.Ephemeral,
          });
        }
        return interaction.reply({
          ...buatHalamanQueue(player, 1),
          flags: MessageFlags.Ephemeral,
        });
      }

      // Validasi: tombol kontrol lain wajib ada di voice channel yang sama dengan bot
      if (!player) {
        return interaction.reply({
          content: "Pemutar musik udah nggak aktif.",
          flags: MessageFlags.Ephemeral,
        });
      }

      const errorVoice = cekVoiceChannelSama(interaction, player);
      if (errorVoice) {
        return interaction.reply({
          content: errorVoice,
          flags: MessageFlags.Ephemeral,
        });
      }

      // Tombol Play Upcoming dari pesan balasan /play
      if (interaction.customId.startsWith("btn_playnext_")) {
        const token = interaction.customId.replace("btn_playnext_", "");
        const data = daftarPlayNext.get(token);

        if (!data) {
          await interaction.update({
            components: [buatTombolPlayUpcoming(token, true, "Sudah Kedaluwarsa")],
          });
          return interaction.followUp({
            content: "Tombol ini sudah tidak aktif (lagu mungkin sudah diputar atau antrean sudah di-reset).",
            flags: MessageFlags.Ephemeral,
          });
        }

        let idx = player.queue.tracks.indexOf(data.track);
        if (idx === -1) {
          for (let i = player.queue.tracks.length - 1; i >= 0; i--) {
            if (player.queue.tracks[i].encoded === data.track.encoded) {
              idx = i;
              break;
            }
          }
        }

        daftarPlayNext.delete(token);

        if (idx === -1) {
          await interaction.update({
            components: [buatTombolPlayUpcoming(token, true, "Sudah Diputar")],
          });
          return interaction.followUp({
            content: "Lagu ini sudah nggak ada di antrean.",
            flags: MessageFlags.Ephemeral,
          });
        }

        if (idx === 0) {
          await interaction.update({
            components: [buatTombolPlayUpcoming(token, true, "Sudah di Urutan #1")],
          });
          return interaction.followUp({
            content: "Lagu ini memang sudah ada di urutan **#1** berikutnya!",
            flags: MessageFlags.Ephemeral,
          });
        }

        const [lagu] = player.queue.tracks.splice(idx, 1);
        player.queue.tracks.splice(0, 0, lagu);
        if (player.queue.utils?.save) {
          await player.queue.utils.save();
        }
        simpanSesiOtomatis();

        await interaction.update({
          components: [buatTombolPlayUpcoming(token, true, "Dinaikkan ke #1")],
        });

        return interaction.followUp({
          content: `⏫ <@${interaction.user.id}> menaikkan **${lagu.info.title}** ke urutan **#1** berikutnya!`,
        });
      }

      if (interaction.customId === "btn_pause") {
        if (player.paused) {
          await player.resume();
        } else {
          await player.pause();
        }
        setStatusLagu(player.queue.current, player.paused);
        updateStatusVoice(player, player.queue.current, player.paused);
        simpanSesiOtomatis();
        return interaction.update({
          components: buatPanelKontrol(player),
        });
      }

      if (interaction.customId === "btn_skip") {
        if (player.queue.tracks.length === 0) {
          await player.stopPlaying();
          hapusPesanTerakhir(player.guildId);
          mulaiTimerIdle(player);
          resetStatusJikaSepi(player.guildId);
          updateStatusVoice(player, null);
          simpanSesiOtomatis();
          return interaction.reply({
            content: `⏭️ <@${interaction.user.id}> melewati lagu. Antrean kosong.`,
          });
        }
        await player.skip();
        return interaction.reply({
          content: `⏭️ <@${interaction.user.id}> melewati lagu.`,
        });
      }

      if (interaction.customId === "btn_shuffle") {
        if (player.queue.tracks.length < 2) {
          return interaction.reply({
            content: "Minimal butuh 2 lagu di antrean buat di-shuffle.",
            flags: MessageFlags.Ephemeral,
          });
        }
        await player.queue.shuffle();
        updatePanelAktif(player);
        simpanSesiOtomatis();
        return interaction.reply({
          content: `🔀 <@${interaction.user.id}> mengacak **${player.queue.tracks.length}** lagu di antrean!`,
        });
      }

      if (interaction.customId === "btn_stop") {
        await player.destroy();
        return interaction.reply({
          content: `⏹️ <@${interaction.user.id}> menghentikan musik.`,
        });
      }

      // Buka pop-up form untuk Jump To
      if (interaction.customId === "btn_jump") {
        if (player.queue.tracks.length === 0) {
          return interaction.reply({
            content: "Antrean berikutnya masih kosong, nggak ada lagu buat dituju.",
            flags: MessageFlags.Ephemeral,
          });
        }

        const modal = new ModalBuilder()
          .setCustomId("modal_jump")
          .setTitle("Lompat ke Lagu");

        const inputTujuan = new TextInputBuilder()
          .setCustomId("input_tujuan")
          .setLabel(`Nomor urutan tujuan (1 - ${player.queue.tracks.length})`)
          .setPlaceholder("Contoh: 3")
          .setStyle(TextInputStyle.Short)
          .setRequired(true);

        modal.addComponents(new ActionRowBuilder().addComponents(inputTujuan));
        return interaction.showModal(modal);
      }

      // Buka pop-up form untuk Move Lagu
      if (interaction.customId === "btn_move") {
        if (player.queue.tracks.length < 2) {
          return interaction.reply({
            content: "Minimal harus ada 2 lagu di antrean buat dipindah.",
            flags: MessageFlags.Ephemeral,
          });
        }

        const modal = new ModalBuilder()
          .setCustomId("modal_move")
          .setTitle("Pindahkan Urutan Lagu");

        const inputDari = new TextInputBuilder()
          .setCustomId("input_dari")
          .setLabel(`Dari urutan nomor berapa? (1 - ${player.queue.tracks.length})`)
          .setPlaceholder("Contoh: 5")
          .setStyle(TextInputStyle.Short)
          .setRequired(true);

        const inputKe = new TextInputBuilder()
          .setCustomId("input_ke")
          .setLabel(`Pindah ke urutan nomor berapa? (1 - ${player.queue.tracks.length})`)
          .setPlaceholder("Contoh: 1")
          .setStyle(TextInputStyle.Short)
          .setRequired(true);

        modal.addComponents(
          new ActionRowBuilder().addComponents(inputDari),
          new ActionRowBuilder().addComponents(inputKe)
        );
        return interaction.showModal(modal);
      }
    }

    // 3. HASIL POP-UP FORM (MODALS)
    if (interaction.isModalSubmit()) {
      if (interaction.customId === "modal_jump") {
        const player = client.lavalink.getPlayer(interaction.guildId);
        if (!player || !player.queue.current) {
          return interaction.reply({
            content: "Pemutar musik udah nggak aktif.",
            flags: MessageFlags.Ephemeral,
          });
        }

        const errorVoice = cekVoiceChannelSama(interaction, player);
        if (errorVoice) {
          return interaction.reply({
            content: errorVoice,
            flags: MessageFlags.Ephemeral,
          });
        }

        const nomor = parseInt(interaction.fields.getTextInputValue("input_tujuan"), 10);
        const hasil = await lompatKeLagu(player, nomor);
        return interaction.reply({
          content: hasil.ok ? `<@${interaction.user.id}> ${hasil.pesan}` : hasil.pesan,
          flags: hasil.ok ? undefined : MessageFlags.Ephemeral,
        });
      }

      if (interaction.customId === "modal_move") {
        const player = client.lavalink.getPlayer(interaction.guildId);
        if (!player || !player.queue.current) {
          return interaction.reply({
            content: "Pemutar musik udah nggak aktif.",
            flags: MessageFlags.Ephemeral,
          });
        }

        const errorVoice = cekVoiceChannelSama(interaction, player);
        if (errorVoice) {
          return interaction.reply({
            content: errorVoice,
            flags: MessageFlags.Ephemeral,
          });
        }

        const dari = parseInt(interaction.fields.getTextInputValue("input_dari"), 10);
        const ke = parseInt(interaction.fields.getTextInputValue("input_ke"), 10);
        const hasil = await pindahLagu(player, dari, ke);
        return interaction.reply({
          content: hasil.pesan,
          flags: hasil.ok ? undefined : MessageFlags.Ephemeral,
        });
      }
    }
  } catch (err) {
    console.error("Error saat menjalankan interaksi:", err);
    if (interaction.deferred || interaction.replied) {
      await interaction
        .editReply("Waduh, ada error waktu memproses perintah. Cek terminal bot ya.")
        .catch(() => {});
    } else if (interaction.isRepliable()) {
      await interaction
        .reply({
          content: "Waduh, ada error waktu memproses perintah.",
          flags: MessageFlags.Ephemeral,
        })
        .catch(() => {});
    }
  }
});

client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
  if (sedangShutdown) return;

  const guild = newState.guild || oldState.guild;
  const player = client.lavalink.getPlayer(guild.id);
  if (!player) return;

  // Kalau bot sendiri di-disconnect paksa dari voice channel oleh admin
  if (oldState.id === client.user.id && !newState.channelId) {
    batalTimerKosong(guild.id);
    batalTimerIdle(guild.id);
    await player.destroy().catch(() => {});
    return;
  }

  const botChannelId =
    oldState.id === client.user.id && newState.channelId
      ? newState.channelId
      : player.voiceChannelId;

  // Abaikan event kalau bukan di voice channel tempat bot nongkrong
  if (oldState.channelId !== botChannelId && newState.channelId !== botChannelId) {
    return;
  }

  const voiceChannel = guild.channels.cache.get(botChannelId);
  if (!voiceChannel) return;

  const jumlahMember = voiceChannel.members.filter((m) => !m.user.bot).size;

  if (jumlahMember === 0) {
    if (timerKosong.has(guild.id)) return;

    let autoPaused = false;
    // Langsung pause biar Lavalink berhenti streaming detik itu juga
    if (player.playing && !player.paused) {
      await player.pause().catch(() => {});
      updatePanelAktif(player);
      setStatusLagu(player.queue.current, true);
      updateStatusVoice(player, player.queue.current, true);
      autoPaused = true;
    }

    const timeout = setTimeout(async () => {
      timerKosong.delete(guild.id);
      const activePlayer = client.lavalink.getPlayer(guild.id);
      if (!activePlayer) return;

      const ch = guild.channels.cache.get(activePlayer.voiceChannelId);
      const masihKosong = !ch || ch.members.filter((m) => !m.user.bot).size === 0;
      if (!masihKosong) return;

      const textChannel = client.channels.cache.get(activePlayer.textChannelId);
      await activePlayer.destroy();

      if (textChannel) {
        textChannel
          .send("👋 Voice channel kosong selama 1 menit, bot keluar otomatis biar hemat resource.")
          .catch(() => {});
      }
    }, WAKTU_VC_KOSONG_MS);

    timerKosong.set(guild.id, { timeout, autoPaused });
  } else {
    // Ada member masuk lagi sebelum timer habis
    const data = batalTimerKosong(guild.id);
    if (data?.autoPaused && player.paused) {
      await player.resume().catch(() => {});
      updatePanelAktif(player);
      setStatusLagu(player.queue.current, false);
      updateStatusVoice(player, player.queue.current, false);
    }
  }
});

client.login(process.env.BOT_TOKEN);
