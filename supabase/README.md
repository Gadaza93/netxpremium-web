# Compra de NexoBar POS (Wompi + Supabase)

Flujo:

1. En `/nexobar`, el cliente elige un plan (o abre **Ingresar → NexoBar → Comprar**) y llena los datos de su comercio.
2. `crear-compra` registra la compra como `pendiente` y devuelve el enlace firmado al Web Checkout de Wompi.
3. El cliente paga en Wompi y vuelve a `/pago`, que le muestra el estado.
4. Wompi avisa a `wompi-webhook`. La función verifica la firma, marca la compra como `pagado` y luego:
   1. **Provisión.** Si el correo no tiene cuenta, crea el comercio en `negocios` (ID tipo `bar-la-esquina-7f3a`, plan, vencimiento a 1 o 12 meses) y su usuario con `business_id` en `app_metadata`. Si el correo ya tiene cuenta, **renueva** su comercio: suma los meses desde hoy o desde el vencimiento actual, lo que sea posterior.
   2. **Correo al cliente.** Un comercio nuevo recibe sus credenciales con una contraseña temporal. Una renovación recibe la nueva fecha de vencimiento.
   3. **Alerta a soporte@netxpremium.com:** ✅ comercio creado, 🔁 renovación o ⚠️ error.
5. La compra queda `entregado`. Si la provisión falla, la compra queda `pagado` con `provision_error`, el cliente recibe "Recibimos tu pago" y tú recibes la alerta ⚠️ para crearlo a mano desde el panel.

Cada paso queda marcado (`negocio_id`/`provision_error`, `cliente_notificado_at`, `alerta_enviada_at`), y un bloqueo atómico por compra impide que dos eventos simultáneos la procesen a la vez. Así los reintentos de Wompi nunca duplican comercios ni correos.

Si Resend falla, el webhook reintenta el correo en el momento, 3 veces. Si sigue fallando, el barrido programado (`wompi-webhook?barrido=1`, protegido con `BARRIDO_SECRET`) lo reenvía cada 10 minutos durante 3 días.

`crear-compra` acepta como máximo 5 compras por IP cada 10 minutos.

## 1. Cuentas externas

**Wompi** (comercios.wompi.co). Sección *Desarrolladores*:
- Llave pública (`pub_prod_…`, o `pub_test_…` en Sandbox).
- Secreto de **integridad**.
- Secreto de **eventos**.
- En la URL de eventos, pon `https://fthjtbhxqqzqpyhtynaa.supabase.co/functions/v1/wompi-webhook`.

**Resend** (resend.com):
- Verifica el dominio `netxpremium.com`. Los registros DNS se agregan en Cloudflare.
- Crea una API key.

## 2. Base de datos

Ejecuta las migraciones en orden. Puedes hacerlo con `supabase db push` o pegándolas en el SQL Editor de Supabase:

1. `migrations/20261028120000_compras_nexobar.sql` crea las tablas `planes` y `compras`.
2. `migrations/20261028120100_planes_nexobar.sql` carga el Plan Básico ($ 49.990) y el Plan Pro ($ 89.990).
3. `migrations/20261028120200_planes_anuales.sql` agrega la columna `ciclo` y los planes anuales: `basico_anual` ($ 499.900) y `pro_anual` ($ 899.900).
4. `migrations/20261029120000_provision_negocios.sql` agrega las columnas de entrega en `compras` y las funciones `provision_*`, que solo puede ejecutar el webhook.
5. `migrations/20261029130000_auditoria_fase1.sql` agrega:
   - el bloqueo por compra (`compras_reclamar`/`compras_liberar`), para que eventos simultáneos de Wompi no dupliquen nada;
   - el prorrateo de cambios de plan: el saldo vigente se convierte al plan nuevo según su precio mensual;
   - las columnas `duplicado_de` e `ip`;
   - el barrido con `pg_cron` cada 10 minutos.

   Antes de aplicarla, guarda el secreto del barrido en Vault con el mismo valor de `BARRIDO_SECRET`:
   `select vault.create_secret('<BARRIDO_SECRET>', 'barrido_secret');`

6. `migrations/20261111120000_precio_fundador.sql` agrega `planes.precio_fundador_cop` (Básico $ 39.990, Pro $ 69.990, anuales $ 399.900 y $ 699.900) y `compras.precio_fundador`. `crear-compra` cobra el precio fundador a los primeros 20 correos (secreto opcional `CUPOS_FUNDADOR`, por defecto 20) y a quien ya lo pagó, también al renovar. Una compra pendiente reserva su cupo 30 minutos. Para cerrar la promoción antes de tiempo: `update planes set precio_fundador_cop = null;` (los fundadores también pasarían al precio normal) o `CUPOS_FUNDADOR=0` (los fundadores conservan su precio).

Los precios se cambian en la tabla `planes` y la landing los toma de ahí. Para ocultar un plan, pon `activo = false`.

## Publicación en Cloudflare

Esta carpeta no debe quedar publicada en la web:

- `_redirects`, en la raíz, redirige `/supabase/*` al inicio. Funciona en Cloudflare Pages y en Workers. En Cloudflare las redirecciones tienen prioridad sobre los archivos.
- `.assetsignore` hace que Workers ni siquiera suba la carpeta.

## 3. Edge Functions

```bash
supabase functions deploy crear-compra --no-verify-jwt
supabase functions deploy wompi-webhook --no-verify-jwt

supabase secrets set \
  WOMPI_PUBLIC_KEY=pub_prod_xxx \
  WOMPI_INTEGRITY_SECRET=prod_integrity_xxx \
  WOMPI_EVENTS_SECRET=prod_events_xxx \
  WOMPI_ENVIRONMENT=prod \
  WOMPI_REDIRECT_URL=https://netxpremium.com/pago \
  ALLOWED_ORIGINS=https://netxpremium.com,https://www.netxpremium.com \
  RESEND_API_KEY=re_xxx \
  ALERTA_EMAIL_FROM="NexoBar POS <pagos@netxpremium.com>" \
  ALERTA_EMAIL_TO=soporte@netxpremium.com \
  BARRIDO_SECRET=<aleatorio, el mismo que en Vault>
```

**Pagos de NexoPos.** Usan el mismo comercio de Wompi, con referencias `NEXOPOS-…`. Este webhook verifica la firma de Wompi y reenvía esos eventos intactos a la función de NexoPos, que vive en su propio proyecto (`voesyutyotonbktndrum`). Aquí no se escribe nada. Para activarlo en producción hacen falta dos secretos:

```bash
supabase secrets set \
  NEXOPOS_WEBHOOK_URL=https://voesyutyotonbktndrum.supabase.co/functions/v1/wompi-webhook \
  REENVIO_NEXOPOS_SECRET=<aleatorio, el mismo que en el proyecto de NexoPos>
```

Sin esos secretos, un pago `NEXOPOS-…` responde 500 y Wompi lo reintenta. Los pagos de NexoBar (`NXB-…`) no cambian.

**Pagos de NetxStream.** También usan el mismo comercio de Wompi, con referencias `NXS-…`. Después de verificar la firma, el tipo de evento y el ambiente, este webhook reenvía esos eventos (en cualquier estado) a `https://netxprostream.com/api/pagos/webhook/wompi` con el cuerpo exacto que mandó Wompi y solo `Content-Type: application/json`. No lleva firma propia: NetxStream verifica el checksum de Wompi por su cuenta. Aquí no se escribe nada en la base.

- **No requiere secretos nuevos.** `NETXSTREAM_WEBHOOK_URL` existe solo para pruebas: se lee únicamente con `WOMPI_ENVIRONMENT=test`.
- A Wompi se le responde 200 solo si NetxStream responde 200. Cualquier otro código (incluidas las redirecciones, que no se siguen), un error de red o una espera de más de 20 s devuelven 500 y Wompi reintenta. Son 20 s porque NetxStream consulta dos veces la API de Wompi, hasta 7 s cada vez.
- La URL de eventos configurada en el panel de Wompi de producción **sigue siendo la de NexoBar** (`https://fthjtbhxqqzqpyhtynaa.supabase.co/functions/v1/wompi-webhook`). No se cambia.

**Pruebas del reenvío.** Corren con Node 24, sin instalar nada y sin secretos reales: cargan el `index.ts` real con un `Deno` falso, un doble de supabase-js que registra cada acceso a la base y un `fetch` falso.

```bash
node --test supabase/functions/wompi-webhook/index.test.mjs
```

`--no-verify-jwt` se usa porque el visitante de la landing y Wompi no tienen sesión de Supabase. La seguridad la dan dos cosas:
- el precio se lee del servidor;
- la firma del webhook se verifica con el secreto de eventos.

## 4. Conectar la landing

- En `nexobar.html`, `NEXOBAR_COMPRA_API` ya apunta a `https://fthjtbhxqqzqpyhtynaa.supabase.co/functions/v1/crear-compra`.
- En `pago.html`, `WOMPI_API` debe apuntar a `https://production.wompi.co/v1`. En pruebas usa `https://sandbox.wompi.co/v1`.

## 5. Probar en Sandbox

1. Usa las llaves `test` de Wompi y `WOMPI_ENVIRONMENT=test`.
2. Compra con las tarjetas de prueba de Wompi:
   - `4242 4242 4242 4242` → aprobada.
   - `4111 1111 1111 1111` → rechazada.
3. Verifica que llegue el correo y que la fila en `compras` pase a `pagado`.

## Operación diaria

La entrega es automática. Solo revisa las compras que quedaron con error (llega una alerta ⚠️):

```sql
select referencia, comercio, responsable, email, telefono, plan_id, monto_cop, provision_error, pagado_at
from public.compras
where estado = 'pagado'
order by pagado_at;
```

Últimas compras entregadas:

```sql
select referencia, comercio, email, plan_id, negocio_id, es_renovacion, entregado_at
from public.compras
where estado = 'entregado'
order by entregado_at desc
limit 20;
```

Después de crear a mano un comercio que falló:

```sql
update public.compras set estado = 'entregado', entregado_at = now() where referencia = 'NXB-…';
```
