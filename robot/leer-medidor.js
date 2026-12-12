/* ---------------------------------------------------------
   Robot de lectura automática del medidor Tuya (GitHub Actions)

   Todos los días a las 6am (hora Ecuador), este robot:
   1. Le pregunta a Tuya cuánta energía acumulada ("forward_energy_total")
      lleva el medidor inteligente.
   2. Le suma el OFFSET de calibración (la diferencia entre lo que marcaba
      CNEL y lo que marcaba el Tuya el día que se instaló) — así el número
      que se guarda sigue coincidiendo con la numeración real de CNEL,
      aunque el medidor Tuya cuente desde 0.
   3. Guarda ese valor como la "lectura" de HOY en el mes que corresponda,
      exactamente en el mismo formato que usa la app (así aparece normal
      en la tabla de "Lecturas diarias", sin que el usuario tenga que
      escribir nada a mano).

   Si hoy ya tiene una lectura puesta a mano, el robot la reemplaza por la
   del medidor (la idea de este robot es justamente no tener que escribirla
   a mano). Si quieres dejar de automatizarlo, basta con desactivar o
   borrar este workflow — no afecta nada más de la app.
----------------------------------------------------------*/

const crypto = require("crypto");
const admin = require("firebase-admin");

// ---- Config fija de esta cuenta (no son secretos, solo identifican qué
// perfil/usuario recibe la lectura automática) ----
const FIREBASE_UID = process.env.FIREBASE_UID;
const PERFIL_ACTIVO = "default";

// ---- Secretos de Tuya ----
const TUYA_CLIENT_ID = process.env.TUYA_CLIENT_ID;
const TUYA_CLIENT_SECRET = process.env.TUYA_CLIENT_SECRET;
const TUYA_DEVICE_ID = process.env.TUYA_DEVICE_ID;
const TUYA_BASE_URL = "https://openapi.tuyaus.com"; // Western America Data Center

// ---- Offset de calibración (kWh) ----
// Se calculó UNA vez, el día que se instaló el medidor: lectura real de
// CNEL ese día (18217) menos lo que marcaba el Tuya ese mismo día (0.10).
// Si en el futuro hace falta recalibrar (ej. el medidor se reemplaza),
// basta con cambiar este secreto — no hace falta tocar el código.
const TUYA_OFFSET_KWH = parseFloat(process.env.TUYA_OFFSET_KWH);

if (!FIREBASE_UID || !TUYA_CLIENT_ID || !TUYA_CLIENT_SECRET || !TUYA_DEVICE_ID || isNaN(TUYA_OFFSET_KWH)) {
  console.error("Falta configurar FIREBASE_UID / TUYA_CLIENT_ID / TUYA_CLIENT_SECRET / TUYA_DEVICE_ID / TUYA_OFFSET_KWH.");
  process.exit(1);
}
if (!process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  console.error("Falta el secreto FIREBASE_SERVICE_ACCOUNT_JSON.");
  process.exit(1);
}

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)) });
const db = admin.firestore();

// ===========================================================
// Tuya: pedir el access_token y leer el estado del medidor
// ===========================================================
function sha256Hex(texto) {
  return crypto.createHash("sha256").update(texto, "utf8").digest("hex");
}
function hmacSha256Hex(mensaje, llave) {
  return crypto.createHmac("sha256", llave).update(mensaje, "utf8").digest("hex").toUpperCase();
}
function firmarPeticion({ method, path, body = "", accessToken = "" }) {
  const t = Date.now().toString();
  const stringToSign = [method, sha256Hex(body), "", path].join("\n");
  const sign = hmacSha256Hex(TUYA_CLIENT_ID + accessToken + t + stringToSign, TUYA_CLIENT_SECRET);
  return { t, sign };
}
async function obtenerAccessToken() {
  const path = "/v1.0/token?grant_type=1";
  const { t, sign } = firmarPeticion({ method: "GET", path });
  const res = await fetch(TUYA_BASE_URL + path, {
    headers: { client_id: TUYA_CLIENT_ID, sign, t, sign_method: "HMAC-SHA256" },
  });
  const data = await res.json();
  if (!data.success) throw new Error(`Tuya (token) respondió: ${JSON.stringify(data)}`);
  return data.result.access_token;
}
async function obtenerLecturaTotalKWh(accessToken) {
  const path = `/v1.0/devices/${TUYA_DEVICE_ID}/status`;
  const { t, sign } = firmarPeticion({ method: "GET", path, accessToken });
  const res = await fetch(TUYA_BASE_URL + path, {
    headers: { client_id: TUYA_CLIENT_ID, access_token: accessToken, sign, t, sign_method: "HMAC-SHA256" },
  });
  const data = await res.json();
  if (!data.success) throw new Error(`Tuya (status) respondió: ${JSON.stringify(data)}`);
  const dp = (data.result || []).find(d => d.code === "forward_energy_total");
  if (!dp) throw new Error('El medidor no reportó "forward_energy_total".');
  return dp.value / 100; // scale:2, confirmado con /specifications
}

