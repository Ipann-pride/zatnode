const express = require('express');
const path = require('path');
const fs = require('fs');

// Baca fail .env secara automatik jika wujud
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  const barisEnv = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const baris of barisEnv) {
    const padanan = baris.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
    if (padanan && !process.env[padanan[1]]) {
      process.env[padanan[1]] = (padanan[2] || '').replace(/^['"]|['"]$/g, '').trim();
    }
  }
}

const app = express();
const PORT = process.env.PORT || 3000;

const BLYNK_TOKEN = (process.env.BLYNK_TOKEN || '').trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const APP_ACCESS_KEY = (process.env.APP_ACCESS_KEY || '').trim();
const ESP32_SECRET_KEY = (process.env.ESP32_SECRET_KEY || '').trim();

// Kebenaran CORS untuk APK Android, IP WiFi & Cloudflare Tunnel
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-app-key, x-esp-key');
  res.header('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// Middleware 1: Lindungi endpoint aplikasi web / APK
function sahkanAksesAplikasi(req, res, next) {
  if (!APP_ACCESS_KEY) return next();
  const kunciDiterima = String(req.headers['x-app-key'] || '').trim();
  if (kunciDiterima !== APP_ACCESS_KEY) {
    return res.status(401).json({
      ok: false,
      error: 'Akses ditolak: Kunci Akses Aplikasi tidak sah.'
    });
  }
  next();
}

// Middleware 2: Lindungi endpoint komunikasi perkakasan ESP32
function sahkanESP32(req, res, next) {
  if (!ESP32_SECRET_KEY) return next();
  const kunciEsp = String(req.headers['x-esp-key'] || '').trim();
  if (kunciEsp !== ESP32_SECRET_KEY) {
    return res.status(401).json({
      ok: false,
      error: 'Akses ditolak: Kunci ESP32 tidak sah.'
    });
  }
  next();
}

// Middleware 3: Had kadar (Rate Limiter) untuk mengelakkan kuota Gemini API dihabiskan
const rekodHadAi = new Map();
function hadKadarAI(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const sekarang = Date.now();
  const tetingkapMs = 60 * 1000;
  const maksPermintaan = 15;

  const senaraiMasa = (rekodHadAi.get(ip) || []).filter((t) => sekarang - t < tetingkapMs);
  if (senaraiMasa.length >= maksPermintaan) {
    return res.status(429).json({
      ok: false,
      jawapan: '⚠️ Terlalu banyak soalan dalam masa seminit. Sila tunggu sebentar.'
    });
  }
  senaraiMasa.push(sekarang);
  rekodHadAi.set(ip, senaraiMasa);
  next();
}

let waktuKunciWeb = 0;
let masaSemakBlynkTerakhir = 0;

let state = {
  bmr: 0,
  keperluan: 0,
  diambil: 0,
  baki: 0,
  air: 0,
  bahasa: 'bm',
  amaran: '',
  masaKemaskini: 0,
  versiWeb: 0,
  perluSyncKeEsp: false
};

// Hanya guna BLYNK_TOKEN daripada .env (tidak boleh diubah dari luar)
async function hantarKeBlynk(pin, nilai) {
  if (!BLYNK_TOKEN) return;
  try {
    const url = `https://blynk.cloud/external/api/update?token=${encodeURIComponent(BLYNK_TOKEN)}&${pin}=${encodeURIComponent(nilai)}`;
    const res = await fetch(url);
    if (!res.ok) {
      const teks = await res.text();
      console.error(`Gagal hantar Blynk (${pin}):`, res.status, teks);
    }
  } catch (err) {
    console.error('Ralat hantar ke Blynk:', err.message);
  }
}

async function semakBlynkDariServer() {
  if (!BLYNK_TOKEN) return;
  if (Date.now() < waktuKunciWeb) return;
  if (Date.now() - masaSemakBlynkTerakhir < 2500) return;
  masaSemakBlynkTerakhir = Date.now();

  try {
    const base = `https://blynk.cloud/external/api/get?token=${encodeURIComponent(BLYNK_TOKEN)}`;
    const [r0, r1, r2, r3, r4] = await Promise.all([
      fetch(`${base}&V0`, { signal: AbortSignal.timeout(3500) }),
      fetch(`${base}&V1`, { signal: AbortSignal.timeout(3500) }),
      fetch(`${base}&V2`, { signal: AbortSignal.timeout(3500) }),
      fetch(`${base}&V3`, { signal: AbortSignal.timeout(3500) }),
      fetch(`${base}&V4`, { signal: AbortSignal.timeout(3500) })
    ]);

    if (!r0.ok || !r1.ok) return;

    const v0 = Number((await r0.text()).trim());
    const v1 = Number((await r1.text()).trim());
    const v2 = r2.ok ? Number((await r2.text()).trim()) : state.diambil;
    const v3 = r3.ok ? Number((await r3.text()).trim()) : state.baki;
    const v4 = r4.ok ? Number((await r4.text()).trim()) : state.air;

    if (Number.isNaN(v0) || Number.isNaN(v1)) return;

    if (v0 === 0 && v1 === 0 && state.bmr > 0) {
      console.log('🔄 Reset dikesan daripada Blynk Cloud / ESP32!');
      state.bmr = 0;
      state.keperluan = 0;
      state.diambil = 0;
      state.baki = 0;
      state.air = 0;
      state.amaran = '';
      state.perluSyncKeEsp = false;
      return;
    }

    const espLokalAktif = Boolean(state.masaKemaskini && (Date.now() - state.masaKemaskini < 10000));
    if (!espLokalAktif && v0 > 0) {
      state.perluSyncKeEsp = false;
      state.bmr = Number(v0.toFixed(1));
      state.keperluan = Number(v1.toFixed(1));
      if (!Number.isNaN(v2)) state.diambil = Number(v2.toFixed(1));
      if (!Number.isNaN(v3)) state.baki = Number(v3.toFixed(1));
      if (!Number.isNaN(v4)) state.air = Math.round(v4);
    }
  } catch (err) {
    // Abaikan ralat rangkaian sementara
  }
}

function tunggu(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function panggilGeminiDenganSandaran(arahanSistem, contents) {
  const senaraiPercubaan = [
    { model: 'gemini-2.5-flash', jedaMs: 0, hadMasaMs: 8000 },
    { model: 'gemini-2.5-flash-lite', jedaMs: 200, hadMasaMs: 8000 },
    { model: 'gemini-flash-lite-latest', jedaMs: 200, hadMasaMs: 8000 }
  ];

  let ralatTerakhir = null;

  for (const cuba of senaraiPercubaan) {
    if (cuba.jedaMs > 0) await tunggu(cuba.jedaMs);

    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${cuba.model}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': GEMINI_API_KEY
          },
          signal: AbortSignal.timeout(cuba.hadMasaMs),
          body: JSON.stringify({
            systemInstruction: {
              parts: [{ text: arahanSistem }]
            },
            contents,
            generationConfig: {
              temperature: 0.7,
              maxOutputTokens: 650
            }
          })
        }
      );

      const data = await response.json();
      if (response.ok) {
        return { ok: true, data };
      }

      ralatTerakhir = data;
      if (response.status !== 429 && response.status !== 503 && response.status !== 404) {
        break;
      }
    } catch (err) {
      ralatTerakhir = { error: { code: 503, message: 'Pelayan lambat, mencuba model seterusnya.' } };
    }
  }

  return { ok: false, data: ralatTerakhir };
}

