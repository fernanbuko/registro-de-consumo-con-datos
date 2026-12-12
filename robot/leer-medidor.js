/* ---------------------------------------------------------
   Robot de lectura automática de medidores Tuya (GitHub Actions)

   Multi-usuario: revisa TODAS las cuentas de la app (no una sola), y en
   cada una procesa los perfiles que tengan un medidor Tuya conectado. Usa
   un único Client ID/Secret de Tuya (el del proyecto de Tuya del dueño de
   la app) — cada cliente vincula su propia cuenta de Smart Life a ese
   mismo proyecto (hecho a mano, una vez, desde la consola de Tuya), y
   desde la app configura su propio Device ID + calibración, sin tocar
   GitHub ni código.

   Dos trabajos en cada corrida:
   1. Procesa calibraciones pendientes: si alguien acaba de conectar su
      medidor desde Ajustes (dando su Device ID + su lectura real de
      CNEL), este robot calcula el offset (diferencia entre lo real y lo
      que marca el Tuya en ese momento) y lo deja guardado — desde ahí
      ese perfil queda "activo" para el paso 2.
   2. Para cada perfil con un medidor ya calibrado: le pregunta a Tuya
      cuánta energía acumulada lleva ("forward_energy_total"), le suma su
      offset, calcula a qué mes pertenece hoy (con el mismo cálculo de
      ciclos que usa la app, respetando ajustes de fecha de corte), y
      guarda la lectura del día — sin pisar un día que ya tenga lectura
      puesta (ni a mano, ni de una corrida anterior del mismo día).
----------------------------------------------------------*/

const crypto = require("crypto");
const admin = require("firebase-admin");

const TUYA_CLIENT_ID = process.env.TUYA_CLIENT_ID;
const TUYA_CLIENT_SECRET = process.env.TUYA_CLIENT_SECRET;
const TUYA_BASE_URL = "https://openapi.tuyaus.com"; // Western America Data Center

if (!TUYA_CLIENT_ID || !TUYA_CLIENT_SECRET) {
  console.error("Falta configurar TUYA_CLIENT_ID / TUYA_CLIENT_SECRET.");
  process.exit(1);
}
if (!process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  console.error("Falta el secreto FIREBASE_SERVICE_ACCOUNT_JSON.");
  process.exit(1);
}

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)) });
const db = admin.firestore();