// ===========================================================
// Mismo cálculo de ciclos de fechas que usa la app (index.html), para
// saber a qué mes/año pertenece la fecha de hoy. Se porta tal cual para
// que el robot caiga SIEMPRE en el mismo mes que vería el usuario en la
// app en ese momento (incluyendo ajustes manuales de fecha de corte).
// ===========================================================
const MESES = ["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];
const DATA = {
  "Enero":{desde:"2025-12-20", hasta:"2026-01-20"},
  "Febrero":{desde:"2026-01-21", hasta:"2026-02-21"},
  "Marzo":{desde:"2026-02-22", hasta:"2026-03-25"},
  "Abril":{desde:"2026-03-26", hasta:"2026-04-23"},
  "Mayo":{desde:"2026-04-24", hasta:"2026-05-22"},
  "Junio":{desde:"2026-05-23", hasta:"2026-06-23"},
};
const BASE_YEAR = 2026;
const FUTURE_CYCLE_LEN = 30;

function addDays(fecha, n) {
  const d = new Date(fecha + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function getCycleStart() {
  return addDays(DATA["Junio"].hasta, 1); // PERFIL_ACTIVO es siempre 'default' aquí
}
function futureSequence(years) {
  const seq = [];
  const lastYear = Math.max(BASE_YEAR, ...years) + 1;
  for (let y = BASE_YEAR; y <= lastYear; y++) {
    const startIdx = y === BASE_YEAR ? 6 : 0; // en 2026 el perfil real arranca en Julio
    for (let mi = startIdx; mi < 12; mi++) seq.push({ year: y, mes: MESES[mi] });
  }
  return seq;
}
function buildFutureRanges(years, overrides) {
  const map = {};
  let cursor = getCycleStart();
  futureSequence(years).forEach(({ year, mes }) => {
    const key = `${year}:${mes}`;
    const override = overrides[key];
    const desde = (override && override.desde) ? override.desde : cursor;
    const hasta = (override && override.hasta) ? override.hasta : addDays(desde, FUTURE_CYCLE_LEN - 1);
    map[key] = { desde, hasta };
    cursor = addDays(hasta, 1);
  });
  return map;
}

// Fecha de hoy en hora de Ecuador (UTC-5, sin horario de verano) — el
// cron corre a las 11:00 UTC (6am Ecuador), así que en la práctica ya
// coincide con la fecha UTC, pero se calcula explícito para no depender
// de esa coincidencia si el horario del cron cambiara.
function hoyEnEcuador() {
  const ahoraUTC = new Date();
  const ecuador = new Date(ahoraUTC.getTime() - 5 * 60 * 60 * 1000);
  return ecuador.toISOString().slice(0, 10);
}
function horaEnEcuador() {
  const ahoraUTC = new Date();
  const ecuador = new Date(ahoraUTC.getTime() - 5 * 60 * 60 * 1000);
  return ecuador.toISOString().slice(11, 16);
}

async function encontrarMesDeHoy(hoy) {
  for (const mes of MESES) {
    if (DATA[mes] && hoy >= DATA[mes].desde && hoy <= DATA[mes].hasta) {
      return { year: BASE_YEAR, mes };
    }
  }
  const ref = db.collection("usuarios").doc(FIREBASE_UID);
  const yearsDoc = await ref.get();
  const datos = yearsDoc.exists ? (yearsDoc.data().datos || {}) : {};
  const years = datos[`years:${PERFIL_ACTIVO}`] ? JSON.parse(datos[`years:${PERFIL_ACTIVO}`]) : [BASE_YEAR];
  const overrides = datos[`future_overrides:${PERFIL_ACTIVO}`] ? JSON.parse(datos[`future_overrides:${PERFIL_ACTIVO}`]) : {};
  const rangos = buildFutureRanges(years, overrides);
  for (const [key, rango] of Object.entries(rangos)) {
    if (hoy >= rango.desde && hoy <= rango.hasta) {
      const [yearStr, mes] = key.split(":");
      const year = parseInt(yearStr);
      // Si el ciclo ya cruzó a un año que todavía no está "agregado" en la
      // app (el usuario no le dio a "+ Agregar año"), se agrega solo —
      // así la pestaña de ese año aparece en la app sin que nadie tenga
      // que acordarse de hacerlo a mano antes de que llegue la fecha.
      if (!years.includes(year)) {
        const nuevosYears = [...years, year].sort((a, b) => a - b);
        await ref.set({ datos: { [`years:${PERFIL_ACTIVO}`]: JSON.stringify(nuevosYears) } }, { merge: true });
        console.log(`  ℹ️ Se agregó automáticamente el año ${year} (no estaba creado todavía en la app).`);
      }
      return { year, mes };
    }
  }
  throw new Error(`No se encontró a qué mes pertenece la fecha ${hoy} (revisa los años/ajustes de corte en la app).`);
}

async function guardarLecturaDeHoy(year, mes, hoy, hora, valorKWh) {
  const claveEntries = `lecturas:${PERFIL_ACTIVO}:${year}:${mes}`;
  const ref = db.collection("usuarios").doc(FIREBASE_UID);
  const snap = await ref.get();
  const datos = snap.exists ? (snap.data().datos || {}) : {};
  const entries = datos[claveEntries] ? JSON.parse(datos[claveEntries]) : {};
  const existente = entries[hoy];
  // Si hoy ya tiene una lectura puesta (del robot en un intento anterior del
  // mismo día, o puesta a mano), no se sobreescribe — así los reintentos de
  // respaldo (por si hubo un corte de luz a las 6am) nunca duplican ni
  // dañan un valor que ya quedó bien guardado.
  if (existente && existente.valor !== undefined && existente.valor !== null) {
    return false;
  }
  entries[hoy] = { valor: Math.floor(valorKWh), hora };
  if (existente && existente.foto) entries[hoy].foto = existente.foto; // no se pierde una foto ya adjuntada
  await ref.set({ datos: { [claveEntries]: JSON.stringify(entries) } }, { merge: true });
  return true;
}

async function main() {
  console.log("Pidiendo access_token a Tuya...");
  const accessToken = await obtenerAccessToken();

  console.log("Leyendo el medidor...");
  const lecturaTuya = await obtenerLecturaTotalKWh(accessToken);
  const valorKWh = lecturaTuya + TUYA_OFFSET_KWH;
  console.log(`  Tuya: ${lecturaTuya.toFixed(2)} kWh + offset ${TUYA_OFFSET_KWH.toFixed(2)} = ${valorKWh.toFixed(2)} kWh`);

  const hoy = hoyEnEcuador();
  const hora = horaEnEcuador();
  const { year, mes } = await encontrarMesDeHoy(hoy);
  console.log(`  Hoy (${hoy}) pertenece a ${mes} ${year}.`);

  const guardado = await guardarLecturaDeHoy(year, mes, hoy, hora, valorKWh);
  if (guardado) {
    console.log(`✅ Lectura de ${hoy} guardada: ${Math.floor(valorKWh)} kWh (sin decimales).`);
  } else {
    console.log(`ℹ️ ${hoy} ya tenía una lectura guardada — no se sobreescribe (este intento era de respaldo).`);
  }
}

main().catch(e => {
  console.error("❌ Error:", e.message);
  process.exit(1);
});