// 1. Endpoint Chatbot AI Generatif (Terbuka untuk localhost & pelawat luar, dilindungi rate limit)
app.post('/api/tanya-ai', hadKadarAI, async (req, res) => {
  const { soalan, bahasa, konteks, sejarah } = req.body;
  const isBM = bahasa !== 'bi';

  if (!soalan || String(soalan).trim() === '') {
    return res.status(400).json({ ok: false, jawapan: isBM ? 'Sila masukkan soalan.' : 'Please enter a question.' });
  }

  if (!GEMINI_API_KEY) {
    return res.json({
      ok: true,
      jawapan: isBM
        ? '⚠️ Kunci API AI (GEMINI_API_KEY) belum ditetapkan di pelayan.'
        : '⚠️ AI API Key (GEMINI_API_KEY) is not set on the server.'
    });
  }

  const k = konteks || {};
  const bmrVal = Number((Number(k.bmr) || state.bmr || 0).toFixed(1));
  const perluVal = Number((Number(k.keperluanKalori) || state.keperluan || 0).toFixed(1));
  const diambilVal = Number((Number(k.kaloriDiambil) || state.diambil || 0).toFixed(1));
  const bakiVal = Number((Number(k.bakiKalori) || state.baki || 0).toFixed(1));
  const airVal = Math.round(Number(k.airDiambil) || state.air || 0);
  const beratVal = Number(k.beratPengguna) || 0;
  const tinggiVal = Number(k.tinggiPengguna) || 0;
  const bmiText = (beratVal > 0 && tinggiVal > 0)
    ? (beratVal / Math.pow(tinggiVal / 100, 2)).toFixed(1)
    : 'Belum diisi';

  const arahanSistem = isBM
    ? `Anda ialah pembantu kesihatan dan pemakanan pintar dalam aplikasi IoT "ZatNode".
Jawab setiap soalan pengguna secara semula jadi, mesra, tepat, dan berbeza mengikut konteks soalan (jangan guna skrip berulang).
Gunakan Bahasa Melayu yang santai tetapi profesional, ringkas (3-5 ayat atau poin pendek), dan praktikal.
Data kesihatan semasa pengguna:
- BMR Asas: ${bmrVal} kcal
- Keperluan Kalori Harian: ${perluVal} kcal
- Kalori Sudah Diambil: ${diambilVal} kcal
- Baki Kalori Hari Ini: ${bakiVal} kcal
- Pengambilan Air: ${airVal} / 2500 ml
- BMI Semasa: ${bmiText}
Rujuk data di atas jika pengguna bertanya tentang status, baki kalori, air, cadangan makanan, atau BMI mereka.`
    : `You are an intelligent health and nutrition assistant inside the "ZatNode" IoT app.
Answer every user question naturally, helpfully, and uniquely tailored to their prompt (never give rigid canned scripts).
Reply in clear, friendly English, keeping answers concise (3-5 sentences or short bullet points) and actionable.
User's live health metrics:
- Base BMR: ${bmrVal} kcal
- Daily Calorie Requirement: ${perluVal} kcal
- Calories Consumed: ${diambilVal} kcal
- Remaining Calories Today: ${bakiVal} kcal
- Water Intake: ${airVal} / 2500 ml
- Current BMI: ${bmiText}
Reference these metrics whenever the user asks about their status, remaining calories, water intake, meal ideas, or BMI.`;

  const contents = [];
  if (Array.isArray(sejarah)) {
    for (const item of sejarah.slice(-6)) {
      if (item && (item.role === 'user' || item.role === 'model') && item.text) {
        contents.push({
          role: item.role,
          parts: [{ text: String(item.text) }]
        });
      }
    }
  }
  contents.push({
    role: 'user',
    parts: [{ text: String(soalan).trim() }]
  });

  try {
    const hasil = await panggilGeminiDenganSandaran(arahanSistem, contents);

    if (!hasil.ok) {
      console.error('Ralat Gemini API:', hasil.data);
      const kodRalat = hasil.data?.error?.code;
      if (kodRalat === 503) {
        return res.json({
          ok: false,
          jawapan: isBM
            ? '⚠️ Pelayan AI Google sedang mengalami trafik tinggi buat sementara waktu. Sila klik hantar semula dalam 5 saat.'
            : '⚠️ Google AI servers are experiencing high demand right now. Please retry in 5 seconds.'
        });
      }
      if (kodRalat === 429) {
        return res.json({
          ok: false,
          jawapan: isBM
            ? '⚠️ Had kuota harian Free Tier kunci API ini telah habis. Sila tukar kunci API projek baharu.'
            : '⚠️ Daily Free Tier quota for this API key is exhausted. Please use a new project API key.'
        });
      }
      const sebabRalat = hasil.data?.error?.message || 'Pelayan AI tidak dapat dihubungi.';
      return res.json({
        ok: false,
        jawapan: isBM ? `⚠️ Ralat AI: ${sebabRalat}` : `⚠️ AI Error: ${sebabRalat}`
      });
    }

    const teksJawapan =
      hasil.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ||
      (isBM ? 'Maaf, saya tidak dapat menjana jawapan buat masa ini.' : 'Sorry, I could not generate an answer right now.');

    return res.json({ ok: true, jawapan: teksJawapan });
  } catch (err) {
    console.error('Ralat sambungan AI:', err.message);
    return res.json({
      ok: false,
      jawapan: isBM
        ? '⚠️ Gagal menghubungi pelayan AI. Pastikan sambungan internet aktif.'
        : '⚠️ Failed to reach AI server. Please check your internet connection.'
    });
  }
});