// ===========================================================
// Tuya: pedir el access_token y leer el estado de un medidor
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
async function obtenerLecturaTotalKWh(accessToken, deviceId) {
  const path = `/v1.0/devices/${deviceId}/status`;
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
// saber a qué mes/año pertenece la fecha de hoy en CADA perfil. Se porta
// tal cual, parametrizado por perfil (el perfil "default" tiene las 6
// facturas reales de fábrica + arranca su cadena estimada en Julio 2026;
// cualquier otro perfil arranca su propia cadena desde el 1 de enero del
// primer año que tenga guardado).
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
const ANIO_ACTUAL = new Date().getFullYear();

function addDays(fecha, n) {
  const d = new Date(fecha + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function getCycleStart(perfil, years) {
  if (perfil === "default") return addDays(DATA["Junio"].hasta, 1);
  const primerAnio = Math.min(...years, ANIO_ACTUAL);
  return `${primerAnio}-01-01`;
}
function futureSequence(perfil, years) {
  const seq = [];
  const esDefault = perfil === "default";
  const primerAnio = esDefault ? BASE_YEAR : Math.min(...years, ANIO_ACTUAL);
  const lastYear = Math.max(primerAnio, ...years) + 1;
  for (let y = primerAnio; y <= lastYear; y++) {
    const startIdx = (esDefault && y === BASE_YEAR) ? 6 : 0; // en 2026 el perfil real arranca en Julio
    for (let mi = startIdx; mi < 12; mi++) seq.push({ year: y, mes: MESES[mi] });
  }
  return seq;
}
function buildFutureRanges(perfil, years, overrides) {
  const map = {};
  let cursor = getCycleStart(perfil, years);
  futureSequence(perfil, years).forEach(({ year, mes }) => {
    const key = `${year}:${mes}`;
    const override = overrides[key];
    const desde = (override && override.desde) ? override.desde : cursor;
    const hasta = (override && override.hasta) ? override.hasta : addDays(desde, FUTURE_CYCLE_LEN - 1);
    map[key] = { desde, hasta };
    cursor = addDays(hasta, 1);
  });
  return map;
}

// Fecha/hora de hoy en hora de Ecuador (UTC-5, sin horario de verano).
function hoyEnEcuador() {
  const ecuador = new Date(Date.now() - 5 * 60 * 60 * 1000);
  return ecuador.toISOString().slice(0, 10);
}
function horaEnEcuador() {
  const ecuador = new Date(Date.now() - 5 * 60 * 60 * 1000);
  return ecuador.toISOString().slice(11, 16);
}

async function encontrarMesDeHoy(usuarioRef, perfil, hoy) {
  if (perfil === "default") {
    for (const mes of MESES) {
      if (DATA[mes] && hoy >= DATA[mes].desde && hoy <= DATA[mes].hasta) {
        return { year: BASE_YEAR, mes };
      }
    }
  }
  const snap = await usuarioRef.get();
  const datos = snap.exists ? (snap.data().datos || {}) : {};
  const years = datos[`years:${perfil}`] ? JSON.parse(datos[`years:${perfil}`]) : [perfil === "default" ? BASE_YEAR : ANIO_ACTUAL];
  const overrides = datos[`future_overrides:${perfil}`] ? JSON.parse(datos[`future_overrides:${perfil}`]) : {};
  const rangos = buildFutureRanges(perfil, years, overrides);
  for (const [key, rango] of Object.entries(rangos)) {
    if (hoy >= rango.desde && hoy <= rango.hasta) {
      const [yearStr, mes] = key.split(":");
      const year = parseInt(yearStr);
      // Si el ciclo ya cruzó a un año que todavía no está "agregado" en la
      // app (nadie le dio a "+ Agregar año"), se agrega solo — así la
      // pestaña de ese año aparece en la app sin que nadie tenga que
      // acordarse de hacerlo antes de que llegue la fecha.
      if (!years.includes(year)) {
        const nuevosYears = [...years, year].sort((a, b) => a - b);
        await usuarioRef.set({ datos: { [`years:${perfil}`]: JSON.stringify(nuevosYears) } }, { merge: true });
        console.log(`    ℹ️ Se agregó automáticamente el año ${year} (no estaba creado todavía).`);
      }
      return { year, mes };
    }
  }
  throw new Error(`No se encontró a qué mes pertenece la fecha ${hoy}.`);
}

async function guardarLecturaDeHoy(usuarioRef, perfil, year, mes, hoy, hora, valorKWh) {
  const claveEntries = `lecturas:${perfil}:${year}:${mes}`;
  const snap = await usuarioRef.get();
  const datos = snap.exists ? (snap.data().datos || {}) : {};
  const entries = datos[claveEntries] ? JSON.parse(datos[claveEntries]) : {};
  const existente = entries[hoy];
  // Si hoy ya tiene una lectura puesta (del robot en un intento anterior del
  // mismo día, o a mano), no se sobreescribe — así los reintentos de
  // respaldo (por si hubo un corte de luz) nunca duplican ni dañan un
  // valor que ya quedó bien guardado.
  if (existente && existente.valor !== undefined && existente.valor !== null) {
    return false;
  }
  entries[hoy] = { valor: Math.floor(valorKWh), hora };
  if (existente && existente.foto) entries[hoy].foto = existente.foto; // no se pierde una foto ya adjuntada
  await usuarioRef.set({ datos: { [claveEntries]: JSON.stringify(entries) } }, { merge: true });
  return true;
}

// ===========================================================
// Calibración: cuando alguien conecta su medidor desde Ajustes, la app
// deja una solicitud en usuarios/{uid}/calibracionesPendientes con
// {perfil, deviceId, lecturaReal}. Este robot calcula el offset y lo
// deja guardado en tuya_config:{perfil} — desde ahí ese perfil queda
// "activo" para la lectura diaria automática.
// ===========================================================
async function procesarCalibracionesPendientes(usuarioRef, accessToken) {
  let snap;
  try {
    snap = await usuarioRef.collection("calibracionesPendientes").get();
  } catch (e) {
    return; // la colección puede no existir todavía, no es un error
  }
  if (snap.empty) return;
  for (const doc of snap.docs) {
    const { perfil, deviceId, lecturaReal } = doc.data();
    try {
      const lecturaTuya = await obtenerLecturaTotalKWh(accessToken, deviceId);
      const offsetKWh = lecturaReal - lecturaTuya;
      await usuarioRef.set({ datos: { [`tuya_config:${perfil}`]: JSON.stringify({ deviceId, offsetKWh }) } }, { merge: true });
      await doc.ref.delete();
      console.log(`    ✅ [${perfil}] Calibrado: device ${deviceId}, offset ${offsetKWh.toFixed(2)} kWh.`);
    } catch (e) {
      console.error(`    ❌ [${perfil}] Error calibrando (device ${deviceId}): ${e.message}`);
    }
  }
}

// Procesa todos los perfiles de UN usuario que ya tengan un medidor
// calibrado (tuya_config:{perfil} guardado).
async function procesarLecturasDelUsuario(usuarioRef, accessToken) {
  const snap = await usuarioRef.get();
  const datos = snap.exists ? (snap.data().datos || {}) : {};
  const configuraciones = Object.keys(datos)
    .filter(k => k.startsWith("tuya_config:"))
    .map(k => ({ perfil: k.slice("tuya_config:".length), config: JSON.parse(datos[k]) }));

  for (const { perfil, config } of configuraciones) {
    try {
      const lecturaTuya = await obtenerLecturaTotalKWh(accessToken, config.deviceId);
      const valorKWh = lecturaTuya + config.offsetKWh;
      const hoy = hoyEnEcuador();
      const hora = horaEnEcuador();
      const { year, mes } = await encontrarMesDeHoy(usuarioRef, perfil, hoy);
      const guardado = await guardarLecturaDeHoy(usuarioRef, perfil, year, mes, hoy, hora, valorKWh);
      if (guardado) {
        console.log(`    ✅ [${perfil}] ${hoy} (${mes} ${year}): ${Math.floor(valorKWh)} kWh.`);
      } else {
        console.log(`    ℹ️ [${perfil}] ${hoy} ya tenía lectura — no se sobreescribe.`);
      }
    } catch (e) {
      console.error(`    ❌ [${perfil}] Error leyendo el medidor: ${e.message}`);
    }
  }
}

async function main() {
  console.log("Pidiendo access_token a Tuya...");
  const accessToken = await obtenerAccessToken();

  const usuarios = await db.collection("usuarios").listDocuments();
  console.log(`Revisando ${usuarios.length} cuenta(s)...`);
  for (const usuarioRef of usuarios) {
    console.log(`  Cuenta ${usuarioRef.id}:`);
    await procesarCalibracionesPendientes(usuarioRef, accessToken);
    await procesarLecturasDelUsuario(usuarioRef, accessToken);
  }
  console.log("Listo.");
}

main().catch(e => {
  console.error("❌ Error general del robot:", e.message);
  process.exit(1);
});
