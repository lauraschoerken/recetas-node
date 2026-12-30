import fs from "fs";
import os from "os";
import path from "path";

import { InstanceBackupService, verifyBackup } from "../services/instanceBackup.service";

describe("Instance backup", () => {
  let base: string;
  let media: string;
  let service: InstanceBackupService;
  const at = (day: number, hour = 4) => new Date(Date.UTC(2026, 0, day, hour));
  const backups = () => fs.readdirSync(base).filter((name) => name.startsWith("mealagenda-")).sort();

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "backup-"));
    media = fs.mkdtempSync(path.join(os.tmpdir(), "media-"));
    fs.mkdirSync(path.join(media, "recipes"));
    fs.writeFileSync(path.join(media, "recipes", "foto.webp"), "foto");
    fs.mkdirSync(path.join(media, "_proxy_cache"));
    fs.writeFileSync(path.join(media, "_proxy_cache", "mini.webp"), "mini");
    service = new InstanceBackupService(base, media, async (file) => fs.writeFileSync(file, "volcado"));
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(media, { recursive: true, force: true });
  });

  it("is off until an administrator enables it", async () => {
    await service.tick(at(1));
    expect(backups()).toEqual([]);

    await service.setEnabled(true);
    await service.tick(at(1, 2));
    expect(backups()).toEqual([]);
    await service.tick(at(1, 3));
    await service.tick(at(1, 12));
    expect(backups()).toHaveLength(1);
  });

  it("stores database and photos with checksums, without regenerable thumbnails", async () => {
    await service.run(at(1));
    const folder = path.join(base, backups()[0]);

    expect(await verifyBackup(folder)).toEqual([]);
    expect(fs.existsSync(path.join(folder, "media", "recipes", "foto.webp"))).toBe(true);
    expect(fs.existsSync(path.join(folder, "media", "_proxy_cache"))).toBe(false);
    fs.writeFileSync(path.join(folder, "database.dump"), "alterado");
    expect(await verifyBackup(folder)).toEqual(["database.dump: no coincide"]);
  });

  it("keeps fourteen copies and never removes other files", async () => {
    fs.writeFileSync(path.join(base, "notas.txt"), "mío");
    for (let day = 1; day <= 16; day++) await service.run(at(day));

    expect(backups()).toHaveLength(14);
    expect(backups()[0]).toContain("2026-01-03");
    expect(fs.existsSync(path.join(base, "notas.txt"))).toBe(true);
  });

  it("keeps the last good copy when a run fails", async () => {
    await service.run(at(1));
    const broken = new InstanceBackupService(base, media, async () => {
      throw new Error("sin espacio");
    });

    await expect(broken.run(at(2))).rejects.toThrow("sin espacio");

    expect(backups()).toHaveLength(1);
    expect(fs.readdirSync(base).filter((name) => name.startsWith(".staging"))).toEqual([]);
    expect((await broken.status()).lastRun).toMatchObject({ ok: false, message: "sin espacio" });
    expect((await broken.status()).lastSuccess).toMatch(/^2026-01-01/);
  });

  it("does not run twice at once", async () => {
    let release: () => void = () => undefined;
    const slow = new InstanceBackupService(base, media, (file) =>
      new Promise<void>((resolve) => {
        release = () => {
          fs.writeFileSync(file, "v");
          resolve();
        };
      }),
    );
    const first = slow.run(at(1));
    await new Promise((resolve) => setTimeout(resolve, 100));

    await expect(service.run(at(1))).rejects.toMatchObject({ httpCode: 409, message: expect.stringMatching(/en curso/) });
    release();
    await first;
  });

  it("recovers from a copy interrupted by a restart", async () => {
    await service.setEnabled(true);
    fs.writeFileSync(path.join(base, ".lock"), "999");
    fs.mkdirSync(path.join(base, ".staging-2026-01-01T03-00-00Z"));
    const sevenHoursAgo = new Date(Date.now() - 7 * 3_600_000);
    fs.utimesSync(path.join(base, ".lock"), sevenHoursAgo, sevenHoursAgo);

    expect((await service.status()).running).toBe(false);
    await service.tick(at(2));

    expect(backups()).toHaveLength(1);
    expect(fs.readdirSync(base).filter((name) => name.startsWith("."))).toEqual([]);
  });

  it("reports itself unavailable without a destination", async () => {
    const none = new InstanceBackupService("", media, async () => undefined);

    expect(await none.status()).toMatchObject({ available: false, enabled: false });
    await expect(none.run(at(1))).rejects.toMatchObject({ httpCode: 409, message: expect.stringMatching(/BACKUP_PATH/) });
  });
});