// 2. Dipanggil oleh index.html / APK setiap 2 saat (Dilindungi x-app-key)
app.get('/api/data-esp32', sahkanAksesAplikasi, async (req, res) => {
  await semakBlynkDariServer();
  const espAktif = Boolean(state.masaKemaskini && (Date.now() - state.masaKemaskini < 10000));

  return res.json({
    aksesLokal: true,
    blynkOnline: Boolean(BLYNK_TOKEN) || espAktif,
    masaKemaskini: state.masaKemaskini,
    perluSyncKeEsp: state.perluSyncKeEsp,
    bmr: state.bmr,
    keperluan: state.keperluan,
    diambil: state.diambil,
    baki: state.baki,
    air: state.air,
    amaran: state.amaran
  });
});

// 3. Dipanggil oleh perkakasan ESP32-S3 (Dilindungi x-esp-key)
app.post('/api/data-esp32', sahkanESP32, (req, res) => {
  const { bmr, keperluan, diambil, baki, air, amaran, versiDiterima, reset } = req.body;
  const espSudahAktif = Boolean(state.masaKemaskini && (Date.now() - state.masaKemaskini < 15000));
  state.masaKemaskini = Date.now();

  if (amaran && String(amaran).trim() !== '') {
    state.amaran = String(amaran).trim();
  }

  const espBaruReset = Boolean(reset) || (Number(bmr) === 0 && Number(keperluan) === 0 && state.bmr > 0 && espSudahAktif);
  if (espBaruReset) {
    console.log('🔄 Reset dikesan daripada ESP32!');
    state.bmr = 0;
    state.keperluan = 0;
    state.diambil = 0;
    state.baki = 0;
    state.air = 0;
    state.amaran = '';
    state.perluSyncKeEsp = false;
    return res.json({ status: 'RESET_OK', versiWeb: state.versiWeb });
  }

  if (typeof versiDiterima === 'number' && versiDiterima < state.versiWeb) {
    return res.json({
      status: 'SYNC_WEB',
      versiWeb: state.versiWeb,
      bmr: state.bmr,
      keperluan: state.keperluan,
      diambil: state.diambil,
      baki: state.baki,
      air: state.air
    });
  }

  state.perluSyncKeEsp = false;

  if (bmr !== undefined) state.bmr = Number((Number(bmr) || 0).toFixed(1));
  if (keperluan !== undefined) state.keperluan = Number((Number(keperluan) || 0).toFixed(1));
  if (diambil !== undefined) state.diambil = Number((Number(diambil) || 0).toFixed(1));
  if (baki !== undefined) {
    state.baki = Number((Number(baki) || 0).toFixed(1));
  } else {
    state.baki = Math.max(0, Number((state.keperluan - state.diambil).toFixed(1)));
  }
  if (air !== undefined) state.air = Math.round(Number(air) || 0);

  return res.json({ status: 'OK' });
});

