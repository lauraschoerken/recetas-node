import { PanelLink, PrismaClient } from "@prisma/client";
import { createHash, randomBytes } from "crypto";
import jwt from "jsonwebtoken";
import { getJwtSecret } from "../utils/jwtSecret";
import { shoppingService } from "./shopping.service";

const prisma = new PrismaClient();

const CLIENT_ID = "household";
const TOKEN_USE = "panel";
const CODE_MS = 5 * 60 * 1000;
const ACCESS_SECONDS = 15 * 60;
const REFRESH_SECONDS = 30 * 24 * 60 * 60;

export const PANEL_SCOPES = ["profile.read", "mealplan.read", "shopping.read"];

export interface PanelRequest {
  clientId?: string;
  redirectUri?: string;
  state?: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  scopes?: string[];
  approved?: boolean;
}

export interface PanelTokenRequest {
  grantType?: string;
  clientId?: string;
  redirectUri?: string;
  code?: string;
  codeVerifier?: string;
  refreshToken?: string;
}

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const newSecret = () => randomBytes(32).toString("base64url");

/** Conexión con el panel Household: solo lectura y siempre con permiso de la persona. */
export class PanelLinkService {
  /** Direcciones de vuelta permitidas. Sin ellas, la conexión está desactivada. */
  private isRegistered(uri: string): boolean {
    return (process.env.HOUSEHOLD_REDIRECT_URIS ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
      .includes(uri);
  }

  async authorize(userId: number, request: PanelRequest) {
    const { redirectUri, state, codeChallenge, scopes } = request;
    if (
      request.clientId !== CLIENT_ID ||
      typeof redirectUri !== "string" ||
      !this.isRegistered(redirectUri)
    ) {
      throw {
        httpCode: 400,
        message: "Esta dirección de Household no está registrada en MealAgenda",
      };
    }
    if (
      typeof state !== "string" ||
      state.length < 16 ||
      state.length > 512 ||
      request.codeChallengeMethod !== "S256" ||
      typeof codeChallenge !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge) ||
      !Array.isArray(scopes) ||
      scopes.length === 0 ||
      scopes.some((scope) => !PANEL_SCOPES.includes(scope))
    ) {
      throw { httpCode: 400, message: "La petición de conexión no es válida" };
    }

    const target = new URL(redirectUri);
    target.searchParams.set("state", state);
    if (request.approved !== true) {
      target.searchParams.set("error", "access_denied");
      return { redirectUrl: target.toString() };
    }

    await prisma.panelLink.deleteMany({
      where: { userId, refreshHash: null, codeExpiresAt: { lte: new Date() } },
    });
    const code = newSecret();
    await prisma.panelLink.create({
      data: {
        userId,
        scopes: PANEL_SCOPES.filter((scope) => scopes.includes(scope)).join(" "),
        codeHash: hash(code),
        codeChallenge,
        redirectUri,
        codeExpiresAt: new Date(Date.now() + CODE_MS),
      },
    });
    target.searchParams.set("code", code);
    return { redirectUrl: target.toString() };
  }

  /** Devuelve null si el código o la clave ya no valen. */
  async exchange(request: PanelTokenRequest) {
    if (request.clientId !== CLIENT_ID) return null;
    if (request.grantType === "authorization_code") return this.redeem(request);
    if (
      request.grantType === "refresh_token" &&
      typeof request.refreshToken === "string"
    ) {
      const link = await prisma.panelLink.findUnique({
        where: { refreshHash: hash(request.refreshToken) },
      });
      if (!link) return null;
      return this.issue(link, request.refreshToken);
    }
    return null;
  }

  async revoke(token: unknown): Promise<void> {
    if (typeof token !== "string") return;
    const access = await this.verify(token);
    await prisma.panelLink.deleteMany({
      where: access ? { id: access.id } : { refreshHash: hash(token) },
    });
  }

