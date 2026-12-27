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

const statusUrlNode = new Map();

function normalisasiUrl(url) {
  const bersih = (url || "").trim();
  if (!bersih) return null;
  return /^https?:\/\//i.test(bersih) ? bersih : `https://${bersih}`;
}

const urlMain = normalisasiUrl(process.env.LAVALINK_STATUS_URL);
if (urlMain) statusUrlNode.set("main-node", urlMain);

// Opsional: node cadangan (LAVALINK_HOST_2, LAVALINK_HOST_3, dst.)
for (let i = 2; process.env[`LAVALINK_HOST_${i}`]; i++) {
  const id = i === 2 ? "backup-node" : `backup-node-${i}`;
  nodes.push({
    id,
    host: process.env[`LAVALINK_HOST_${i}`],
    port: Number(process.env[`LAVALINK_PORT_${i}`]) || 443,
    authorization: process.env[`LAVALINK_PASSWORD_${i}`] || "youshallnotpass",
    secure: process.env[`LAVALINK_SECURE_${i}`] === "true",
    requestSignalTimeoutMS: 15_000,
    retryAmount: 100,
    retryDelay: 30_000,
  });

  const urlCadangan = normalisasiUrl(process.env[`LAVALINK_STATUS_URL_${i}`]);
  if (urlCadangan) statusUrlNode.set(id, urlCadangan);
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
    defaultSearchPlatform: "ytmsearch",
  },
});

const FILE_SESI = path.join(__dirname, "session.json");
const FILE_LOG_SKIP = path.join(__dirname, "skipped_tracks.txt");
const BATAS_UMUR_SESI_MS = 5 * 60 * 1000; // Sesi dianggap basi kalau bot mati > 5 menit
const BATAS_PING_TINGGI_MS = Number(process.env.LAVALINK_MAX_PING_MS) || 250; // Batas ping auto-pilih

const pesanTerakhir = new Map();
const daftarPlayNext = new Map();
const cacheLirik = new Map();
const voiceChannelTerakhir = new Map();
const pingNodeCache = new Map();      // nodeId -> { ping: number | null, updatedAt: number }

// Menyimpan seluruh lagu yang sudah diputar pada sesi aktif (urutan kronologis: terlama -> terbaru)
const riwayatSesi = new Map();        // guildId -> Track[]
const trackAktifTerakhir = new Map(); // guildId -> Track
const skipPushRiwayat = new Set();    // guildId (penanda saat navigasi manual Prev / Jump / Reshuffle)
const sedangPindahNode = new Set();   // guildId (penanda saat migrasi node aktif)
const waktuPindahNode = new Map();    // guildId -> timestamp ms
const trackSudahFallback = new Set(); // pengaman biar fallback audio tidak looping

const WAKTU_VC_KOSONG_MS = 60 * 1000;        // 1 menit
const WAKTU_IDLE_MS = 3 * 60 * 1000;         // 3 menit
const WAKTU_CACHE_LIRIK_MS = 10 * 60 * 1000; // 10 menit

const timerKosong = new Map(); // guildId -> { timeout, autoPaused }
const timerIdle = new Map();   // guildId -> timeout
const arsipSesiIdle = new Map();   // guildId -> { tracks, savedAt }
const waktuPanelHabis = new Map(); // anti-dobel kirim panel antrean habis
const WAKTU_ARSIP_IDLE_MS = 30 * 60 * 1000; // Sesi idle tetap bisa di-shuffle ulang selama 30 menit

let sedangShutdown = false;
let sedangPulih = false;
let sudahPulihkanSesi = false;

// --- Log Lagu Bermasalah (di-reset tiap sesi baru) ---
function formatWaktuLog(date = new Date()) {
  return (
    date.toLocaleString("id-ID", {
      timeZone: "Asia/Jakarta",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }) + " WIB"
  );
}

function resetLogSkip(guildName = "-") {
  try {
    const header = [
      "=== LAPORAN LAGU BERMASALAH (SESI BARU) ===",
      `Server : ${guildName}`,
      `Mulai  : ${formatWaktuLog()}`,
      "===========================================",
      "",
    ].join("\n");
    fs.writeFileSync(FILE_LOG_SKIP, header, "utf8");
  } catch (err) {
    console.error("Gagal mereset skipped_tracks.txt:", err.message);
  }
}

function catatLaguBermasalah(track, status = "KE-SKIP", detail = "-") {
  if (!track?.info) return;
  try {
    if (!fs.existsSync(FILE_LOG_SKIP)) {
      resetLogSkip();
    }
    const judul = track.info.title || "Lagu Tanpa Judul";
    const artis = track.info.author || "Unknown";
    const uri = track.info.uri || "-";
    const detailBersih = String(detail || "-").replace(/\s+/g, " ").trim();
    const baris = `[${formatWaktuLog()}] [${status}] ${judul} — ${artis} | Info: ${detailBersih} | Link: ${uri}\n`;
    fs.appendFileSync(FILE_LOG_SKIP, baris, "utf8");
  } catch (err) {
    console.error("Gagal mencatat lagu ke skipped_tracks.txt:", err.message);
  }
}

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

    const { semua } = dapatkanDaftarSesi(activePlayer);
    const bisaDiulang = semua.length >= 2;
    if (bisaDiulang) {
      arsipSesiIdle.set(activePlayer.guildId, {
        tracks: semua.map((x) => serialisasiTrack(x.track)).filter(Boolean),
        savedAt: Date.now(),
      });
    }

    const channel = client.channels.cache.get(activePlayer.textChannelId);
    await activePlayer.destroy();

    if (channel) {
      const infoUlang = bisaDiulang
        ? " *(Masih bisa `/shuffle` dalam 30 menit ke depan buat muter ulang sesi tadi)*"
        : "";
      channel
        .send(`💤 Antrean kosong dan nggak ada aktivitas selama 3 menit. Bot keluar otomatis biar hemat resource.${infoUlang}`)
        .catch(() => {});
    }
  }, WAKTU_IDLE_MS);

  timerIdle.set(player.guildId, timeout);
}

client.lavalink.on("queueEnd", (player) => {
  if (sedangPindahNode.has(player.guildId)) return;
  arsipkanTrackAktif(player.guildId);
  hapusPlayNextGuild(player.guildId);
  hapusPesanTerakhir(player.guildId);
  mulaiTimerIdle(player);
  kirimPanelAntreanHabis(player);
  resetStatusJikaSepi(player.guildId);
  updateStatusVoice(player, null);
  simpanSesiOtomatis();
});

async function kirimPanelAntreanHabis(player) {
  const guildId = player.guildId;
  if (Date.now() - (waktuPanelHabis.get(guildId) || 0) < 2000) return;

  const totalRiwayat = dapatkanRiwayat(guildId).length;
  if (totalRiwayat === 0) return;

  const channel = client.channels.cache.get(player.textChannelId);
  if (!channel) return;

  waktuPanelHabis.set(guildId, Date.now());
  hapusPesanTerakhir(guildId);

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("btn_shuffle")
      .setLabel("Acak Ulang Sesi")
      .setEmoji("🔀")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(totalRiwayat < 2),
    new ButtonBuilder()
      .setCustomId("btn_prev")
      .setLabel("Lagu Terakhir")
      .setEmoji("⏮️")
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

  const msg = await channel
    .send({
      content: `✅ Seluruh **${totalRiwayat}** lagu di playlist sesi sudah selesai! Bot bakal keluar otomatis dalam **3 menit** kalau nggak ada aktivitas.`,
      components: [row],
    })
    .catch(() => null);

  if (msg) {
    pesanTerakhir.set(guildId, msg);
  }
}

// --- Helper Riwayat & Playlist Sesi ---
function dapatkanRiwayat(guildId) {
  if (!riwayatSesi.has(guildId)) {
    riwayatSesi.set(guildId, []);
  }
  return riwayatSesi.get(guildId);
}

function arsipkanTrackAktif(guildId) {
  const trackLama = trackAktifTerakhir.get(guildId);
  if (trackLama) {
    dapatkanRiwayat(guildId).push(trackLama);
    trackAktifTerakhir.delete(guildId);
  }
}

function bersihkanSesiGuild(guildId) {
  riwayatSesi.delete(guildId);
  trackAktifTerakhir.delete(guildId);
  skipPushRiwayat.delete(guildId);
  waktuPindahNode.delete(guildId);
}

function dapatkanDaftarSesi(player) {
  const riwayat = dapatkanRiwayat(player.guildId);
  const sedangAktif = Boolean(player.queue.current && (player.playing || player.paused));
  const current = sedangAktif ? player.queue.current : null;
  const upcoming = player.queue.tracks;
  const semua = [
    ...riwayat.map((t) => ({ track: t, status: "riwayat" })),
    ...(current ? [{ track: current, status: "aktif" }] : []),
    ...upcoming.map((t) => ({ track: t, status: "antrean" })),
  ];
  const idxAktif = current ? riwayat.length : -1;
  return { riwayat, current, upcoming, semua, idxAktif };
}