// 4. Kemaskini data dari Web / APK ke Server & Blynk (Dilindungi x-app-key)
app.post('/api/kemaskini-web', sahkanAksesAplikasi, async (req, res) => {
  const { bmr, keperluan, diambil, baki, air, bahasa } = req.body;

  waktuKunciWeb = Date.now() + 8000;

  if (bmr !== undefined) state.bmr = Number((Number(bmr) || 0).toFixed(1));
  if (keperluan !== undefined) state.keperluan = Number((Number(keperluan) || 0).toFixed(1));
  if (diambil !== undefined) state.diambil = Number((Number(diambil) || 0).toFixed(1));
  if (baki !== undefined) state.baki = Number((Number(baki) || 0).toFixed(1));
  if (air !== undefined) state.air = Math.round(Number(air) || 0);
  if (bahasa) state.bahasa = bahasa;

  state.versiWeb += 1;
  state.perluSyncKeEsp = true;

  await Promise.all([
    hantarKeBlynk('V0', state.bmr),
    hantarKeBlynk('V1', state.keperluan),
    hantarKeBlynk('V2', state.diambil),
    hantarKeBlynk('V3', state.baki),
    hantarKeBlynk('V4', state.air)
  ]);

  return res.json({ ok: true });
});

// 5. Reset sistem dari Web / APK (Dilindungi x-app-key)
app.post('/api/reset', sahkanAksesAplikasi, async (req, res) => {
  waktuKunciWeb = Date.now() + 8000;

  state.bmr = 0;
  state.keperluan = 0;
  state.diambil = 0;
  state.baki = 0;
  state.air = 0;
  state.amaran = '';
  state.versiWeb += 1;
  state.perluSyncKeEsp = true;

  await Promise.all([
    hantarKeBlynk('V0', 0),
    hantarKeBlynk('V1', 0),
    hantarKeBlynk('V2', 0),
    hantarKeBlynk('V3', 0),
    hantarKeBlynk('V4', 0)
  ]);

  return res.json({ ok: true });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Pelayan ZatNode aktif di port ${PORT} (AI: ${GEMINI_API_KEY ? 'Sedia' : 'Tiada Kunci'}, Blynk: ${BLYNK_TOKEN ? 'Sedia' : 'Tiada Token'})`);
});