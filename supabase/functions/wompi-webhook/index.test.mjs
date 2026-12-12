// Pruebas del reenvío de wompi-webhook (NetxStream y NexoPos).
// Corren con Node 24 sin instalar nada:  node --test supabase/functions/wompi-webhook/index.test.mjs
// Cargan el index.ts real con un Deno falso, un doble de supabase-js que registra cada acceso
// a la base y un fetch falso. Todos los secretos son valores de prueba inventados.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const SECRETO_EVENTOS = 'test_events_secreto_inventado';
const URL_NETXSTREAM = 'https://netxprostream.com/api/pagos/webhook/wompi';
const URL_NEXOPOS = 'https://nexopos-prueba.invalid/functions/v1/wompi-webhook';

const env = {
  SUPABASE_URL: 'https://proyecto-prueba.invalid',
  SUPABASE_SERVICE_ROLE_KEY: 'clave-de-servicio-inventada',
  WOMPI_EVENTS_SECRET: SECRETO_EVENTOS,
  WOMPI_ENVIRONMENT: 'test',
  NEXOPOS_WEBHOOK_URL: URL_NEXOPOS,
  REENVIO_NEXOPOS_SECRET: 'reenvio-nexopos-inventado',
};

// ---------- Deno falso ----------
let handler = null;
globalThis.Deno = {
  env: { get: (k) => env[k] },
  serve: (h) => { handler = h; },
};

// ---------- Doble de supabase-js: registra cada acceso a la base ----------
const accesosBD = [];
function cadena(origen) {
  const c = new Proxy(function () {}, {
    get(_, prop) {
      if (prop === 'then') return (resolver) => resolver({ data: null, error: null });
      return (...args) => { accesosBD.push(`${origen}.${String(prop)}`); return cadena(origen); };
    },
  });
  return c;
}
globalThis.__dobleSupabase = {
  createClient: () => ({
    from: (tabla) => { accesosBD.push(`from:${tabla}`); return cadena(`from:${tabla}`); },
    rpc: (nombre) => { accesosBD.push(`rpc:${nombre}`); return cadena(`rpc:${nombre}`); },
    get auth() { accesosBD.push('auth'); return cadena('auth'); },
  }),
};

const DOBLE_URL = 'data:text/javascript,' + encodeURIComponent(
  'export const createClient = (...a) => globalThis.__dobleSupabase.createClient(...a);',
);
registerHooks({
  resolve(especificador, contexto, siguiente) {
    if (especificador.startsWith('npm:@supabase/supabase-js')) return { url: DOBLE_URL, shortCircuit: true };
    return siguiente(especificador, contexto);
  },
});

// ---------- fetch falso ----------
const llamadas = [];
let responder = async () => new Response('ok', { status: 200 });
globalThis.fetch = async (url, init = {}) => {
  llamadas.push({ url: String(url), init });
  return responder(String(url), init);
};

// ---------- Consola silenciada (se conserva para revisar los logs) ----------
const logs = [];
for (const nivel of ['log', 'warn', 'error']) console[nivel] = (...a) => logs.push(a.map(String).join(' '));

// INDICE_WEBHOOK permite apuntar a otra copia del index.ts (p. ej. la versión anterior al cambio)
const indice = process.env.INDICE_WEBHOOK
  ? pathToFileURL(process.env.INDICE_WEBHOOK).href
  : new URL('./index.ts', import.meta.url).href;
await import(indice);
assert.ok(handler, 'index.ts debe registrar su handler con Deno.serve');

// ---------- Utilidades ----------
const sha256 = (t) => createHash('sha256').update(t).digest('hex');

// Cuerpo crudo con espaciado raro, llaves en otro orden y tildes, firmado como lo firma Wompi
function eventoCrudo({ referencia, estado = 'APPROVED', ambiente = 'test', secreto = SECRETO_EVENTOS }) {
  const id = '1234-1700000000-56789';
  const monto = 4990000;
  const timestamp = 1765500000;
  const checksum = sha256(`${id}${estado}${monto}${timestamp}${secreto}`);
  return `{ "timestamp":${timestamp},  "environment" : "${ambiente}",
    "signature":{"checksum":"${checksum}","properties":["transaction.id","transaction.status","transaction.amount_in_cents"]},
  "data": {"transaction":{ "status":"${estado}","reference":"${referencia}", "id":"${id}",
      "amount_in_cents":${monto},"currency":"COP","customer_data":{"full_name":"José Ñúñez Pérez"},
      "payment_method_type":"NEQUI"}} ,"event":"transaction.updated","sent_at":"2026-12-12T10:00:00.000Z" }`;
}

const enviar = (cuerpo) => handler(new Request('https://proyecto-prueba.invalid/functions/v1/wompi-webhook', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: cuerpo,
}));

beforeEach(() => {
  accesosBD.length = 0;
  llamadas.length = 0;
  logs.length = 0;
  delete env.NETXSTREAM_WEBHOOK_URL;
  env.WOMPI_ENVIRONMENT = 'test';
  responder = async () => new Response('ok', { status: 200 });
});

// ---------- NetxStream ----------

