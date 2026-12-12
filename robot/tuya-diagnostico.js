/* ---------------------------------------------------------
   Diagnóstico de la API de Tuya (solo para ejecutar a mano, una o dos
   veces, desde la pestaña "Actions" de GitHub). No toca Firestore ni
   escribe nada — solo se conecta al medidor y muestra en el log todos
   los "códigos" (DP) que reporta, con su valor actual. Sirve para saber
   los nombres exactos de "Canal A" y "Canal B" de energía antes de armar
   el robot que sí guarda la lectura diaria.
----------------------------------------------------------*/

const crypto = require("crypto");

const TUYA_CLIENT_ID = process.env.TUYA_CLIENT_ID;
const TUYA_CLIENT_SECRET = process.env.TUYA_CLIENT_SECRET;
const TUYA_DEVICE_ID = process.env.TUYA_DEVICE_ID;
// Western America Data Center (el que se eligió al crear el proyecto en Tuya).
const TUYA_BASE_URL = "https://openapi.tuyaus.com";

if (!TUYA_CLIENT_ID || !TUYA_CLIENT_SECRET || !TUYA_DEVICE_ID) {
  console.error("Faltan TUYA_CLIENT_ID / TUYA_CLIENT_SECRET / TUYA_DEVICE_ID.");
  process.exit(1);
}

function sha256Hex(texto) {
  return crypto.createHash("sha256").update(texto, "utf8").digest("hex");
}
function hmacSha256Hex(mensaje, llave) {
  return crypto.createHmac("sha256", llave).update(mensaje, "utf8").digest("hex").toUpperCase();
}

// Firma las peticiones a la API de Tuya, siguiendo su algoritmo oficial
// (HMAC-SHA256). Antes de tener un access_token (ej. al pedirlo por
// primera vez) se firma sin él; después, se firma incluyéndolo.
function firmarPeticion({ method, path, body = "", accessToken = "" }) {
  const t = Date.now().toString();
  const stringToSign = [method, sha256Hex(body), "", path].join("\n");
  const mensaje = TUYA_CLIENT_ID + accessToken + t + stringToSign;
  const sign = hmacSha256Hex(mensaje, TUYA_CLIENT_SECRET);
  return { t, sign };
}

async function obtenerAccessToken() {
  const path = "/v1.0/token?grant_type=1";
  const { t, sign } = firmarPeticion({ method: "GET", path });
  const res = await fetch(TUYA_BASE_URL + path, {
    headers: {
      client_id: TUYA_CLIENT_ID,
      sign,
      t,
      sign_method: "HMAC-SHA256",
    },
  });
  const data = await res.json();
  if (!data.success) throw new Error(`Tuya (token) respondió: ${JSON.stringify(data)}`);
  return data.result.access_token;
}

async function obtenerEstadoDelDispositivo(accessToken) {
  const path = `/v1.0/devices/${TUYA_DEVICE_ID}/status`;
  const { t, sign } = firmarPeticion({ method: "GET", path, accessToken });
  const res = await fetch(TUYA_BASE_URL + path, {
    headers: {
      client_id: TUYA_CLIENT_ID,
      access_token: accessToken,
      sign,
      t,
      sign_method: "HMAC-SHA256",
    },
  });
  const data = await res.json();
  if (!data.success) throw new Error(`Tuya (status) respondió: ${JSON.stringify(data)}`);
  return data.result; // array de {code, value}
}

// La "especificación" del dispositivo trae, para cada código, su "scale"
// (cuántos decimales hay que correr el valor crudo para tener el número
// real) — necesario porque Tuya casi siempre manda los contadores de
// energía como enteros sin decimales (ej. 1234 con scale=2 significa en
// realidad 12.34 kWh).
async function obtenerEspecificacion(accessToken) {
  const path = `/v1.0/devices/${TUYA_DEVICE_ID}/specifications`;
  const { t, sign } = firmarPeticion({ method: "GET", path, accessToken });
  const res = await fetch(TUYA_BASE_URL + path, {
    headers: {
      client_id: TUYA_CLIENT_ID,
      access_token: accessToken,
      sign,
      t,
      sign_method: "HMAC-SHA256",
    },
  });
  const data = await res.json();
  if (!data.success) throw new Error(`Tuya (specifications) respondió: ${JSON.stringify(data)}`);
  return data.result; // {category, functions: [...], status: [{code, type, values: '{"scale":2,...}'}]}
}

async function main() {
  console.log("Pidiendo access_token a Tuya...");
  const accessToken = await obtenerAccessToken();
  console.log("✅ access_token obtenido.");

  console.log(`\nConsultando estado del dispositivo ${TUYA_DEVICE_ID}...\n`);
  const estado = await obtenerEstadoDelDispositivo(accessToken);

  console.log("Códigos (DP) que reporta tu medidor ahora mismo:\n");
  estado.forEach(({ code, value }) => {
    console.log(`  ${code.padEnd(30)} = ${value}`);
  });

  console.log("\nConsultando la especificación (escala/decimales) de cada código...\n");
  const spec = await obtenerEspecificacion(accessToken);
  const interesan = ["forward_energy_1", "forward_energy_2", "forward_energy_total"];
  (spec.status || []).forEach(({ code, values }) => {
    if (interesan.includes(code)) {
      console.log(`  ${code.padEnd(22)} values: ${values}`);
    }
  });

  console.log("\nBusca en esta lista los que correspondan a 'Channel A Forward Energy' y");
  console.log("'Channel B Forward Energy' (probablemente algo con 'energy' y 'a'/'b' o '1'/'2'");
  console.log("en el nombre) y avísame cuáles son para armar el robot final.");
}

main().catch(e => {
  console.error("❌ Error:", e.message);
  process.exit(1);
});
