const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
} = require("@whiskeysockets/baileys");
const pino = require("pino");
const ffmpeg = require("fluent-ffmpeg");
const sharp = require("sharp");
const http = require("http");
const fs = require("fs");
const path = require("path");

const MEDIA_DIR = path.join(__dirname, "media_tmp");
fs.mkdirSync(MEDIA_DIR, { recursive: true });

let sockInstance = null;
let myJid = null;
let isConnected = false;
const recentVideos = new Map();

function getCommandsMenu() {
  return [
    "📌 *قائمة الأوامر:*",
    "• `.` — عرض قائمة الأوامر",
    "• `.stee` — ردّ على فيديو قصير لتحويله إلى ملصق صوتي مع صوت",
    "• `.ping` — فحص حالة الاتصال",
  ].join("\n");
}

async function convertVideoToSoundStickerAssets(videoBuffer, idPrefix) {
  const inputPath = path.join(MEDIA_DIR, `${idPrefix}_input.mp4`);
  const framePath = path.join(MEDIA_DIR, `${idPrefix}_frame.png`);
  const stickerPath = path.join(MEDIA_DIR, `${idPrefix}_sticker.webp`);
  const audioPath = path.join(MEDIA_DIR, `${idPrefix}_audio.ogg`);

  fs.writeFileSync(inputPath, videoBuffer);

  await new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .noVideo()
      .audioCodec("libopus")
      .audioBitrate("64k")
      .format("ogg")
      .save(audioPath)
      .on("end", resolve)
      .on("error", reject);
  });

  await new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .outputOptions(["-ss", "00:00:00.2", "-vframes", "1"])
      .save(framePath)
      .on("end", resolve)
      .on("error", reject);
  });

  await sharp(framePath)
    .resize(512, 512, {
      fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .webp({ quality: 85 })
    .toFile(stickerPath);

  return {
    stickerBuffer: fs.existsSync(stickerPath) ? fs.readFileSync(stickerPath) : null,
    audioBuffer: fs.existsSync(audioPath) ? fs.readFileSync(audioPath) : null,
    cleanup: () => {
      for (const file of [inputPath, framePath, stickerPath, audioPath]) {
        if (fs.existsSync(file)) fs.unlinkSync(file);
      }
    },
  };
}

async function startBridge() {
  const { state, saveCreds } = await useMultiFileAuthState("./auth_wa");

  const sock = makeWASocket({
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: "silent" }),
    browser: ["Ubuntu", "Chrome", "22.04.4"],
  });

  sockInstance = sock;
  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === "open") {
      isConnected = true;
      myJid = sock.user?.id ? sock.user.id.split(":")[0] + "@s.whatsapp.net" : null;
      console.log("✅ تم ربط الحساب بنجاح:", myJid);
    }
    if (connection === "close") {
      isConnected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      if (shouldReconnect) startBridge();
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      if (!msg.message) continue;
      const remoteJid = msg.key.remoteJid;

      const isSelfChat =
        msg.key.fromMe &&
        myJid &&
        (remoteJid === myJid || remoteJid.startsWith(myJid.split("@")[0]));

      if (!isSelfChat) continue;

      if (msg.message.videoMessage) {
        recentVideos.set(msg.key.id, msg);
        if (recentVideos.size > 40) {
          const firstKey = recentVideos.keys().next().value;
          recentVideos.delete(firstKey);
        }
      }

      const bodyText = (
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        ""
      ).trim();

      if (bodyText === ".") {
        await sock.sendMessage(remoteJid, { text: getCommandsMenu() }, { quoted: msg });
        continue;
      }

      if (bodyText === ".ping") {
        await sock.sendMessage(remoteJid, { text: "🏓 الجسر يعمل بنجاح!" }, { quoted: msg });
        continue;
      }

      if (bodyText === ".stee") {
        const quotedInfo = msg.message.extendedTextMessage?.contextInfo;
        const quotedId = quotedInfo?.stanzaId;
        const quotedVideo = quotedInfo?.quotedMessage?.videoMessage;

        let targetMsg = quotedId ? recentVideos.get(quotedId) : null;
        if (!targetMsg && quotedVideo) {
          targetMsg = {
            key: { remoteJid, fromMe: true, id: quotedId },
            message: { videoMessage: quotedVideo },
          };
        }

        if (!targetMsg || !targetMsg.message?.videoMessage) {
          await sock.sendMessage(
            remoteJid,
            { text: "⚠️ ردّ بالأمر *.stee* على رسالة فيديو قصير." },
            { quoted: msg }
          );
          continue;
        }

        await sock.sendMessage(
          remoteJid,
          { text: "⏳ جاري تحويل الفيديو إلى ملصق صوتي..." },
          { quoted: msg }
        );

        try {
          const videoBuffer = await downloadMediaMessage(
            targetMsg,
            "buffer",
            {},
            {
              logger: pino({ level: "silent" }),
              reuploadRequest: sock.updateMediaMessage,
            }
          );

          const assets = await convertVideoToSoundStickerAssets(
            videoBuffer,
            `stee_${Date.now()}`
          );

          if (assets.stickerBuffer) {
            await sock.sendMessage(
              remoteJid,
              { sticker: assets.stickerBuffer },
              { quoted: targetMsg }
            );
          }

          if (assets.audioBuffer) {
            await sock.sendMessage(
              remoteJid,
              {
                audio: assets.audioBuffer,
                mimetype: "audio/ogg; codecs=opus",
                ptt: true,
              },
              { quoted: targetMsg }
            );
          }

          assets.cleanup();
        } catch (err) {
          console.error("خطأ أثناء تنفيذ .stee:", err);
          await sock.sendMessage(
            remoteJid,
            { text: "❌ تعذر تحويل الفيديو، تأكد أن الملف فيديو صالح." },
            { quoted: msg }
          );
        }
      }
    }
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ ok: true, connected: isConnected, jid: myJid }));
  }

  // طلب كود ربط عبر رقم الهاتف من بوت التلجرام
  if (req.method === "POST" && req.url === "/pair") {
    try {
      const data = await readJsonBody(req);
      const cleanPhone = String(data.phone || "").replace(/\D/g, "");
      if (!cleanPhone || cleanPhone.length < 8) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ ok: false, error: "رقم الهاتف غير صحيح." }));
      }
      if (!sockInstance) {
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ ok: false, error: "الجسر لم يجهز بعد، حاول بعد ثوانٍ." }));
      }
      const code = await sockInstance.requestPairingCode(cleanPhone);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: true, code, phone: cleanPhone }));
    } catch (e) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

  if (req.method === "POST" && req.url === "/send-video-st") {
    try {
      const data = await readJsonBody(req);
      if (!sockInstance || !myJid || !isConnected) {
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ ok: false, error: "حساب واتساب غير مربوط بعد." }));
      }

      const { videoBase64 } = data;
      const videoBuffer = Buffer.from(videoBase64, "base64");
      const result = await convertVideoToSoundStickerAssets(videoBuffer, `tg_${Date.now()}`);

      if (result.stickerBuffer) {
        await sockInstance.sendMessage(myJid, { sticker: result.stickerBuffer });
      }
      if (result.audioBuffer) {
        await sockInstance.sendMessage(myJid, {
          audio: result.audioBuffer,
          mimetype: "audio/ogg; codecs=opus",
          ptt: true,
        });
      }
      result.cleanup();

      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

  res.writeHead(404);
  res.end();
});

const PORT = process.env.PORT || 3050;
server.listen(PORT, "0.0.0.0", () => {
  console.log(`🌐 خادم الجسر يعمل على المنفذ ${PORT}`);
});

startBridge();
