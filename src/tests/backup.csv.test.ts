import request from "supertest";
import { PrismaClient } from "@prisma/client";
import { createApp } from "../app";
import { backupService } from "../services/backup.service";
import { csvCell, unguardFormula } from "../utils/csv";
import { cleanupTestUser, createTestUser } from "./helpers";

const prisma = new PrismaClient();
const app = createApp();

describe("Portable account export", () => {
  let user: { id: number; token: string };
  let target: { id: number; token: string };
  const auth = (who: { token: string }) => ({ Authorization: `Bearer ${who.token}` });

  beforeAll(async () => {
    user = await createTestUser("csv_source");
    target = await createTestUser("csv_target");
  });

  afterAll(async () => {
    await cleanupTestUser(user.id);
    await cleanupTestUser(target.id);
    await prisma.$disconnect();
  });

  it("quotes line breaks and neutralises formulas without losing the value", () => {
    expect(csvCell("uno\r\ndos")).toBe('"uno\r\ndos"');
    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell(-5)).toBe("-5");
    for (const value of ["=1+1", "'=1+1", "@x", "normal", "'comillas"]) {
      const cell = csvCell(value);
      expect(unguardFormula(cell)).toBe(value);
    }
  });

  it("includes workouts and templates and can restore them into another account", async () => {
    const template = await prisma.workoutTemplate.create({ data: { userId: user.id, title: "Fuerza" } });
    await prisma.workout.create({
      data: { userId: user.id, title: "Lunes", performedAt: new Date("2026-03-02T10:00:00Z"), caloriesBurned: 0, templateId: template.id },
    });

    const exported = await backupService.exportAll(user.id);
    await backupService.importData(exported, target.id, "keep");
    await backupService.importData(exported, target.id, "keep");

    const restored = await prisma.workout.findMany({ where: { userId: target.id }, include: { template: true } });
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ title: "Lunes", caloriesBurned: 0 });
    expect(restored[0].template).toMatchObject({ userId: target.id, title: "Fuerza" });
  });

  it("describes what the CSV package contains and what it leaves out", async () => {
    const res = await request(app).get("/api/backup/export/csv").set(auth(user));

    expect(res.body.manifest).toMatchObject({ format: 1, scope: "account" });
    expect(res.body.manifest.files.workouts.rows).toBe(1);
    expect(res.body.manifest.excluded.length).toBeGreaterThan(0);
  });

  it("rejects a recipe CSV with broken nested data before writing anything", async () => {
    const header = "title,description,instructions,servings,cookTimeMinutes,difficulty,isPublic,defaultLocation,customCalories,customProtein,customCarbs,customFat,customFiber,ingredients,components";
    const good = `Buena ${Date.now()},,,2,,,false,,,,,,,[],[]`;
    const bad = `Rota ${Date.now()},,,2,,,false,,,,,,,[{,[]`;

    const res = await request(app)
      .post("/api/recipes/import/csv")
      .set(auth(user))
      .send({ csv: `${header}\n${good}\n${bad}` });

    expect(res.status).toBe(400);
    expect(await prisma.recipe.count({ where: { userId: user.id } })).toBe(0);
  });
});