function acakArray(arr) {
  const hasil = [...arr];
  for (let i = hasil.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [hasil[i], hasil[j]] = [hasil[j], hasil[i]];
  }
  return hasil;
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
    .setName("previous")
    .setDescription("Putar kembali lagu sebelumnya di sesi ini"),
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
    .setDescription("Lompat langsung ke urutan lagu tertentu di playlist sesi ini")
    .addIntegerOption((opt) =>
      opt
        .setName("nomor")
        .setDescription("Nomor urutan lagu tujuan (cek di /queue)")
        .setMinValue(1)
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("move")
    .setDescription("Pindahkan posisi lagu di playlist sesi ini")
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
    .setDescription("Acak antrean berikutnya (otomatis acak ulang sesi kalau antrean habis)")
    .addBooleanOption((opt) =>
      opt
        .setName("semua")
        .setDescription("Paksa acak ulang seluruh lagu di sesi ini termasuk yang sudah diputar")
        .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName("queue")
    .setDescription("Lihat seluruh playlist lagu yang ditambahkan di sesi ini")
    .addIntegerOption((opt) =>
      opt
        .setName("halaman")
        .setDescription("Nomor halaman playlist (kosongkan untuk otomatis ke lagu aktif)")
        .setMinValue(1)
        .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName("stop")
    .setDescription("Hentikan musik, reset playlist sesi, dan keluarkan bot dari VC"),
  new SlashCommandBuilder()
    .setName("status")
    .setDescription("Cek ping bot, beban CPU & node Lavalink aktif, uptime, dan RAM")
    .addStringOption((opt) =>
      opt
        .setName("tampilan")
        .setDescription("Tampilkan ke semua orang di chat atau hanya ke kamu")
        .addChoices(
          { name: "Private (hanya aku yang lihat)", value: "private" },
          { name: "Public (tampilkan di chat)", value: "public" }
        )
        .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName("switchnode")
    .setDescription("Pindahkan pemutar musik ke server Lavalink lain tanpa memutus playlist")
    .addStringOption((opt) =>
      opt
        .setName("node")
        .setDescription("ID node tujuan (misal: main-node / backup-node, kosongkan untuk pilih otomatis)")
        .setRequired(false)
    ),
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

function formatUptime(ms) {
  const totalDetik = Math.floor(ms / 1000);
  const hari = Math.floor(totalDetik / 86400);
  const jam = Math.floor((totalDetik % 86400) / 3600);
  const menit = Math.floor((totalDetik % 3600) / 60);
  const detik = totalDetik % 60;

  const bagian = [];
  if (hari > 0) bagian.push(`${hari}h`);
  if (jam > 0) bagian.push(`${jam}j`);
  if (menit > 0) bagian.push(`${menit}m`);
  bagian.push(`${detik}d`);
  return bagian.join(" ");
}

function potongTeks(teks, max = 65) {
  if (!teks) return "-";
  return teks.length > max ? `${teks.slice(0, max - 3)}...` : teks;
}

async function cekPingNode(node) {
  if (!node?.connected) {
    if (node?.id) pingNodeCache.delete(node.id);
    return null;
  }
  try {
    const mulai = Date.now();
    const protocol = node.options.secure ? "https" : "http";
    const url = `${protocol}://${node.options.host}:${node.options.port}/version`;
    const res = await fetch(url, {
      headers: { Authorization: node.options.authorization },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      pingNodeCache.set(node.id, { ping: null, updatedAt: Date.now() });
      return null;
    }
    const pingMs = Date.now() - mulai;
    pingNodeCache.set(node.id, { ping: pingMs, updatedAt: Date.now() });
    return pingMs;
  } catch {
    pingNodeCache.set(node.id, { ping: null, updatedAt: Date.now() });
    return null;
  }
}

async function perbaruiSemuaPingNode() {
  if (sedangShutdown) return;
  const daftarNode = [...client.lavalink.nodeManager.nodes.values()].filter((n) => n.connected);
  await Promise.allSettled(daftarNode.map((node) => cekPingNode(node)));
}

function dapatkanPingTercatat(nodeId) {
  const data = pingNodeCache.get(nodeId);
  if (!data || typeof data.ping !== "number") return null;
  return data.ping;
}

function formatPersenCpu(nilai) {
  return typeof nilai === "number" && Number.isFinite(nilai)
    ? `${(nilai * 100).toFixed(1)}%`
    : "-";
}

// Pilih node terbaik: prioritaskan node dengan ping <= BATAS_PING_TINGGI_MS,
// dan baru pakai node ping tinggi sebagai fallback darurat jika semua node sehat sedang offline.
async function pilihNodeTerbaik({ excludeId = null, cekUlangJikaKosong = false } = {}) {
  const kandidat = [...client.lavalink.nodeManager.nodes.values()].filter(
    (n) => n.connected && n.id !== excludeId
  );
  if (!kandidat.length) return null;

  if (cekUlangJikaKosong) {
    const perluCek = kandidat.filter((n) => {
      const cache = pingNodeCache.get(n.id);
      return !cache || Date.now() - cache.updatedAt > 90_000;
    });
    if (perluCek.length > 0) {
      await Promise.allSettled(perluCek.map((n) => cekPingNode(n)));
    }
  }

  const nodeSehat = kandidat.filter((n) => {
    const ping = dapatkanPingTercatat(n.id);
    return ping !== null && ping <= BATAS_PING_TINGGI_MS;
  });

  if (nodeSehat.length > 0) {
    nodeSehat.sort((a, b) => {
      const pingA = dapatkanPingTercatat(a.id) ?? BATAS_PING_TINGGI_MS;
      const pingB = dapatkanPingTercatat(b.id) ?? BATAS_PING_TINGGI_MS;
      const loadA = a.stats?.cpu?.systemLoad ?? 0;
      const loadB = b.stats?.cpu?.systemLoad ?? 0;
      const skorA = pingA + loadA * 300 + (a.stats?.playingPlayers ?? 0) * 2;
      const skorB = pingB + loadB * 300 + (b.stats?.playingPlayers ?? 0) * 2;
      return skorA - skorB;
    });
    return nodeSehat[0];
  }

  // Fallback darurat: semua node yang online melewati batas ping -> pilih yang ping-nya terendah
  kandidat.sort((a, b) => {
    const pingA = dapatkanPingTercatat(a.id) ?? 9999;
    const pingB = dapatkanPingTercatat(b.id) ?? 9999;
    if (pingA !== pingB) return pingA - pingB;
    return (a.stats?.cpu?.systemLoad ?? 1) - (b.stats?.cpu?.systemLoad ?? 1);
  });

  return kandidat[0];
}

function buatBarisTombolStatus(guildId, { isPublic = false, sudahDiSummon = false } = {}) {
  const activePlayer = guildId ? client.lavalink.getPlayer(guildId) : null;
  const nodeAktifId = activePlayer?.node?.id || null;
  const daftarNode = [...client.lavalink.nodeManager.nodes.values()];
  const rows = [];

  if (activePlayer) {
    const nodeAlternatif = daftarNode
      .filter((n) => n.connected && n.id !== nodeAktifId)
      .slice(0, 5);

    if (nodeAlternatif.length > 0) {
      rows.push(
        new ActionRowBuilder().addComponents(
          nodeAlternatif.map((node) =>
            new ButtonBuilder()
              .setCustomId(`btn_switchnode_${node.id}`)
              .setLabel(`Pindah ke ${node.id}`)
              .setEmoji("🔄")
              .setStyle(ButtonStyle.Primary)
          )
        )
      );
    }
  }

  const tombolAksi = [
    new ButtonBuilder()
      .setCustomId("btn_status_refresh")
      .setLabel("Refresh")
      .setEmoji("📡")
      .setStyle(ButtonStyle.Secondary),
  ];

  if (!isPublic) {
    tombolAksi.push(
      new ButtonBuilder()
        .setCustomId("btn_status_summon")
        .setLabel(sudahDiSummon ? "Udah di-summon!" : "Summon biar bisa diliat semua!")
        .setEmoji("📢")
        .setStyle(sudahDiSummon ? ButtonStyle.Secondary : ButtonStyle.Success)
        .setDisabled(Boolean(sudahDiSummon))
    );
  }

  rows.push(new ActionRowBuilder().addComponents(tombolAksi));
  return rows;
}

async function buatPayloadStatus(guildId, pingResponsMs, opsiTombol = {}) {
  const wsPing = client.ws.ping >= 0 ? `${client.ws.ping} ms` : "-";
  const ramMB = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
  const uptime = formatUptime(client.uptime || 0);
  const sesiAktif = client.lavalink.players.size;

  const activePlayer = guildId ? client.lavalink.getPlayer(guildId) : null;
  const nodeAktifId = activePlayer?.node?.id || null;

  const daftarNode = [...client.lavalink.nodeManager.nodes.values()];
  const hasilNode = await Promise.all(
    daftarNode.map(async (node) => {
      const pingMs = await cekPingNode(node);
      const status = node.connected ? "🟢 Online" : "🔴 Offline";
      const pingTeks = pingMs !== null ? `${pingMs} ms` : "-";
      const cpuSys = formatPersenCpu(node.stats?.cpu?.systemLoad);
      const cpuLl = formatPersenCpu(node.stats?.cpu?.lavalinkLoad);
      const playerCount = node.stats?.playingPlayers ?? 0;
      const totalPlayers = node.stats?.players ?? 0;
      const tagAktif = nodeAktifId === node.id ? " ⭐ *(Dipakai di sini)*" : "";
      const tagPingTinggi =
        node.connected && pingMs !== null && pingMs > BATAS_PING_TINGGI_MS
          ? " ⚠️ *(Cadangan darurat)*"
          : "";
      const urlStatus = statusUrlNode.get(node.id);
      const linkStatus = urlStatus ? ` • [Cek Web](${urlStatus})` : "";

      return [
        `**${node.id}** — ${status}${linkStatus}${tagAktif}${tagPingTinggi}`,
        `└ Ping: \`${pingTeks}\` • CPU: \`${cpuSys}\` *(LL: \`${cpuLl}\`)* • Player: \`${playerCount}/${totalPlayers}\``,
      ].join("\n");
    })
  );

  const adaNodeOnline = daftarNode.some((n) => n.connected);
  const statusNodeServer = nodeAktifId
    ? `\`${nodeAktifId}\` (${activePlayer.paused ? "Dijeda" : activePlayer.playing ? "Memutar" : "Standby"})`
    : "*Tidak ada sesi aktif*";

  const embed = new EmbedBuilder()
    .setColor(adaNodeOnline ? 0x57f287 : 0xed4245)
    .setTitle("📡 Status & Ping Bot")
    .addFields(
      { name: "Discord WS", value: `\`${wsPing}\``, inline: true },
      { name: "Respons Bot", value: `\`${pingResponsMs} ms\``, inline: true },
      { name: "RAM / Uptime", value: `\`${ramMB} MB\` • \`${uptime}\``, inline: true },
      { name: "Node Aktif Server Ini", value: statusNodeServer },
      {
        name: `Server Lavalink (${sesiAktif} sesi aktif)`,
        value: hasilNode.length ? hasilNode.join("\n\n") : "Tidak ada node terkonfigurasi.",
      }
    )
    .setFooter({
      text: `Batas auto-pilih: ≤ ${BATAS_PING_TINGGI_MS} ms • LL = CPU Lavalink • Pakai tombol atau /switchnode untuk pindah manual`,
    })
    .setTimestamp();

  return {
    embeds: [embed],
    components: buatBarisTombolStatus(guildId, opsiTombol),
  };
}

async function pindahNodePlayer(player, targetNodeId) {
  const targetNode = client.lavalink.nodeManager.nodes.get(targetNodeId);
  if (!targetNode) {
    const daftarId = [...client.lavalink.nodeManager.nodes.keys()]
      .map((id) => `\`${id}\``)
      .join(", ");
    return {
      ok: false,
      pesan: `Node \`${targetNodeId}\` nggak ditemukan. Node tersedia: ${daftarId || "-"}`,
    };
  }

  if (!targetNode.connected) {
    return {
      ok: false,
      pesan: `Node **${targetNode.id}** lagi offline, nggak bisa dipindah ke sana.`,
    };
  }

  const nodeLamaId = player.node?.id || "-";
  if (nodeLamaId === targetNode.id) {
    return {
      ok: false,
      pesan: `Server ini memang sudah berjalan di **${targetNode.id}**.`,
    };
  }

  const guildId = player.guildId;
  const snapshot = {
    guildId,
    voiceChannelId: player.voiceChannelId,
    textChannelId: player.textChannelId,
    volume: player.volume ?? 100,
    paused: Boolean(player.paused),
    position: Number(player.position) || 0,
    history: dapatkanRiwayat(guildId).map(serialisasiTrack).filter(Boolean),
    current: serialisasiTrack(player.queue.current),
    tracks: player.queue.tracks.map(serialisasiTrack).filter(Boolean),
  };

  sedangPindahNode.add(guildId);
  waktuPindahNode.set(guildId, Date.now());

  try {
    // 1. Coba transfer langsung tanpa memutus koneksi VC
    if (typeof player.changeNode === "function") {
      try {
        await player.changeNode(targetNode, false);
        updatePanelAktif(player);
        simpanSesiOtomatis();
        return {
          ok: true,
          pesan: `🔄 Berhasil pindah dari **${nodeLamaId}** ke **${targetNode.id}** tanpa memutus playlist!`,
          nodeLamaId,
          nodeBaruId: targetNode.id,
        };
      } catch (err) {
        console.warn(`changeNode langsung gagal (${err.message}), memakai metode migrasi ulang...`);
      }
    }

    // 2. Fallback: buat ulang player di targetNode dengan posisi & playlist utuh
    await player.destroy("switch_node").catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 350));

    const [daftarRiwayat, daftarAktifDanAntrean] = await Promise.all([
      bangunUlangDaftarTrack(targetNode, snapshot.history),
      bangunUlangDaftarTrack(
        targetNode,
        [snapshot.current, ...snapshot.tracks].filter(Boolean)
      ),
    ]);

    const newPlayer = client.lavalink.createPlayer({
      guildId: snapshot.guildId,
      voiceChannelId: snapshot.voiceChannelId,
      textChannelId: snapshot.textChannelId,
      node: targetNode.id,
      selfDeaf: true,
      volume: snapshot.volume,
    });

    if (!newPlayer.connected) await newPlayer.connect();
    riwayatSesi.set(guildId, daftarRiwayat);

    if (daftarAktifDanAntrean.length > 0) {
      const [laguUtama, ...sisaAntrean] = daftarAktifDanAntrean;
      if (sisaAntrean.length > 0) {
        await newPlayer.queue.add(sisaAntrean);
      }

      const playOptions = {
        clientTrack: laguUtama,
        paused: snapshot.paused,
      };
      if (!laguUtama.info?.isStream && snapshot.position > 0) {
        playOptions.position = snapshot.position;
      }

      skipPushRiwayat.add(guildId);
      await newPlayer.play(playOptions);

      if (snapshot.paused) {
        updatePanelAktif(newPlayer);
        setStatusLagu(laguUtama, true);
        updateStatusVoice(newPlayer, laguUtama, true);
      }
    }

    simpanSesiOtomatis();
    return {
      ok: true,
      pesan: `🔄 Berhasil pindah dari **${nodeLamaId}** ke **${targetNode.id}** (melanjutkan lagu & playlist sesi)!`,
      nodeLamaId,
      nodeBaruId: targetNode.id,
    };
  } finally {
    sedangPindahNode.delete(guildId);
  }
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
      history: dapatkanRiwayat(player.guildId).map(serialisasiTrack).filter(Boolean),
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
  if (sedangShutdown || sedangPulih) return;
  const dataSesi = kumpulkanDataSesiAktif();
  tulisFileSesi(dataSesi);
}

async function bangunUlangDaftarTrack(node, daftarItem) {
  if (!Array.isArray(daftarItem) || daftarItem.length === 0) return [];

  const hasil = new Array(daftarItem.length).fill(null);
  const indexEncoded = [];
  const stringEncoded = [];

  daftarItem.forEach((item, idx) => {
    if (item?.encoded) {
      indexEncoded.push(idx);
      stringEncoded.push(item.encoded);
    }
  });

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
  if (sudahPulihkanSesi || sedangPulih) return;
  if (!fs.existsSync(FILE_SESI)) {
    sudahPulihkanSesi = true;
    return;
  }

  sedangPulih = true;
  let dataSesi;
  try {
    dataSesi = JSON.parse(fs.readFileSync(FILE_SESI, "utf8"));
  } catch (err) {
    console.error("Gagal membaca session.json:", err.message);
    try {
      fs.unlinkSync(FILE_SESI);
    } catch {}
    sudahPulihkanSesi = true;
    sedangPulih = false;
    return;
  }

  const sisaSesi = {};
  try {
    for (const [guildId, sesi] of Object.entries(dataSesi)) {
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

        const [daftarRiwayat, daftarAktifDanAntrean] = await Promise.all([
          bangunUlangDaftarTrack(node, sesi.history || []),
          bangunUlangDaftarTrack(node, [sesi.current, ...(sesi.tracks || [])].filter(Boolean)),
        ]);

        if (!daftarAktifDanAntrean.length) {
          throw new Error("Track gagal di-decode dari node ini");
        }

        const [laguUtama, ...sisaAntrean] = daftarAktifDanAntrean;
        riwayatSesi.set(sesi.guildId, daftarRiwayat);

        const player = client.lavalink.createPlayer({
          guildId: sesi.guildId,
          voiceChannelId: sesi.voiceChannelId,
          textChannelId: sesi.textChannelId,
          node: node.id,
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

        skipPushRiwayat.add(sesi.guildId);
        await player.play(playOptions);

        if (sesi.paused) {
          updatePanelAktif(player);
          setStatusLagu(laguUtama, true);
          updateStatusVoice(player, laguUtama, true);
        }

        const totalSesi = daftarRiwayat.length + 1 + sisaAntrean.length;
        await updateNotif(
          `✅ Update beres! Melanjutkan **${laguUtama.info.title}** di menit \`${formatDurasi({ info: { duration: sesi.position, isStream: laguUtama.info?.isStream } })}\` (Total **${totalSesi}** lagu di sesi ini).`
        );
      } catch (err) {
        skipPushRiwayat.delete(sesi?.guildId || guildId);
        console.error(`Gagal memulihkan sesi guild ${sesi?.guildId || guildId} via ${node.id}:`, err);
        sisaSesi[guildId] = sesi;
      }
    }

    if (Object.keys(sisaSesi).length > 0) {
      tulisFileSesi(sisaSesi);
      sudahPulihkanSesi = false;
    } else {
      sudahPulihkanSesi = true;
      sedangPulih = false;
      simpanSesiOtomatis();
      return;
    }
  } finally {
    sedangPulih = false;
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
    // Jangan hapus session.json lama, siapa tau restart sebelumnya belum kelar recovery
    client.destroy();
    process.exit(0);
  }

  tulisFileSesi(dataSesi);

  const pekerjaan = daftarGuild.map(async (guildId) => {
    const player = client.lavalink.getPlayer(guildId);
    if (!player) return;

    const oldMsg = pesanTerakhir.get(guildId);
    pesanTerakhir.delete(guildId);
    const textChannel = client.channels.cache.get(player.textChannelId);

    const tugasNotif = textChannel
      ? textChannel
          .send(
            "⏳ Tunggu bentar yak, bot lagi update. Bentar kok, sumpah! *(Playlist sesi & posisi detik lagu udah diamanin)*"
          )
          .then((notifMsg) => {
            if (notifMsg) dataSesi[guildId].notifMessageId = notifMsg.id;
          })
          .catch(() => {})
      : Promise.resolve();

    const tugasHapusPanel = oldMsg
      ? oldMsg.delete().catch(() => {})
      : Promise.resolve();

    const tugasPause =
      player.playing && !player.paused
        ? player.pause().catch(() => {})
        : Promise.resolve();

    return Promise.allSettled([tugasNotif, tugasHapusPanel, tugasPause]);
  });

  await Promise.race([
    Promise.allSettled(pekerjaan),
    new Promise((resolve) => setTimeout(resolve, 3500)),
  ]);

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

setInterval(simpanSesiOtomatis, 15_000).unref();
setInterval(perbaruiSemuaPingNode, 60_000).unref();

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
  const punyaPrev = player ? dapatkanRiwayat(player.guildId).length > 0 : false;

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("btn_prev")
      .setLabel("Prev")
      .setEmoji("⏮️")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!punyaPrev),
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
      .setCustomId("btn_stop")
      .setLabel("Stop")
      .setEmoji("⏹️")
      .setStyle(ButtonStyle.Danger)
  );

  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("btn_queue")
      .setLabel("Playlist")
      .setEmoji("📜")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("btn_move")
      .setLabel("Move")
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

function buatTombolAcakSemua() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("btn_shuffle_all")
      .setLabel("Acak Ulang Semua Sesi")
      .setEmoji("🔁")
      .setStyle(ButtonStyle.Primary)
  );
}

function buatEmbedHelp() {
  return new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle("📖 Panduan & Daftar Command")
    .setDescription(
      "Masuk ke voice channel dulu untuk memutar atau mengatur musik. Mendukung judul lagu maupun link **YouTube**, **YT Music**, dan **Spotify** (track & playlist publik). Semua lagu yang ditambah akan tersimpan dalam **Playlist Sesi** sampai `/stop` atau bot keluar dari VC."
    )
    .addFields(
      {
        name: "🎵 Slash Commands",
        value: [
          "`/play <lagu>` — Putar lagu/playlist dari judul atau link.",
          "`/previous` — Putar kembali lagu sebelumnya di sesi ini.",
          "`/pause` — Jeda atau lanjutkan lagu yang sedang diputar.",
          "`/skip` — Lewati lagu yang sedang diputar ke lagu berikutnya.",
          "`/jump <nomor>` — Lompat ke nomor lagu mana saja di playlist sesi (termasuk lagu yang sudah diputar).",
          "`/move <dari> <ke>` — Pindahkan posisi satu lagu ke urutan lain di playlist sesi.",
          "`/shuffle [semua]` — Acak antrean berikutnya (otomatis acak ulang seluruh sesi kalau playlist sudah habis, atau isi `semua: True`).",
          "`/queue [halaman]` — Lihat seluruh playlist sesi (riwayat, sedang diputar, dan antrean).",
          "`/lyrics [tampilan] [judul] [latin]` — Lihat lirik lagu (Private/Public, otomatis huruf Latin).",
          "`/status` — Cek ping bot, beban CPU, node Lavalink yang dipakai, plus tombol pindah node cepat.",
          "`/switchnode [node]` — Pindah server Lavalink secara manual jika audio terasa macet.",
          "`/stop` — Hentikan musik, reset playlist sesi, dan keluarkan bot dari VC.",
          "`/help` — Tampilkan panduan ini.",
        ].join("\n"),
      },
      {
        name: "🎛️ Tombol Cepat",
        value: [
          "⏫ **Play Upcoming** — Muncul di balasan `/play` kalau lagu masuk di urutan belakang. Klik untuk menaikkan lagu itu tepat setelah lagu yang sedang diputar.",
          "⏮️ **Prev** & ⏩ **Jump To** — Putar ulang lagu sebelumnya atau lompat bebas ke nomor lagu mana pun di 📜 **Playlist**.",
          "📝 **Lirik** — Tampilkan lirik secara Private, lengkap dengan tombol **Tampilkan di Chat** & **Aksara Asli / Latin**.",
        ].join("\n"),
      }
    )
    .setFooter({
      text: "Auto-pause & keluar otomatis jika VC kosong 1 menit, atau idle 3 menit setelah antrean habis.",
    });
}

function buatEmbedNowPlaying(player, track) {
  const { riwayat, upcoming } = dapatkanDaftarSesi(player);
  const nomorSekarang = riwayat.length + 1;
  const totalSesi = riwayat.length + 1 + upcoming.length;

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
        name: "Playlist Sesi",
        value: `#${nomorSekarang} / ${totalSesi} (${upcoming.length} sisa)`,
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

function buatHalamanQueue(player, halamanDiminta = null) {
  const { riwayat, current, upcoming, semua, idxAktif } = dapatkanDaftarSesi(player);
  const perHalaman = 10;
  const totalLagu = semua.length;
  const totalHalaman = Math.max(1, Math.ceil(totalLagu / perHalaman));

  const halamanDefault =
    idxAktif >= 0 ? Math.floor(idxAktif / perHalaman) + 1 : totalHalaman;
  const halaman = Math.min(
    Math.max(1, halamanDiminta ?? halamanDefault),
    totalHalaman
  );

  const mulai = (halaman - 1) * perHalaman;
  const potongan = semua.slice(mulai, mulai + perHalaman);

  const headerAktif = current
    ? `🎵 **Sedang Diputar (#${idxAktif + 1}):** ${potongTeks(current.info.title, 65)} — *${potongTeks(current.info.author, 28)}* \`[${formatDurasi(current)}]\``
    : "💤 **Sedang Diputar:** *Antrean selesai (pakai `/previous`, `/jump`, atau `/shuffle` untuk putar ulang).*";

  const daftarLagu = potongan.length
    ? potongan
        .map((item, idx) => {
          const nomor = mulai + idx + 1;
          const judul = potongTeks(item.track.info.title, 52);
          const artis = potongTeks(item.track.info.author, 24);
          const durasi = formatDurasi(item.track);

          if (item.status === "aktif") {
            return `▶️ **#${nomor}. ${judul}** — *${artis}* \`[${durasi}]\``;
          }
          if (item.status === "riwayat") {
            return `🕘 **#${nomor}.** ${judul} — *${artis}* \`[${durasi}]\``;
          }
          return `**#${nomor}.** ${judul} — *${artis}* \`[${durasi}]\``;
        })
        .join("\n")
    : "*Playlist sesi ini masih kosong.*";

  const embed = new EmbedBuilder()
    .setColor(0x2b2d31)
    .setTitle("📜 Playlist Sesi Ini")
    .setDescription(`${headerAktif}\n\n${daftarLagu}`)
    .setFooter({
      text: `Halaman ${halaman}/${totalHalaman} • Total ${totalLagu} lagu (${riwayat.length} sudah diputar, ${upcoming.length} tersisa)`,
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

  let player = existingPlayer;
  if (!player) {
    const nodeTerbaik = await pilihNodeTerbaik({ cekUlangJikaKosong: true });
    if (!nodeTerbaik) {
      return interaction.editReply(
        "Semua server Lavalink lagi offline sekarang. Coba cek `/status` atau tunggu sebentar ya."
      );
    }

    resetLogSkip(interaction.guild?.name || interaction.guildId);
    player = client.lavalink.createPlayer({
      guildId: interaction.guildId,
      voiceChannelId: voiceChannel.id,
      textChannelId: interaction.channelId,
      node: nodeTerbaik.id,
      selfDeaf: true,
      volume: 100,
    });
  }

  if (!player.connected) await player.connect();
  arsipSesiIdle.delete(interaction.guildId);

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
      `✅ Menambahkan playlist **${res.playlist?.name || "Playlist"}** (${res.tracks.length} lagu) ke playlist sesi.`
    );
  } else {
    const track = res.tracks[0];
    await player.queue.add(track);

    const posisiAntrean = player.queue.tracks.length;
    const nomorSesi = dapatkanRiwayat(player.guildId).length + (sudahJalan ? 1 : 0) + posisiAntrean;

    if (sudahJalan && posisiAntrean > 1) {
      const token = interaction.id;
      daftarPlayNext.set(token, {
        guildId: interaction.guildId,
        track,
      });

      await interaction.editReply({
        content: `✅ Masuk playlist sesi (**#${nomorSesi}**): **${track.info.title}** — *${track.info.author}*`,
        components: [buatTombolPlayUpcoming(token)],
      });
    } else if (sudahJalan) {
      await interaction.editReply(
        `✅ Masuk playlist sesi (**#${nomorSesi} • berikutnya**): **${track.info.title}** — *${track.info.author}*`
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

async function putarLaguSebelumnya(player) {
  const riwayat = dapatkanRiwayat(player.guildId);
  if (riwayat.length === 0) {
    return { ok: false, pesan: "Belum ada lagu sebelumnya di sesi ini." };
  }

  const laguSebelumnya = riwayat.pop();
  const laguSekarang = player.queue.current || null;

  if (laguSekarang) {
    player.queue.tracks.unshift(laguSekarang);
    if (player.queue.utils?.save) {
      await player.queue.utils.save();
    }
  }

  skipPushRiwayat.add(player.guildId);
  try {
    await player.play({ clientTrack: laguSebelumnya, paused: false });
  } catch (err) {
    skipPushRiwayat.delete(player.guildId);
    riwayat.push(laguSebelumnya);
    if (laguSekarang) {
      player.queue.tracks.shift();
      if (player.queue.utils?.save) {
        await player.queue.utils.save();
      }
    }
    throw err;
  }

  return {
    ok: true,
    pesan: `⏮️ Memutar lagu sebelumnya: **${laguSebelumnya.info.title}** — *${laguSebelumnya.info.author}*`,
  };
}

async function acakPlaylistSesi(player, paksaSemua = false) {
  const { riwayat, current, upcoming, semua } = dapatkanDaftarSesi(player);

  if (semua.length < 2) {
    return {
      status: "error",
      pesan: "Minimal harus ada 2 lagu di playlist sesi buat di-shuffle.",
    };
  }

  // Kondisi 1: Playlist sudah habis total -> langsung acak semua & putar ulang
  if (!current) {
    const semuaTrack = [...riwayat, ...upcoming];
    const acak = acakArray(semuaTrack);
    const [laguPertama, ...sisa] = acak;

    const riwayatLama = [...riwayat];
    const antreanLama = [...upcoming];

    riwayatSesi.set(player.guildId, []);
    player.queue.tracks.splice(0, player.queue.tracks.length, ...sisa);
    if (player.queue.utils?.save) {
      await player.queue.utils.save();
    }

    skipPushRiwayat.add(player.guildId);
    try {
      await player.play({ clientTrack: laguPertama, paused: false });
    } catch (err) {
      skipPushRiwayat.delete(player.guildId);
      riwayatSesi.set(player.guildId, riwayatLama);
      player.queue.tracks.splice(0, player.queue.tracks.length, ...antreanLama);
      if (player.queue.utils?.save) {
        await player.queue.utils.save();
      }
      throw err;
    }

    return {
      status: "ok",
      pesan: `🔀 Playlist sesi sebelumnya udah selesai — mengacak ulang seluruh **${acak.length}** lagu dan mulai dari **${laguPertama.info.title}**!`,
      pesanAksi: `mengacak ulang seluruh **${acak.length}** lagu sesi ini dan mulai dari **${laguPertama.info.title}**!`,
    };
  }

  // Kondisi 2: Tengah playlist & tidak memaksa acak semua -> acak antrean berikutnya saja
  if (upcoming.length >= 2 && !paksaSemua) {
    await player.queue.shuffle();
    updatePanelAktif(player);
    simpanSesiOtomatis();

    return {
      status: "ok",
      pesan: `🔀 Berhasil mengacak **${player.queue.tracks.length}** lagu di antrean berikutnya!`,
      pesanAksi: `mengacak **${player.queue.tracks.length}** lagu di antrean berikutnya!`,
    };
  }

  if (riwayat.length === 0 && upcoming.length < 2) {
    return {
      status: "error",
      pesan: "Minimal butuh 2 lagu di antrean berikutnya buat di-shuffle.",
    };
  }

  // Kondisi 3A: Paksa acak ulang seluruh sesi (lagu sekarang tetap lanjut jadi #1)
  if (paksaSemua) {
    const pool = [...riwayat, ...upcoming];
    const acak = acakArray(pool);

    riwayatSesi.set(player.guildId, []);
    player.queue.tracks.splice(0, player.queue.tracks.length, ...acak);
    if (player.queue.utils?.save) {
      await player.queue.utils.save();
    }

    updatePanelAktif(player);
    simpanSesiOtomatis();

    return {
      status: "ok",
      pesan: `🔀 Mengacak ulang seluruh **${acak.length}** lagu lain di sesi ini (lagu sekarang tetap lanjut sebagai **#1**)!`,
      pesanAksi: `mengacak ulang seluruh **${acak.length}** lagu lain di sesi ini (lagu sekarang jadi **#1**)!`,
    };
  }

  // Kondisi 3B: Sedang di 1-2 lagu terakhir -> tawarkan tombol acak ulang semua sesi
  const infoSisa =
    upcoming.length === 0
      ? "Ini sudah lagu terakhir di antrean"
      : "Sisa antrean berikutnya tinggal **1** lagu";

  return {
    status: "tawar_semua",
    pesan: `${infoSisa}, jadi belum ada antrean baru yang bisa diacak.\nMau acak ulang seluruh **${riwayat.length + upcoming.length}** lagu lain di sesi ini? *(Lagu yang lagi jalan tetap lanjut)*`,
  };
}

async function pindahLagu(player, dari, ke) {
  const { semua, idxAktif } = dapatkanDaftarSesi(player);
  const total = semua.length;
  if (total < 2) {
    return { ok: false, pesan: "Minimal harus ada 2 lagu di playlist sesi buat dipindah." };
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

  const daftarTrack = semua.map((x) => x.track);
  const fromIdx = dari - 1;
  const toIdx = ke - 1;

  const [laguDipindah] = daftarTrack.splice(fromIdx, 1);
  daftarTrack.splice(toIdx, 0, laguDipindah);

  if (idxAktif >= 0) {
    let newIdxAktif = idxAktif;
    if (fromIdx === idxAktif) {
      newIdxAktif = toIdx;
    } else if (fromIdx < idxAktif && toIdx >= idxAktif) {
      newIdxAktif = idxAktif - 1;
    } else if (fromIdx > idxAktif && toIdx <= idxAktif) {
      newIdxAktif = idxAktif + 1;
    }

    riwayatSesi.set(player.guildId, daftarTrack.slice(0, newIdxAktif));
    player.queue.tracks.splice(
      0,
      player.queue.tracks.length,
      ...daftarTrack.slice(newIdxAktif + 1)
    );
  } else {
    riwayatSesi.set(player.guildId, daftarTrack);
  }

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
  const { semua, idxAktif } = dapatkanDaftarSesi(player);
  const total = semua.length;
  if (total === 0) {
    return { ok: false, pesan: "Playlist sesi ini masih kosong." };
  }
  if (!Number.isInteger(nomor) || nomor < 1 || nomor > total) {
    return {
      ok: false,
      pesan: `Nomor urutan nggak valid. Pilih angka antara **1** sampai **${total}**.`,
    };
  }
  if (idxAktif >= 0 && nomor === idxAktif + 1) {
    return { ok: false, pesan: "Lagu itu memang sedang diputar sekarang!" };
  }

  const daftarTrack = semua.map((x) => x.track);
  const targetIdx = nomor - 1;
  const target = daftarTrack[targetIdx];

  const riwayatLama = [...dapatkanRiwayat(player.guildId)];
  const antreanLama = [...player.queue.tracks];

  riwayatSesi.set(player.guildId, daftarTrack.slice(0, targetIdx));
  player.queue.tracks.splice(
    0,
    player.queue.tracks.length,
    ...daftarTrack.slice(targetIdx + 1)
  );

  if (player.queue.utils?.save) {
    await player.queue.utils.save();
  }

  skipPushRiwayat.add(player.guildId);
  try {
    await player.play({ clientTrack: target, paused: false });
  } catch (err) {
    skipPushRiwayat.delete(player.guildId);
    riwayatSesi.set(player.guildId, riwayatLama);
    player.queue.tracks.splice(0, player.queue.tracks.length, ...antreanLama);
    if (player.queue.utils?.save) {
      await player.queue.utils.save();
    }
    throw err;
  }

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

// --- Auto-Fallback Versi Audio saat Video Klip Error ---
async function cariPenggantiAudio(player, track) {
  const judulBersih = bersihkanJudulLagu(track?.info?.title || "");
  const artisBersih = bersihkanNamaArtis(track?.info?.author || "");
  const idGagal = track?.info?.identifier || null;
  const durasiAsli = track?.info?.duration ?? track?.info?.length ?? 0;

  if (!judulBersih) return null;

  const judulSudahAdaArtis =
    artisBersih && judulBersih.toLowerCase().includes(artisBersih.toLowerCase());
  const queryDasar =
    artisBersih && !judulSudahAdaArtis ? `${judulBersih} ${artisBersih}` : judulBersih;

  // Prioritas pengganti: audio YT Music -> audio YouTube biasa -> SoundCloud
  const rencanaCari = [
    { query: queryDasar, source: "ytmsearch" },
    { query: `${queryDasar} official audio`, source: "ytsearch" },
    { query: queryDasar, source: "scsearch" },
  ];

  for (const rencana of rencanaCari) {
    try {
      const res = await player.search(rencana, track.requester || null);
      if (!res?.tracks?.length) continue;

      const kandidat = res.tracks.filter(
        (t) =>
          t?.encoded &&
          t.encoded !== track.encoded &&
          (!idGagal || t.info?.identifier !== idGagal)
      );
      if (!kandidat.length) continue;

      if (durasiAsli > 0) {
        kandidat.sort((a, b) => {
          const diffA = Math.abs((a.info?.duration ?? a.info?.length ?? 0) - durasiAsli);
          const diffB = Math.abs((b.info?.duration ?? b.info?.length ?? 0) - durasiAsli);
          return diffA - diffB;
        });
      }

      return kandidat[0];
    } catch {
      continue;
    }
  }

  return null;
}

// --- Event Lavalink ---
client.on("raw", (d) => client.lavalink.sendRawData(d));

client.lavalink.nodeManager.on("connect", async (node) => {
  console.log(`Lavalink "${node.id}" berhasil tersambung!`);
  const pingMs = await cekPingNode(node);

  if (sudahPulihkanSesi || sedangPulih) return;
  if (!fs.existsSync(FILE_SESI)) {
    sudahPulihkanSesi = true;
    return;
  }

  const totalNode = client.lavalink.nodeManager.nodes.size;
  const pingTinggi = pingMs === null || pingMs > BATAS_PING_TINGGI_MS;

  if (pingTinggi && totalNode > 1) {
    // Beri jeda 2.5 detik biar node lain yang lebih cepat sempat konek duluan
    setTimeout(async () => {
      if (sudahPulihkanSesi || sedangPulih) return;
      const terbaik = await pilihNodeTerbaik({ cekUlangJikaKosong: false });
      if (terbaik) await pulihkanSesi(terbaik);
    }, 2500).unref();
  } else {
    await pulihkanSesi(node);
  }
});

client.lavalink.nodeManager.on("disconnect", (node) => {
  pingNodeCache.delete(node.id);
});

client.lavalink.nodeManager.on("error", (node, error) => {
  console.error(`Error di Lavalink "${node.id}":`, error.message);
});

client.lavalink.on("trackStart", async (player, track) => {
  const trackLama = trackAktifTerakhir.get(player.guildId);
  const baruPindahNode =
    trackLama &&
    trackLama.encoded === track.encoded &&
    Date.now() - (waktuPindahNode.get(player.guildId) || 0) < 5000;

  if (skipPushRiwayat.has(player.guildId)) {
    skipPushRiwayat.delete(player.guildId);
  } else if (!baruPindahNode) {
    arsipkanTrackAktif(player.guildId);
  }
  trackAktifTerakhir.set(player.guildId, track);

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
  if (sedangPindahNode.has(player.guildId)) return;
  arsipkanTrackAktif(player.guildId);
  hapusPlayNextGuild(player.guildId);
  hapusPesanTerakhir(player.guildId);
  mulaiTimerIdle(player);
  resetStatusJikaSepi(player.guildId);
  updateStatusVoice(player, null);
  simpanSesiOtomatis();
});

client.lavalink.on("playerDestroy", (player) => {
  if (sedangShutdown || sedangPindahNode.has(player.guildId)) return;
  batalTimerKosong(player.guildId);
  batalTimerIdle(player.guildId);
  hapusPlayNextGuild(player.guildId);
  hapusPesanTerakhir(player.guildId);
  bersihkanSesiGuild(player.guildId);
  resetStatusJikaSepi(player.guildId);
  updateStatusVoice(player, null);
  simpanSesiOtomatis();
});

client.lavalink.on("trackError", async (player, track, payload) => {
  console.error("Gagal memutar lagu:", track?.info?.title, payload);

  if (trackAktifTerakhir.get(player.guildId) === track) {
    trackAktifTerakhir.delete(player.guildId);
  }

  const alasanError =
    payload?.exception?.message ||
    payload?.exception?.cause ||
    payload?.error ||
    "Gagal diputar";
  const channel = client.channels.cache.get(player.textChannelId);
  const kunciTrack = track?.info?.identifier || track?.encoded;

  // Pengaman biar nggak looping kalau versi alternatifnya ikut gagal
  if (!track || (kunciTrack && trackSudahFallback.has(kunciTrack))) {
    if (kunciTrack) trackSudahFallback.delete(kunciTrack);
    catatLaguBermasalah(track, "KE-SKIP - Fallback Gagal", alasanError);
    if (channel && track?.info?.title) {
      channel
        .send(`⚠️ Gagal memutar **${track.info.title}** (versi alternatif juga gagal), otomatis dilewati.`)
        .then((msg) => setTimeout(() => msg.delete().catch(() => {}), 10000))
        .catch(() => {});
    }
    return;
  }

  const pengganti = await cariPenggantiAudio(player, track);
  const activePlayer = client.lavalink.getPlayer(player.guildId);

  if (!pengganti || !activePlayer) {
    catatLaguBermasalah(track, "KE-SKIP - Pengganti Tidak Ketemu", alasanError);
    if (channel && track?.info?.title) {
      channel
        .send(`⚠️ Gagal memutar **${track.info.title}** (video dibatasi & versi audio tidak ketemu), otomatis dilewati.`)
        .then((msg) => setTimeout(() => msg.delete().catch(() => {}), 10000))
        .catch(() => {});
    }
    return;
  }

  const kunciPengganti = pengganti.info?.identifier || pengganti.encoded;
  if (kunciPengganti) {
    trackSudahFallback.add(kunciPengganti);
    setTimeout(() => trackSudahFallback.delete(kunciPengganti), 60_000).unref();
  }

  try {
    const sedangJalan = activePlayer.queue.current;

    if (!activePlayer.playing && !activePlayer.paused) {
      batalTimerIdle(activePlayer.guildId);
      skipPushRiwayat.add(activePlayer.guildId);
      await activePlayer.play({ clientTrack: pengganti, paused: false });
    } else if (
      sedangJalan &&
      sedangJalan.encoded !== track.encoded &&
      activePlayer.position < 5000
    ) {
      activePlayer.queue.tracks.unshift(sedangJalan);
      if (activePlayer.queue.utils?.save) {
        await activePlayer.queue.utils.save();
      }
      skipPushRiwayat.add(activePlayer.guildId);
      await activePlayer.play({ clientTrack: pengganti, paused: false });
    } else if (sedangJalan && sedangJalan.encoded === track.encoded) {
      skipPushRiwayat.add(activePlayer.guildId);
      await activePlayer.play({ clientTrack: pengganti, paused: false });
    } else {
      activePlayer.queue.tracks.unshift(pengganti);
      if (activePlayer.queue.utils?.save) {
        await activePlayer.queue.utils.save();
      }
      updatePanelAktif(activePlayer);
      simpanSesiOtomatis();
    }

    catatLaguBermasalah(track, "DIALIHKAN KE AUDIO", `${alasanError} -> ${pengganti.info.title}`);

    if (channel) {
      channel
        .send(
          `🔁 Video klip **${track.info.title}** gagal diputar — otomatis dialihkan ke versi audio: **${pengganti.info.title}** (*${pengganti.info.author}*).`
        )
        .then((msg) => setTimeout(() => msg.delete().catch(() => {}), 12000))
        .catch(() => {});
    }
  } catch (err) {
    skipPushRiwayat.delete(activePlayer.guildId);
    catatLaguBermasalah(track, "KE-SKIP - Gagal Putar Pengganti", err.message);
    console.error("Gagal memutar track pengganti:", err.message);
  }
});

client.lavalink.on("trackStuck", (player, track, payload) => {
  const batasMs = payload?.thresholdMs ? `Macet > ${payload.thresholdMs}ms` : "Audio macet";
  console.error("Lagu macet (trackStuck):", track?.info?.title, batasMs);
  catatLaguBermasalah(track, "KE-SKIP - Macet", batasMs);
});

// --- Event Discord Ready & Server Baru ---
client.once(Events.ClientReady, async (readyClient) => {
  console.log(`Bot online sebagai ${readyClient.user.tag}!`);
  setStatusIdle();

  await client.lavalink.init({
    id: readyClient.user.id,
    username: readyClient.user.username,
  });

  for (const guild of readyClient.guilds.cache.values()) {
    await guild.commands.set(commands).catch(console.error);
  }
  console.log("Bot siap dipakai!");
});

client.on(Events.GuildCreate, async (guild) => {
  await guild.commands.set(commands).catch(console.error);
  console.log(`Slash command didaftarkan ke server baru: ${guild.name}`);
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

      if (commandName === "status") {
        const tampilan = interaction.options.getString("tampilan") || "private";
        const isPublic = tampilan === "public";
        const mulai = Date.now();
        await interaction.deferReply(isPublic ? {} : { flags: MessageFlags.Ephemeral });
        const pingRespons = Date.now() - mulai;
        const payload = await buatPayloadStatus(interaction.guildId, pingRespons, { isPublic });
        return interaction.editReply(payload);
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
        if (!player || dapatkanDaftarSesi(player).semua.length === 0) {
          return interaction.reply({
            content: "Playlist sesi ini masih kosong.",
            flags: MessageFlags.Ephemeral,
          });
        }
        const halaman = interaction.options.getInteger("halaman");
        return interaction.reply(buatHalamanQueue(player, halaman));
      }

      if (commandName === "shuffle" && !player) {
        const arsip = arsipSesiIdle.get(interaction.guildId);
        if (!arsip || arsip.tracks.length < 2 || Date.now() - arsip.savedAt > WAKTU_ARSIP_IDLE_MS) {
          arsipSesiIdle.delete(interaction.guildId);
          return interaction.reply({
            content: "Lagi nggak ada lagu yang diputar (dan nggak ada sesi idle yang bisa diacak ulang).",
            flags: MessageFlags.Ephemeral,
          });
        }

        const voiceChannel = interaction.member?.voice?.channel;
        if (!voiceChannel) {
          return interaction.reply({
            content: "Masuk ke voice channel dulu buat muter ulang playlist sesi terakhir!",
            flags: MessageFlags.Ephemeral,
          });
        }

        await interaction.deferReply();
        const nodeTerbaik = await pilihNodeTerbaik({ cekUlangJikaKosong: true });
        if (!nodeTerbaik) {
          return interaction.editReply(
            "Semua server Lavalink lagi offline sekarang. Coba cek `/status` ya."
          );
        }

        const daftarTrack = await bangunUlangDaftarTrack(nodeTerbaik, arsip.tracks);
        if (daftarTrack.length < 2) {
          arsipSesiIdle.delete(interaction.guildId);
          return interaction.editReply("Gagal memuat ulang lagu dari sesi terakhir.");
        }

        arsipSesiIdle.delete(interaction.guildId);
        const acak = acakArray(daftarTrack);
        const [laguPertama, ...sisa] = acak;

        const newPlayer = client.lavalink.createPlayer({
          guildId: interaction.guildId,
          voiceChannelId: voiceChannel.id,
          textChannelId: interaction.channelId,
          node: nodeTerbaik.id,
          selfDeaf: true,
          volume: 100,
        });

        if (!newPlayer.connected) await newPlayer.connect();
        riwayatSesi.set(interaction.guildId, []);
        if (sisa.length > 0) {
          await newPlayer.queue.add(sisa);
        }

        skipPushRiwayat.add(interaction.guildId);
        try {
          await newPlayer.play({ clientTrack: laguPertama, paused: false });
        } catch (err) {
          skipPushRiwayat.delete(interaction.guildId);
          throw err;
        }

        return interaction.editReply(
          `🔀 Masuk VC lagi & mengacak ulang seluruh **${acak.length}** lagu dari sesi terakhir — mulai dari **${laguPertama.info.title}**!`
        );
      }
      
      const butuhLaguAktif = !["stop", "previous", "jump", "move", "shuffle", "switchnode"].includes(commandName);
      if (!player || (butuhLaguAktif && !player.queue.current)) {
        return interaction.reply({
          content:
            commandName === "stop" || commandName === "switchnode"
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

      if (commandName === "switchnode") {
        const nodeDiminta = interaction.options.getString("node")?.trim();
        await interaction.deferReply();

        let targetNodeId = nodeDiminta;
        if (!targetNodeId) {
          const alternatif = await pilihNodeTerbaik({
            excludeId: player.node?.id,
            cekUlangJikaKosong: true,
          });
          if (!alternatif) {
            return interaction.editReply(
              "Nggak ada server Lavalink cadangan lain yang sedang online."
            );
          }
          targetNodeId = alternatif.id;
        }

        const hasil = await pindahNodePlayer(player, targetNodeId);
        return interaction.editReply(hasil.pesan);
      }

      if (commandName === "previous") {
        const hasil = await putarLaguSebelumnya(player);
        return interaction.reply({
          content: hasil.pesan,
          flags: hasil.ok ? undefined : MessageFlags.Ephemeral,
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
          arsipkanTrackAktif(player.guildId);
          await player.stopPlaying();
          hapusPesanTerakhir(player.guildId);
          mulaiTimerIdle(player);
          resetStatusJikaSepi(player.guildId);
          updateStatusVoice(player, null);
          simpanSesiOtomatis();
          return interaction.reply(
            "⏭️ Lagu dilewati. Antrean berikutnya udah kosong (pakai `/previous`, `/jump`, atau `/shuffle` buat putar ulang)."
          );
        }
        await player.skip();
        return interaction.reply("⏭️ Lagu dilewati!");
      }

      if (commandName === "shuffle") {
        const paksaSemua = interaction.options.getBoolean("semua") ?? false;
        const hasil = await acakPlaylistSesi(player, paksaSemua);

        if (hasil.status === "tawar_semua") {
          return interaction.reply({
            content: hasil.pesan,
            components: [buatTombolAcakSemua()],
            flags: MessageFlags.Ephemeral,
          });
        }

        return interaction.reply({
          content: hasil.pesan,
          flags: hasil.status === "ok" ? undefined : MessageFlags.Ephemeral,
        });
      }

      if (commandName === "stop") {
        arsipSesiIdle.delete(interaction.guildId);
        await player.destroy();
        return interaction.reply("⏹️ Musik dihentikan, playlist sesi di-reset, dan bot keluar dari voice channel.");
      }
    }

    // 2. TOMBOL INTERAKTIF (BUTTONS)
    if (interaction.isButton()) {
      if (interaction.customId === "btn_help") {
        return interaction.reply({
          embeds: [buatEmbedHelp()],
          flags: MessageFlags.Ephemeral,
        });
      }

      // Tombol Refresh di embed /status
      // Tombol Refresh di embed /status
    if (interaction.customId === "btn_status_refresh") {
      const isPublic = !interaction.message?.flags?.has(MessageFlags.Ephemeral);
      const mulai = Date.now();
      await interaction.deferUpdate();
      const pingRespons = Date.now() - mulai;
      const payload = await buatPayloadStatus(interaction.guildId, pingRespons, { isPublic });
      return interaction.editReply(payload);
    }

    // Tombol Summon /status private ke chat publik
    if (interaction.customId === "btn_status_summon") {
      const mulai = Date.now();
      await interaction.deferUpdate();
      const pingRespons = Date.now() - mulai;
      const payloadPublik = await buatPayloadStatus(interaction.guildId, pingRespons, {
        isPublic: true,
      });

      await interaction.editReply({
        embeds: payloadPublik.embeds,
        components: buatBarisTombolStatus(interaction.guildId, {
          isPublic: false,
          sudahDiSummon: true,
        }),
      });

      if (interaction.channel) {
        await interaction.channel
          .send({
            content: `📡 Status di-summon oleh <@${interaction.user.id}>:`,
            ...payloadPublik,
          })
          .catch(() => {});
      }
      return;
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

      // Tombol Lirik di panel utama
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

      // Navigasi halaman playlist sesi
      if (interaction.customId.startsWith("queue_page_")) {
        if (!player || dapatkanDaftarSesi(player).semua.length === 0) {
          return interaction.update({
            content: "Playlist sesi udah kosong.",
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

      // Tombol lihat Playlist Sesi (siapa saja boleh lihat)
      if (interaction.customId === "btn_queue") {
        if (!player || dapatkanDaftarSesi(player).semua.length === 0) {
          return interaction.reply({
            content: "Playlist sesi masih kosong.",
            flags: MessageFlags.Ephemeral,
          });
        }
        return interaction.reply({
          ...buatHalamanQueue(player, null),
          flags: MessageFlags.Ephemeral,
        });
      }

      // Validasi: tombol kontrol lain wajib di voice channel yang sama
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

      // Tombol Pindah Node dari embed /status
      // Tombol Pindah Node dari embed /status
    if (interaction.customId.startsWith("btn_switchnode_")) {
      const targetNodeId = interaction.customId.replace("btn_switchnode_", "");
      const isPublic = !interaction.message?.flags?.has(MessageFlags.Ephemeral);
      const mulai = Date.now();
      await interaction.deferUpdate();
      const pingRespons = Date.now() - mulai;

      const hasil = await pindahNodePlayer(player, targetNodeId);

      if (hasil.ok) {
        const payloadStatus = await buatPayloadStatus(interaction.guildId, pingRespons, {
          isPublic,
        });
        await interaction.editReply(payloadStatus).catch(() => {});

        if (interaction.channel) {
          interaction.channel
            .send(`<@${interaction.user.id}> ${hasil.pesan}`)
            .then((msg) => setTimeout(() => msg.delete().catch(() => {}), 10_000))
            .catch(() => {});
        }
        return;
      }

      return interaction.followUp({
        content: hasil.pesan,
        flags: MessageFlags.Ephemeral,
      });
    }

      // Tombol Play Upcoming dari balasan /play
      if (interaction.customId.startsWith("btn_playnext_")) {
        const token = interaction.customId.replace("btn_playnext_", "");
        const data = daftarPlayNext.get(token);

        if (!data) {
          await interaction.update({
            components: [buatTombolPlayUpcoming(token, true, "Sudah Kedaluwarsa")],
          });
          return interaction.followUp({
            content: "Tombol ini sudah tidak aktif (lagu mungkin sudah diputar atau sesi sudah di-reset).",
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
            content: "Lagu ini sudah nggak ada di antrean berikutnya.",
            flags: MessageFlags.Ephemeral,
          });
        }

        if (idx === 0) {
          await interaction.update({
            components: [buatTombolPlayUpcoming(token, true, "Sudah di Antrean #1")],
          });
          return interaction.followUp({
            content: "Lagu ini memang sudah ada di urutan berikutnya!",
            flags: MessageFlags.Ephemeral,
          });
        }

        const [lagu] = player.queue.tracks.splice(idx, 1);
        player.queue.tracks.splice(0, 0, lagu);
        if (player.queue.utils?.save) {
          await player.queue.utils.save();
        }
        updatePanelAktif(player);
        simpanSesiOtomatis();

        await interaction.update({
          components: [buatTombolPlayUpcoming(token, true, "Dinaikkan ke Berikutnya")],
        });

        return interaction.followUp({
          content: `⏫ <@${interaction.user.id}> menaikkan **${lagu.info.title}** jadi lagu berikutnya!`,
        });
      }

      if (interaction.customId === "btn_prev") {
        const hasil = await putarLaguSebelumnya(player);
        return interaction.reply({
          content: hasil.ok ? `<@${interaction.user.id}> ${hasil.pesan}` : hasil.pesan,
          flags: hasil.ok ? undefined : MessageFlags.Ephemeral,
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
          arsipkanTrackAktif(player.guildId);
          await player.stopPlaying();
          hapusPesanTerakhir(player.guildId);
          mulaiTimerIdle(player);
          resetStatusJikaSepi(player.guildId);
          updateStatusVoice(player, null);
          simpanSesiOtomatis();
          return interaction.reply({
            content: `⏭️ <@${interaction.user.id}> melewati lagu. Antrean berikutnya kosong (pakai \`/previous\`, \`/jump\`, atau \`/shuffle\` buat putar ulang).`,
          });
        }
        await player.skip();
        return interaction.reply({
          content: `⏭️ <@${interaction.user.id}> melewati lagu.`,
        });
      }

      if (interaction.customId === "btn_shuffle") {
        const hasil = await acakPlaylistSesi(player, false);

        if (hasil.status === "tawar_semua") {
          return interaction.reply({
            content: hasil.pesan,
            components: [buatTombolAcakSemua()],
            flags: MessageFlags.Ephemeral,
          });
        }

        if (hasil.status !== "ok") {
          return interaction.reply({
            content: hasil.pesan,
            flags: MessageFlags.Ephemeral,
          });
        }

        return interaction.reply({
          content: `🔀 <@${interaction.user.id}> ${hasil.pesanAksi}`,
        });
      }

      // Konfirmasi tombol "Acak Ulang Semua Sesi"
      if (interaction.customId === "btn_shuffle_all") {
        const hasil = await acakPlaylistSesi(player, true);
        if (hasil.status !== "ok") {
          return interaction.update({
            content: hasil.pesan,
            components: [],
          });
        }

        await interaction.update({
          content: "✅ Beres! Seluruh lagu di sesi ini udah diacak ulang.",
          components: [],
        });

        if (interaction.channel) {
          await interaction.channel
            .send(`🔀 <@${interaction.user.id}> ${hasil.pesanAksi}`)
            .catch(() => {});
        }
        return;
      }

      if (interaction.customId === "btn_stop") {
        arsipSesiIdle.delete(interaction.guildId);
        await player.destroy();
        return interaction.reply({
          content: `⏹️ <@${interaction.user.id}> menghentikan musik & mereset playlist sesi.`,
        });
      }

      // Buka pop-up form untuk Jump To
      if (interaction.customId === "btn_jump") {
        const totalSesi = dapatkanDaftarSesi(player).semua.length;
        if (totalSesi < 2) {
          return interaction.reply({
            content: "Minimal harus ada 2 lagu di playlist sesi buat lompat.",
            flags: MessageFlags.Ephemeral,
          });
        }

        const modal = new ModalBuilder()
          .setCustomId("modal_jump")
          .setTitle("Lompat ke Lagu");

        const inputTujuan = new TextInputBuilder()
          .setCustomId("input_tujuan")
          .setLabel(`Nomor urutan tujuan di playlist (1 - ${totalSesi})`)
          .setPlaceholder("Contoh: 1 atau 5")
          .setStyle(TextInputStyle.Short)
          .setRequired(true);

        modal.addComponents(new ActionRowBuilder().addComponents(inputTujuan));
        return interaction.showModal(modal);
      }

      // Buka pop-up form untuk Move Lagu
      if (interaction.customId === "btn_move") {
        const totalSesi = dapatkanDaftarSesi(player).semua.length;
        if (totalSesi < 2) {
          return interaction.reply({
            content: "Minimal harus ada 2 lagu di playlist sesi buat dipindah.",
            flags: MessageFlags.Ephemeral,
          });
        }

        const modal = new ModalBuilder()
          .setCustomId("modal_move")
          .setTitle("Pindahkan Urutan Lagu");

        const inputDari = new TextInputBuilder()
          .setCustomId("input_dari")
          .setLabel(`Dari urutan nomor berapa? (1 - ${totalSesi})`)
          .setPlaceholder("Contoh: 5")
          .setStyle(TextInputStyle.Short)
          .setRequired(true);

        const inputKe = new TextInputBuilder()
          .setCustomId("input_ke")
          .setLabel(`Pindah ke urutan nomor berapa? (1 - ${totalSesi})`)
          .setPlaceholder("Contoh: 2")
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
        if (!player || dapatkanDaftarSesi(player).semua.length === 0) {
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
        if (!player || dapatkanDaftarSesi(player).semua.length === 0) {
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
  if (sedangShutdown || sedangPindahNode.has((newState.guild || oldState.guild).id)) return;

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

  if (oldState.channelId !== botChannelId && newState.channelId !== botChannelId) {
    return;
  }

  const voiceChannel = guild.channels.cache.get(botChannelId);
  if (!voiceChannel) return;

  const jumlahMember = voiceChannel.members.filter((m) => !m.user.bot).size;

  if (jumlahMember === 0) {
    if (timerKosong.has(guild.id)) return;

    let autoPaused = false;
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
