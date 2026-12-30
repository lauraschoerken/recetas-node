# Almacenamiento local de imágenes

Las fotos se validan decodificándolas, se convierten a WebP (máximo 2400 px, sin metadatos) y se
guardan en carpetas legibles:

```
recipes/Paella_de_Maria/<huella>.webp
ingredients/Tomate/<huella>.webp
_uploads/<usuario>/<huella>.webp     # recién subidas, aún sin ficha
_proxy_cache/...                     # miniaturas; se puede borrar
```

Cambiar el nombre de una ficha no mueve su carpeta. Las subidas que no se llegan a guardar quedan en
`_uploads`.

## Permisos

Cada ruta que devuelve la API va firmada (`?exp=…&sig=…`) y caduca entre uno y dos días después. Sin
firma válida la foto responde 403. Quien reciba un enlace puede verla hasta que caduque.

## Miniaturas

`?w=` y `?h=` (máximo 2560). Se cachean ocho tamaños por foto y se redimensionan dos a la vez.

## Producción

```env
RECIPE_IMAGES_PATH=/app/recipe-images
MEDIA_PUBLIC_BASE_URL=/recipe-images
```

Monta un volumen persistente en `/app/recipe-images`, exclusivo de Recetas. Sin él las fotos se
pierden al actualizar el contenedor. El proxy del frontend reenvía `/api/` y `/recipe-images/`.

## Migración de URLs externas

Administración > Imágenes locales descarga las URLs HTTPS a la carpeta de cada ficha. Los fallos
conservan la URL anterior y aparecen en el informe.

## Copias de seguridad

La base de datos y `RECIPE_IMAGES_PATH` forman una sola unidad: copia ambos a la vez. La exportación
JSON de la cuenta guarda las rutas, no los archivos.
