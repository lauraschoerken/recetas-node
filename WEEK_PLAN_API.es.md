# API de planificación de comidas

Las rutas usan `Authorization: Bearer <JWT>` de la cuenta dueña de los registros y JSON para los cuerpos. Usa HTTPS en una integración externa y guarda el JWT en un almacén de secretos. El JWT de la aplicación da los permisos normales de esa cuenta. Las rutas deducen el propietario de la sesión.

## Rutas y respuestas

| Método y ruta | Uso | Éxito |
| --- | --- | --- |
| `GET /api/week-plan?startDate=2026-03-23&endDate=2026-03-29` | Consultar las entradas propias de un rango inclusivo | `200`, array ordenado por fecha e ID |
| `GET /api/week-plan/:id` | Consultar una entrada propia y obtener su versión actual | `200`, entrada con `id`, `version` y campos del plan |
| `POST /api/week-plan` | Crear una entrada | `201`, entrada con `id` y `version` |
| `PATCH /api/week-plan/:id` | Corregir una entrada manual con la versión leída | `200`, entrada actualizada con el mismo ID y la nueva versión |
| `POST /api/week-plan/import` | Importar un lote de 1 a 200 entradas | `201`, `{ "importedCount": 2, "entries": [...] }` |
| `PUT /api/week-plan/:id` | Mover una entrada de fecha desde el cliente existente. Acepta `{ "plannedDate": "2026-03-30" }` | `200`, entrada actualizada. Este método legado admite escritura sin precondición |
| `DELETE /api/week-plan/:id` | Eliminar una entrada propia, con las reglas de relaciones existentes | `204`, sin cuerpo |

Las lecturas, correcciones y eliminaciones por ID devuelven `404` para una entrada ajena o inexistente. Los identificadores de receta o ingrediente deben ser accesibles a la cuenta. Las recetas propias o públicas y los ingredientes visibles en el catálogo de la cuenta son elegibles. Los errores JSON tienen un campo `error` de texto. Una sesión ausente o inválida recibe `401`, los datos inválidos reciben `400` y un cuerpo que supera el límite HTTP configurado recibe `413`.

## Fechas y horas

Envía fechas de calendario reales en formato `YYYY-MM-DD`. Ambos días del rango están incluidos. La API sigue devolviendo `plannedDate` como ISO. Las escrituras de fecha de calendario se anclan a las 12:00 UTC para que ninguna zona horaria del servidor cambie el día guardado. Para identificar ese día en el cliente, toma los diez primeros caracteres de `plannedDate`. `mealTime` es independiente, representa una hora de reloj `HH:mm` e indica hora desconocida con `null`.

Los filtros conservan la opción de enviar timestamps ISO para rangos de instantes. Se respeta el offset explícito. Los timestamps sin offset se interpretan en UTC. Las fechas ya guardadas se conservan tal cual.

## Crear y corregir

Una creación lleva exactamente uno de `manualTitle`, `recipeId` o `ingredientId`. La fecha es obligatoria. Los macros manuales deben ser números finitos no negativos o `null`. Las cantidades y raciones proporcionadas son positivas. Las selecciones deben pertenecer a la receta o a sus subrecetas y ser únicas. El límite de preparaciones automáticas es de 100 por entrada.

```http
POST /api/week-plan
Authorization: Bearer <JWT>
Content-Type: application/json
Idempotency-Key: 40ac3573-a4e0-4fb9-907b-4814fd7a36f6

{"plannedDate":"2026-03-29","manualTitle":"Tostada","manualCalories":220,"manualProtein":8,"mealTime":null}
```

Consulta el ID devuelto para obtener el estado actual. La corrección usa la versión que acabas de leer.

```http
PATCH /api/week-plan/42
Authorization: Bearer <JWT>
Content-Type: application/json

{"version":1,"plannedDate":"2026-03-30","manualCalories":230,"manualNotes":null,"mealTime":"09:15","consumed":true}
```

Campos editables: `plannedDate`, `mealTime`, `manualTitle`, `manualCalories`, `manualProtein`, `manualCarbs`, `manualFat`, `manualFiber`, `manualNotes` y `consumed`. Un campo omitido conserva su valor. `null` borra hora, notas o un macro. Fecha, título y estado de consumo requieren un valor válido. Los campos desconocidos se rechazan.

