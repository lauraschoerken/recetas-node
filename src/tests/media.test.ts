import fs from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";
import request from "supertest";

process.env.RECIPE_IMAGES_PATH = fs.mkdtempSync(path.join(os.tmpdir(), "recipe-images-"));

/* eslint-disable @typescript-eslint/no-var-requires */
const { createApp } = require("../app");
const { mediaService } = require("../services/media.service");
const { createTestUser, cleanupTestUser } = require("./helpers");

// En Windows, la caché de sharp mantiene abiertos los archivos e impide borrarlos.
sharp.cache(false);
const app = createApp();
const root = process.env.RECIPE_IMAGES_PATH as string;
const photo = () =>
  sharp({ create: { width: 1200, height: 800, channels: 3, background: "#a33" } })
    .jpeg()
    .toBuffer();

describe("Recipe images", () => {
  let user: { id: number; token: string };
  const auth = () => ({ Authorization: `Bearer ${user.token}` });
  const upload = async () =>
    (
      await request(app)
        .post("/api/media/upload")
        .set(auth())
        .attach("image", await photo(), "foto.jpg")
    ).body.url as string;

  beforeAll(async () => {
    user = await createTestUser("media");
  });

  afterAll(async () => {
    await cleanupTestUser(user.id);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("serves a photo only through the signed link the API hands out", async () => {
    const url = await upload();
    const [plain, query] = url.split("?");

    expect(query).toMatch(/exp=\d+&sig=/);
    expect((await request(app).get(url)).status).toBe(200);
    expect((await request(app).get(plain)).status).toBe(403);
    expect((await request(app).get(url.replace(/sig=.{4}/, "sig=AAAA"))).status).toBe(403);
  });

  it("returns a thumbnail of the requested width and keeps at most eight sizes", async () => {
    const url = await upload();
    const res = await request(app).get(`${url}&w=300`);

    expect((await sharp(res.body).metadata()).width).toBe(300);
    for (let width = 100; width < 112; width++) await request(app).get(`${url}&w=${width}`);

    const cached = fs.readdirSync(path.join(root, "_proxy_cache"), { recursive: true }) as string[];
    expect(cached.filter((file) => file.endsWith(".webp")).length).toBeLessThanOrEqual(8);
  });

  it("files a saved photo in a readable folder named after its owner record", async () => {
    const uploaded = (await upload()).split("?")[0];

    const saved = await mediaService.localizeOrKeep(uploaded, "recipes", "Paella de María: ¡la buena!");

    expect(saved).toMatch(/^\/recipe-images\/recipes\/Paella_de_Maria_la_buena\/[0-9a-f]{16}\.webp$/);
    expect(fs.existsSync(path.join(root, saved.replace("/recipe-images/", "")))).toBe(true);
  });

  it("stores the plain path when a signed link comes back, and rejects a forged one", async () => {
    const url = await upload();

    const ok = await request(app).put("/api/profile").set(auth()).send({ imageUrl: url });
    const forged = await request(app)
      .put("/api/profile")
      .set(auth())
      .send({ imageUrl: "/recipe-images/recipes/Ajena/0123456789abcdef.webp" });

    expect(ok.status).toBe(200);
    expect(ok.body.imageUrl).toMatch(/^\/recipe-images\/users\/.+\/[0-9a-f]{16}\.webp\?exp=/);
    expect(forged.status).toBe(400);
  });

  it("also files the photo saved from the account screen", async () => {
    const url = await upload();
    const saved = await request(app).put("/api/auth/account").set(auth()).send({ imageUrl: url });

    expect(saved.status).toBe(200);
    expect(saved.body.imageUrl).toMatch(/^\/recipe-images\/users\/.+\/[0-9a-f]{16}\.webp\?exp=/);
  });

  const createRecipe = async (body: Record<string, unknown>) =>
    (await request(app).post("/api/recipes").set(auth()).send({ title: `Export ${Math.random()}`, servings: 2, ingredients: [{ name: "Ingrediente de prueba", quantity: 1, unit: "g" }], ...body }))
      .body;
  const idOf = (body: any) => { if (!body.id) throw new Error(JSON.stringify(body)); return body.id as number; };
  const pdfOf = async (id: number) =>
    (
      await request(app)
        .post(`/api/pdf/recipe/${id}/pdf`)
        .set(auth())
        .send({})
        .buffer(true)
        .parse((res, done) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => done(null, Buffer.concat(chunks)));
        })
    ).body.toString("latin1") as string;

  it("puts an uploaded photo in the exported PDF", async () => {
    const id = idOf(await createRecipe({ imageUrl: await upload() }));

    expect(await pdfOf(id)).toContain("/Subtype /Image");
  });

  it("embeds an uploaded photo in the exported HTML", async () => {
    const id = idOf(await createRecipe({ imageUrl: await upload() }));
    const res = await request(app).get(`/api/pdf/recipe/${id}`).set(auth());

    expect(res.body.html).toContain('<img src="data:image/jpeg;base64,');
  });

  it("reads a server photo written in the description only when its link is signed", async () => {
    // La descripción solo admite imágenes con dirección completa.
    process.env.MEDIA_PUBLIC_BASE_URL = "http://media.invalid/recipe-images";
    try {
      const signed = await upload();
      const withSigned = idOf(await createRecipe({ description: `![plato](${signed})` }));
      const unsigned = idOf(await createRecipe({ description: `![plato](${signed.split("?")[0]})` }));

      expect(await pdfOf(withSigned)).toContain("/Subtype /Image");
      expect(await pdfOf(unsigned)).not.toContain("/Subtype /Image");
    } finally {
      delete process.env.MEDIA_PUBLIC_BASE_URL;
    }
  });

  it("refuses external images that point inside the network", () => {
    for (const address of ["::ffff:127.0.0.1", "::ffff:192.168.0.32", "100.64.0.1", "127.0.0.1"]) {
      expect([address, mediaService.isPrivateAddress(address)]).toEqual([address, true]);
    }
    expect(mediaService.isPrivateAddress("93.184.216.34")).toBe(false);
  });
});
