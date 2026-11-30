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

// Kebenaran CORS penuh supaya APK Android (localhost / IP WiFi / Cloudflare) boleh kawal pelayan & ESP32
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.header('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

const BLYNK_TOKEN = (process.env.BLYNK_TOKEN || '').trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();

let tokenBlynkAktif = BLYNK_TOKEN;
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

async function hantarKeBlynk(pin, nilai, tokenKhas) {
  const token = (tokenKhas && String(tokenKhas).trim()) || tokenBlynkAktif;
  if (!token) return;
  try {
    const url = `https://blynk.cloud/external/api/update?token=${encodeURIComponent(token)}&${pin}=${encodeURIComponent(nilai)}`;
    const res = await fetch(url);
    if (!res.ok) {
      const teks = await res.text();
      console.error(`Gagal hantar Blynk (${pin}):`, res.status, teks);
    }
  } catch (err) {
    console.error('Ralat hantar ke Blynk:', err.message);
  }
}

// Semak terus Blynk Cloud supaya apabila ESP32 reset di Blynk, localhost:3000 & APK turut ter-reset
async function semakBlynkDariServer() {
  if (!tokenBlynkAktif) return;
  if (Date.now() < waktuKunciWeb) return;
  if (Date.now() - masaSemakBlynkTerakhir < 2500) return;
  masaSemakBlynkTerakhir = Date.now();

  try {
    const base = `https://blynk.cloud/external/api/get?token=${encodeURIComponent(tokenBlynkAktif)}`;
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

    // Jika Blynk telah di-reset kepada 0 oleh ESP32, kosongkan state pelayan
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

    // Segerakkan data dari Blynk ke pelayan jika ESP32 tidak dapat menghubungi IP laptop terus
    const espLokalAktif = Boolean(state.masaKemaskini && (Date.now() - state.masaKemaskini < 10000));
    if (!espLokalAktif && v0 > 0) {
      state.bmr = v0;
      state.keperluan = v1;
      if (!Number.isNaN(v2)) state.diambil = v2;
      if (!Number.isNaN(v3)) state.baki = v3;
      if (!Number.isNaN(v4)) state.air = v4;
    }
  } catch (err) {
    // Abaikan ralat rangkaian sementara
  }
}

function tunggu(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Gunakan model Lite sebagai pilihan utama (kuota harian lebih besar & balasan lebih pantas)
async function panggilGeminiDenganSandaran(arahanSistem, contents) {
  const senaraiPercubaan = [
    { model: 'gemini-flash-lite-latest', jedaMs: 0, hadMasaMs: 7000 },
    { model: 'gemini-3.8-flash-lite', jedaMs: 200, hadMasaMs: 7000 },
    { model: 'gemini-3.8-flash', jedaMs: 200, hadMasaMs: 8000 }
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

// 1. Endpoint Chatbot AI Generatif
app.post('/api/tanya-ai', async (req, res) => {
  const { soalan, bahasa, konteks, sejarah } = req.body;
  const isBM = bahasa !== 'bi';

  if (!soalan || String(soalan).trim() === '') {
    return res.status(400).json({ ok: false, jawapan: isBM ? 'Sila masukkan soalan.' : 'Please enter a question.' });
  }

  if (!GEMINI_API_KEY) {
    return res.json({
      ok: true,
      jawapan: isBM
        ? '⚠️ Kunci API AI (GEMINI_API_KEY) belum ditetapkan.'
        : '⚠️ AI API Key (GEMINI_API_KEY) is not set.'
    });
  }

  const k = konteks || {};
  const bmrVal = Math.round(Number(k.bmr) || state.bmr || 0);
  const perluVal = Math.round(Number(k.keperluanKalori) || state.keperluan || 0);
  const diambilVal = Math.round(Number(k.kaloriDiambil) || state.diambil || 0);
  const bakiVal = Math.round(Number(k.bakiKalori) || state.baki || 0);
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

// 2. Dipanggil oleh index.html / APK setiap 2 saat untuk semak status & segerakkan data ESP32
app.get('/api/data-esp32', async (req, res) => {
  await semakBlynkDariServer();
  const espAktif = Boolean(state.masaKemaskini && (Date.now() - state.masaKemaskini < 10000));

  return res.json({
    aksesLokal: true,
    blynkOnline: Boolean(tokenBlynkAktif) || espAktif,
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

// 3. Dipanggil oleh ESP32-S3 setiap 2 saat & sejurus selepas kira BMR / tambah kalori / tambah air / reset
app.post('/api/data-esp32', (req, res) => {
  const { bmr, keperluan, diambil, baki, air, amaran, versiDiterima, reset } = req.body;
  const espSudahAktif = Boolean(state.masaKemaskini && (Date.now() - state.masaKemaskini < 15000));
  state.masaKemaskini = Date.now();

  if (amaran && String(amaran).trim() !== '') {
    state.amaran = String(amaran).trim();
  }

  // Kesan reset daripada ESP32 DAHULU sebelum semak versiDiterima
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

  if (bmr !== undefined) state.bmr = Number(bmr) || 0;
  if (keperluan !== undefined) state.keperluan = Number(keperluan) || 0;
  if (diambil !== undefined) state.diambil = Number(diambil) || 0;
  if (baki !== undefined) {
    state.baki = Number(baki) || 0;
  } else {
    state.baki = Math.max(0, state.keperluan - state.diambil);
  }
  if (air !== undefined) state.air = Number(air) || 0;

  return res.json({ status: 'OK' });
});

// 4. Dipanggil oleh index.html / APK apabila pengguna kira BMR, tambah kalori, atau tambah air
app.post('/api/kemaskini-web', async (req, res) => {
  const { bmr, keperluan, diambil, baki, air, bahasa, blynkToken } = req.body;

  if (blynkToken && String(blynkToken).trim()) {
    tokenBlynkAktif = String(blynkToken).trim();
  }
  waktuKunciWeb = Date.now() + 8000;

  if (bmr !== undefined) state.bmr = Number(bmr) || 0;
  if (keperluan !== undefined) state.keperluan = Number(keperluan) || 0;
  if (diambil !== undefined) state.diambil = Number(diambil) || 0;
  if (baki !== undefined) state.baki = Number(baki) || 0;
  if (air !== undefined) state.air = Number(air) || 0;
  if (bahasa) state.bahasa = bahasa;

  state.versiWeb += 1;
  state.perluSyncKeEsp = true;

  await hantarKeBlynk('V0', state.bmr, tokenBlynkAktif);
  await hantarKeBlynk('V1', state.keperluan, tokenBlynkAktif);
  await hantarKeBlynk('V2', state.diambil, tokenBlynkAktif);
  await hantarKeBlynk('V3', state.baki, tokenBlynkAktif);
  await hantarKeBlynk('V4', state.air, tokenBlynkAktif);

  return res.json({ ok: true });
});

// 5. Dipanggil oleh index.html / APK apabila butang '# RESET SISTEM' ditekan
app.post('/api/reset', async (req, res) => {
  const { blynkToken } = req.body || {};

  if (blynkToken && String(blynkToken).trim()) {
    tokenBlynkAktif = String(blynkToken).trim();
  }
  waktuKunciWeb = Date.now() + 8000;

  state.bmr = 0;
  state.keperluan = 0;
  state.diambil = 0;
  state.baki = 0;
  state.air = 0;
  state.amaran = '';
  state.versiWeb += 1;
  state.perluSyncKeEsp = true;

  await hantarKeBlynk('V0', 0, tokenBlynkAktif);
  await hantarKeBlynk('V1', 0, tokenBlynkAktif);
  await hantarKeBlynk('V2', 0, tokenBlynkAktif);
  await hantarKeBlynk('V3', 0, tokenBlynkAktif);
  await hantarKeBlynk('V4', 0, tokenBlynkAktif);

  return res.json({ ok: true });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Pelayan ZatNode aktif di port ${PORT} (AI: ${GEMINI_API_KEY ? 'Sedia' : 'Tiada Kunci'})`);
});