La versión es un entero positivo. Su ausencia devuelve `428`. Una versión obsoleta o una entrada que no es manual devuelven `409`. Ante una versión obsoleta, consulta el ID y revisa el cambio frente al estado actual. La corrección conserva usuario, ID, fecha de creación y relaciones. Cambiar el estado de consumo de una entrada manual actualiza el registro nutricional.

## Importar y reintentar

La raíz sigue siendo `entries`. Se admiten los tipos `manual`, `recipe` e `ingredient`.

```json
{
  "entries": [
    { "kind": "manual", "date": "2026-03-29", "time": null, "title": "Tostada", "calories": 220 },
    { "kind": "recipe", "date": "2026-03-29", "recipeTitle": "Ensalada", "servings": 1 },
    { "kind": "ingredient", "date": "2026-03-29", "ingredientName": "Manzana", "quantity": 150, "unit": "g" }
  ]
}
```

También se aceptan `plannedDate` y `mealTime` como alias, los campos manuales con prefijo `manual`, y referencias mediante `recipeId` e `ingredientId`. En el lote, el estado de consumo predeterminado es `true`. Las referencias y campos se validan antes de escribir las entradas. Un error revierte el lote entero junto con las preparaciones, las filas de compra y los avisos generados por él. Ante errores de validación, el mensaje incluye hasta cinco filas numeradas desde 1.

- Tanto al crear como al importar, genera un `Idempotency-Key` por intención de escritura. Se permiten de 1 a 128 caracteres ASCII de `A-Z a-z 0-9 . _ : -`. La cabecera es opcional para que clientes existentes y archivos JSON antiguos sigan funcionando.
- Después de un timeout, de perder la respuesta o de un error del servidor, reenvía el mismo cuerpo con la misma clave. El orden de campos de un objeto no importa. En un lote, el orden de las entradas sí importa. Cada clave se separa por cuenta y por operación. Una confirmación exitosa guardada devuelve los mismos IDs en el mismo orden y sus datos actuales. Las preparaciones pueden consultarse en el rango correspondiente.
- Si la misma clave llega con otros datos, recibes `409`. Si se eliminaron entradas de una operación ya confirmada, un reintento devuelve `410`. La clave queda registrada junto a los IDs y una huella de la solicitud para conservar la protección contra duplicados. Dos comidas idénticas que ocurrieron realmente deben usar claves distintas.
- Para verificar que la escritura se guardó, comprueba los IDs de la respuesta con `GET /api/week-plan/:id`. Si se pierde la respuesta de una corrección, lee el ID y compara sus campos y versión antes de intentar otra edición.

## Pruebas y despliegue

En un PostgreSQL desechable del equipo, crea una base vacía llamada `week_plan_isolated` en un puerto dedicado distinto de 5432. La suite exige loopback y esta base, crea sus propios usuarios y añade temporalmente una restricción para provocar un fallo tras la primera escritura de un lote. Ejecuta desde `recetas-node` con las dependencias instaladas.

```powershell
$env:WEEK_PLAN_TEST_DATABASE_URL = 'postgresql://usuario_local@127.0.0.1:55628/week_plan_isolated'
$env:DATABASE_URL = $env:WEEK_PLAN_TEST_DATABASE_URL
$env:TZ = 'Pacific/Kiritimati'
npm.cmd run prisma:generate
npx.cmd --no-install prisma migrate deploy
npm.cmd run test:week-plan
npm.cmd run test:unit
npm.cmd run build
```

Para publicar, revisa el estado de migraciones de CasaOS en modo de solo lectura y valida el candidato contra una copia aislada de su esquema y datos. Haz una copia protegida de la base y del Compose, y conserva las imágenes anteriores por digest. La migración `20261209120000_week_plan_safe_writes` añade la versión, el trigger que la incrementa y la tabla `WeekPlanRequest`. Su valor inicial para entradas existentes es 1. Aplica la migración aprobada con `prisma migrate deploy` tras confirmar cuáles están pendientes. Después despliega primero el backend y luego el frontend con imágenes fijadas. Para volver a las imágenes anteriores, conserva el esquema aditivo y pausa los escritores externos hasta recuperar un backend compatible con las claves de reintento.
