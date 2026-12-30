# Almacenamiento local de imágenes

Recetas guarda sus imágenes en una carpeta independiente del resto de aplicaciones del servidor.
Los originales se validan, se convierten a WebP y se deduplican por contenido. Las miniaturas se
generan bajo demanda y se cachean dentro de `_proxy_cache`.

## Producción

Configura en la API:

```env
RECIPE_IMAGES_PATH=/ruta/persistente/recipe-images
MEDIA_PUBLIC_BASE_URL=/recipe-images
```

`RECIPE_IMAGES_PATH` debe estar en el mismo disco o NAS persistente usado por el servidor, pero en
una carpeta exclusiva de Recetas. No debe apuntar a la carpeta de imágenes de GamesDatabase.

El proxy que sirve el frontend debe reenviar tanto `/api/` como `/recipe-images/` hacia la API. Si
frontend y API utilizan dominios diferentes, `MEDIA_PUBLIC_BASE_URL` debe ser una URL absoluta, por
ejemplo `https://api.example.com/recipe-images`.

En Docker monta el volumen en `/app/recipe-images`. El `VOLUME` del Dockerfile declara el destino,
pero el despliegue sigue teniendo que asociarlo expresamente al disco persistente del servidor.

## Migración

En Administración > Imágenes locales, la acción de sincronización descarga las URLs externas de
usuarios, recetas, ingredientes, overrides y productos. Una URL de base de datos solo se cambia
después de validar y guardar la copia local. Los fallos conservan la URL anterior y se muestran en
el informe para poder reintentarlos.

Los formularios de recetas, ingredientes, productos y perfil también admiten subida directa. Las
URLs HTTPS pegadas se copian automáticamente al guardar; si el proveedor está temporalmente caído,
se conserva la URL y la sincronización administrativa puede reintentarla.

## Copias de seguridad

La base de datos y `RECIPE_IMAGES_PATH` forman una sola unidad de recuperación. Copia ambos con un
procedimiento consistente; el JSON de la base de datos no contiene los bytes de las imágenes.