  /** Comprueba el acceso corto y que la persona no haya quitado la conexión. */
  async verify(token: string): Promise<PanelLink | null> {
    let payload: { link?: string; use?: string };
    try {
      payload = jwt.verify(token, getJwtSecret(), {
        algorithms: ["HS256"],
      }) as typeof payload;
    } catch {
      return null;
    }
    if (payload.use !== TOKEN_USE || !payload.link) return null;
    const link = await prisma.panelLink.findUnique({
      where: { id: payload.link },
    });
    return link?.refreshHash ? link : null;
  }

  async account(userId: number) {
    const user = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { name: true },
    });
    return { id: `mealagenda_${userId}`, displayName: user.name };
  }

  /** Comidas del día y cuánto falta por comprar. Nada de salud ni de recetas completas. */
  async summary(link: PanelLink, date: string) {
    const scopes = link.scopes.split(" ");
    const start = new Date(`${date}T00:00:00.000Z`);
    const end = new Date(`${date}T23:59:59.999Z`);
    const [plans, shopping] = await Promise.all([
      scopes.includes("mealplan.read")
        ? shoppingService.getWeekPlan(link.userId, start, end)
        : null,
      scopes.includes("shopping.read")
        ? shoppingService.generateShoppingList(link.userId)
        : null,
    ]);
    return {
      date,
      meals:
        plans &&
        plans
          .map((plan) => ({
            id: plan.id,
            title:
              plan.recipe?.title ?? plan.manualTitle ?? plan.ingredient?.name ?? "",
            time: plan.mealTime,
            type: plan.type,
            servings: plan.servings,
            done: plan.type === "prep" ? plan.cooked : plan.consumed,
          }))
          .sort((a, b) => (a.time ?? "99").localeCompare(b.time ?? "99")),
      toBuy:
        shopping && shopping.filter((item) => item.quantityToBuy > 0).length,
    };
  }

  async list(userId: number) {
    const links = await prisma.panelLink.findMany({
      where: { userId, refreshHash: { not: null } },
      select: { id: true, createdAt: true, lastUsedAt: true },
      orderBy: { createdAt: "desc" },
    });
    return links;
  }

  async remove(userId: number, id: string): Promise<boolean> {
    const { count } = await prisma.panelLink.deleteMany({
      where: { id, userId },
    });
    return count > 0;
  }

  private async redeem(request: PanelTokenRequest) {
    const { code, codeVerifier, redirectUri } = request;
    if (typeof code !== "string") return null;
    const codeHash = hash(code);
    const link = await prisma.panelLink.findUnique({ where: { codeHash } });
    if (!link) return null;
    // El código sirve una sola vez, aunque el resto de la petición esté mal.
    const { count } = await prisma.panelLink.updateMany({
      where: { id: link.id, codeHash },
      data: { codeHash: null },
    });
    if (count !== 1) return null;
    if (
      !link.codeExpiresAt ||
      link.codeExpiresAt.getTime() <= Date.now() ||
      link.redirectUri !== redirectUri ||
      typeof codeVerifier !== "string" ||
      !/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier) ||
      createHash("sha256").update(codeVerifier).digest("base64url") !==
        link.codeChallenge
    ) {
      await prisma.panelLink.deleteMany({ where: { id: link.id } });
      return null;
    }
    return this.issue(link, newSecret());
  }

  private async issue(link: PanelLink, refreshToken: string) {
    const { count } = await prisma.panelLink.updateMany({
      where: { id: link.id },
      data: {
        refreshHash: hash(refreshToken),
        lastUsedAt: new Date(),
        codeChallenge: null,
        redirectUri: null,
        codeExpiresAt: null,
      },
    });
    // La persona puede haber quitado la conexión mientras tanto.
    if (count !== 1) return null;
    return {
      tokenType: "Bearer",
      accessToken: jwt.sign({ use: TOKEN_USE, link: link.id }, getJwtSecret(), {
        algorithm: "HS256",
        expiresIn: ACCESS_SECONDS,
      }),
      expiresIn: ACCESS_SECONDS,
      refreshToken,
      refreshExpiresIn: REFRESH_SECONDS,
      scope: link.scopes,
      connectionId: link.id,
      account: await this.account(link.userId),
      persistentRefreshGrant: true,
    };
  }
}

export const panelLinkService = new PanelLinkService();