test('NXS- se reenvía una sola vez a NetxStream con el cuerpo idéntico, responde 200 y no toca la base', async () => {
  const cuerpo = eventoCrudo({ referencia: 'NXS-abc123' });
  const res = await enviar(cuerpo);

  assert.equal(res.status, 200);
  assert.equal(llamadas.length, 1);
  const [{ url, init }] = llamadas;
  assert.equal(url, URL_NETXSTREAM);
  assert.equal(init.method, 'POST');
  assert.equal(init.body, cuerpo, 'el cuerpo debe ser exactamente el que mandó Wompi');
  assert.deepEqual(init.headers, { 'Content-Type': 'application/json' }, 'sin cabeceras extra ni HMAC');
  assert.equal(init.redirect, 'manual');
  assert.ok(init.signal instanceof AbortSignal, 'debe tener tiempo límite');
  assert.deepEqual(accesosBD, [], 'no debe consultar ni escribir en la base');
  assert.ok(logs.some((l) => l.includes('NXS-abc123') && l.includes('APPROVED') && l.includes('200')));
});

for (const estado of ['DECLINED', 'PENDING', 'VOIDED', 'ERROR']) {
  test(`NXS- en estado ${estado} también se reenvía`, async () => {
    const cuerpo = eventoCrudo({ referencia: 'NXS-estado', estado });
    const res = await enviar(cuerpo);
    assert.equal(res.status, 200);
    assert.equal(llamadas.length, 1);
    assert.equal(llamadas[0].url, URL_NETXSTREAM);
    assert.equal(llamadas[0].init.body, cuerpo);
    assert.deepEqual(accesosBD, []);
  });
}

test('NETXSTREAM_WEBHOOK_URL sobreescribe la URL por defecto', async () => {
  env.NETXSTREAM_WEBHOOK_URL = 'https://netxstream-prueba.invalid/webhook';
  const res = await enviar(eventoCrudo({ referencia: 'NXS-url' }));
  assert.equal(res.status, 200);
  assert.equal(llamadas.length, 1);
  assert.equal(llamadas[0].url, 'https://netxstream-prueba.invalid/webhook');
});

test('en producción NETXSTREAM_WEBHOOK_URL se ignora', async () => {
  env.WOMPI_ENVIRONMENT = 'prod';
  env.NETXSTREAM_WEBHOOK_URL = 'https://netxstream-prueba.invalid/webhook';
  const res = await enviar(eventoCrudo({ referencia: 'NXS-desvio', ambiente: 'prod' }));
  assert.equal(res.status, 200);
  assert.equal(llamadas.length, 1);
  assert.equal(llamadas[0].url, URL_NETXSTREAM);
});

test('NetxStream responde 503 → 500 para que Wompi reintente', async () => {
  responder = async () => new Response('caído', { status: 503 });
  const res = await enviar(eventoCrudo({ referencia: 'NXS-503' }));
  assert.equal(res.status, 500);
  assert.equal(llamadas.length, 1);
  assert.deepEqual(accesosBD, []);
  assert.ok(logs.some((l) => l.includes('NXS-503') && l.includes('503')));
});

test('NetxStream responde una redirección → 500', async () => {
  responder = async () => new Response(null, { status: 302, headers: { Location: 'https://otro.invalid/' } });
  const res = await enviar(eventoCrudo({ referencia: 'NXS-302' }));
  assert.equal(res.status, 500);
  assert.equal(llamadas.length, 1);
});

test('NetxStream con error de red → 500', async () => {
  responder = async () => { throw new TypeError('fetch failed'); };
  const res = await enviar(eventoCrudo({ referencia: 'NXS-red' }));
  assert.equal(res.status, 500);
  assert.deepEqual(accesosBD, []);
});

test('NetxStream excede el tiempo límite → 500', async () => {
  responder = async () => { throw new DOMException('The operation timed out.', 'TimeoutError'); };
  const res = await enviar(eventoCrudo({ referencia: 'NXS-lento' }));
  assert.equal(res.status, 500);
});

test('NXS- con firma inválida → 401 sin reenvío', async () => {
  const res = await enviar(eventoCrudo({ referencia: 'NXS-firma', secreto: 'otro-secreto' }));
  assert.equal(res.status, 401);
  assert.equal(llamadas.length, 0);
  assert.deepEqual(accesosBD, []);
});

test('NXS- de otro ambiente → 200 sin reenvío', async () => {
  const res = await enviar(eventoCrudo({ referencia: 'NXS-prod', ambiente: 'prod' }));
  assert.equal(res.status, 200);
  assert.equal(llamadas.length, 0);
  assert.deepEqual(accesosBD, []);
});

// ---------- Las demás referencias no cambian ----------

test('NXB- no va a NetxStream y sigue consultando la base de NexoBar', async () => {
  const res = await enviar(eventoCrudo({ referencia: 'NXB-xyz789' }));
  assert.equal(res.status, 200);
  assert.ok(!llamadas.some((l) => l.url === URL_NETXSTREAM));
  assert.ok(accesosBD.includes('from:compras'), 'la compra NXB- se busca en la base');
});

test('NEXOPOS- va solo a la URL de NexoPos, con su firma HMAC', async () => {
  const cuerpo = eventoCrudo({ referencia: 'NEXOPOS-42' });
  const res = await enviar(cuerpo);
  assert.equal(res.status, 200);
  assert.equal(llamadas.length, 1);
  assert.equal(llamadas[0].url, URL_NEXOPOS);
  assert.equal(llamadas[0].init.body, cuerpo);
  assert.ok(llamadas[0].init.headers['x-nexopos-reenvio-firma']);
  assert.deepEqual(accesosBD, []);
});
