import request from "supertest";
import { createApp } from "../app";
import { cleanupTestUser, createTestUser } from "./helpers";

const app = createApp();

describe("Asking for specific recipes", () => {
  let owner: { id: number; token: string };
  let other: { id: number; token: string };
  const auth = (user: { token: string }) => ({ Authorization: `Bearer ${user.token}` });
  const create = async (title: string, isPublic: boolean) =>
    (
      await request(app)
        .post("/api/recipes")
        .set(auth(owner))
        .send({ title: `${title} ${Date.now()}`, isPublic, servings: 1, ingredients: [{ name: "Agua de prueba", quantity: 1, unit: "g" }] })
    ).body.id as number;

  beforeAll(async () => {
    owner = await createTestUser("ids_owner");
    other = await createTestUser("ids_other");
  });

  afterAll(async () => {
    await cleanupTestUser(owner.id);
    await cleanupTestUser(other.id);
  });

  it("returns only the ones the person can see and has not hidden", async () => {
    const open = await create("Abierta", true);
    const hidden = await create("Oculta", true);
    const secret = await create("Privada", false);
    await create("No pedida", true);
    await request(app).post(`/api/recipes/${hidden}/hide`).set(auth(other));

    const res = await request(app).get(`/api/recipes?ids=${open},${hidden},${secret}`).set(auth(other));

    expect(res.body.data.map((recipe: any) => recipe.id)).toEqual([open]);
  });
});
