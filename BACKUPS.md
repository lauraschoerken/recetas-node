# Instance backups

Copies the whole installation: PostgreSQL (`pg_dump`, custom format) and the photos in `RECIPE_IMAGES_PATH`, without the regenerable thumbnail cache. It does not include `.env` or signing keys: keep those separately.

## Enable

1. Mount a persistent volume and set `BACKUP_PATH` to it, for example `/app/backups`.
2. The server needs `pg_dump` of the same major version as PostgreSQL or newer. The Docker image ships version 16; set `PG_DUMP_PATH` if you use another one.
3. An administrator enables the daily copy in the panel. It is off by default.

One attempt per day from 03:00 UTC; the last 14 good copies are kept. A failed run keeps the previous copies. Restrict access to the volume: copies contain personal data and password hashes. A copy on the same disk does not protect against losing that disk: replicate it elsewhere.

## Restore

Only into an empty installation. There is no restore button or API on purpose.

1. Stop the application.
2. Check the copy: `node dist/scripts/verifyBackup.js /app/backups/mealagenda-<date>`
3. Create an empty database and restore it: `pg_restore --no-owner --dbname=<empty database URL> database.dump`
4. Copy `media/` into `RECIPE_IMAGES_PATH`.
5. Start the same or a newer application version (it applies pending migrations) with the original `JWT_SECRET`.
6. Sign in with a test account and open a recipe with a photo.

Rehearse this in a disposable environment before relying on the copies.
