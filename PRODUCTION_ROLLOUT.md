# Despliegue: recetas resilientes e ingredientes canónicos

Este cambio es aditivo y está pensado para conservar los datos existentes. No se debe ejecutar `db push --force-reset` ni borrar recetas antes del despliegue.

## Orden recomendado

1. Generar y comprobar una copia de seguridad global desde administración.
2. Configurar en el servidor:
   - `USDA_FDC_API_KEY` (obligatoria para USDA).
   - `EXTERNAL_FOOD_USER_AGENT` con nombre, versión y correo de contacto.
3. Desplegar la release y ejecutar la migración de Prisma antes de arrancar la nueva aplicación:

   ```bash
   npx prisma migrate deploy
   npx prisma generate
   ```

4. Revisar la migración semántica de huevo, clara y yema sin escribir datos:

   ```bash
   npm run migrate:ingredient-semantics:check
   ```

5. Si el informe es correcto, ejecutar la conversión transaccional:

   ```bash
   npm run migrate:ingredient-semantics:apply
   npm run migrate:ingredient-semantics:check
   ```

   La segunda comprobación debe mostrar cero usos heredados. El script puede repetirse: consolida preparaciones y unidades existentes sin duplicarlas.

6. Crear revisiones y snapshots para las recetas y planes ya existentes:

   ```bash
   npm run backfill:recipe-snapshots:check
   npm run backfill:recipe-snapshots:apply
   npm run backfill:recipe-snapshots:check
   ```

7. Arrancar la aplicación y comprobar como mínimo:
   - una receta antigua con huevo completo;
   - una receta con claras o yemas heredadas;
   - despensa, lista de compra y mínimos de esos ingredientes;
   - una receta que usa otra receta;
   - un favorito y una copia adaptada;
   - un plan semanal creado antes del despliegue.

## Qué se conserva

- Las recetas dejan de borrarse físicamente desde la aplicación: se archivan.
- Los planes y componentes guardan un snapshot inmutable de la receta usada.
- Las copias adaptadas son independientes, pero conservan la referencia y el nombre del original.
- Un favorito no crea una copia mientras la original no cambie. Si el autor la modifica o archiva, se conserva automáticamente la versión anterior como copia privada y el favorito se traslada a ella.
- Si ya existe una versión personal, no se duplica: recibe un aviso de cambio y mantiene el enlace para ver la original o volver a seguir su versión actualizada.
- En la biblioteca, una versión personal sustituye visualmente a su original para evitar recetas duplicadas.
- Los backups personales `1.2` y globales `2.2` incluyen favoritos, procedencia, estado, snapshots, preferencias personales “No me gusta” y metadatos de importación externa; los backups anteriores siguen siendo aceptados.

## Fuentes externas

La búsqueda externa solo está publicada bajo `/api/admin`. La importación nunca es automática: el administrador revisa nombre, imagen y macros antes de guardar. USDA es la fuente preferida para alimentos genéricos; Open Food Facts sirve principalmente para productos envasados y sus datos deben revisarse.
