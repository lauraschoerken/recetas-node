import { createHash } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { mediaService } from "./media.service";

const prisma = new PrismaClient();

export type ExternalFoodSource = "USDA" | "OPEN_FOOD_FACTS";

export interface ExternalFoodCandidate {
  source: ExternalFoodSource;
  externalId: string;
  name: string;
  imageUrl: string | null;
  unit: "g" | "ml";
  calories: number | null;
  protein: number | null;
  carbs: number | null;
  fat: number | null;
  fiber: number | null;
  brand?: string | null;
  raw: unknown;
}

const finite = (value: unknown): number | null => {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

export class ExternalFoodService {
  private userAgent() {
    return process.env.EXTERNAL_FOOD_USER_AGENT || "RecetasAdmin/1.0 (admin@example.invalid)";
  }

  async search(source: ExternalFoodSource, query: string) {
    const cleaned = query.trim();
    if (cleaned.length < 2) {
      throw { httpCode: 400, message: "Escribe al menos 2 caracteres" };
    }
    return source === "USDA" ? this.searchUsda(cleaned) : this.searchOpenFoodFacts(cleaned);
  }

  private async searchUsda(query: string): Promise<ExternalFoodCandidate[]> {
    const apiKey = process.env.USDA_FDC_API_KEY;
    if (!apiKey) {
      throw { httpCode: 503, message: "USDA_FDC_API_KEY no está configurada" };
    }
    const url = new URL("https://api.nal.usda.gov/fdc/v1/foods/search");
    url.searchParams.set("api_key", apiKey);
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": this.userAgent() },
      body: JSON.stringify({
        query,
        pageSize: 12,
        dataType: ["Foundation", "SR Legacy", "Survey (FNDDS)"],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw { httpCode: 502, message: "USDA no está disponible" };
    const payload: any = await response.json();
    return (payload.foods || []).map((food: any) => this.mapUsda(food));
  }

  private nutrient(nutrients: any[], names: string[]) {
    const wanted = new Set(names.map((name) => name.toLowerCase()));
    const match = nutrients.find((item) => wanted.has(String(item.nutrientName || item.name || "").toLowerCase()));
    return finite(match?.value ?? match?.amount);
  }

  private mapUsda(food: any): ExternalFoodCandidate {
    const nutrients = food.foodNutrients || [];
    return {
      source: "USDA",
      externalId: String(food.fdcId),
      name: String(food.description || "Alimento sin nombre"),
      imageUrl: null,
      unit: "g",
      calories: this.nutrient(nutrients, ["Energy", "Energy (Atwater General Factors)"]),
      protein: this.nutrient(nutrients, ["Protein"]),
      carbs: this.nutrient(nutrients, ["Carbohydrate, by difference"]),
      fat: this.nutrient(nutrients, ["Total lipid (fat)"]),
      fiber: this.nutrient(nutrients, ["Fiber, total dietary"]),
      brand: food.brandOwner || food.brandName || null,
      raw: food,
    };
  }

  private async searchOpenFoodFacts(query: string): Promise<ExternalFoodCandidate[]> {
    const url = new URL("https://world.openfoodfacts.org/cgi/search.pl");
    url.searchParams.set("search_terms", query);
    url.searchParams.set("search_simple", "1");
    url.searchParams.set("action", "process");
    url.searchParams.set("json", "1");
    url.searchParams.set("page_size", "12");
    url.searchParams.set("lc", "es");
    url.searchParams.set("fields", "code,product_name_es,product_name,brands,image_front_small_url,nutriments");
    const response = await fetch(url, {
      headers: { "User-Agent": this.userAgent() },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw { httpCode: 502, message: "Open Food Facts no está disponible" };
    const payload: any = await response.json();
    return (payload.products || [])
      .filter((product: any) => product.code && (product.product_name_es || product.product_name))
      .map((product: any) => this.mapOpenFoodFacts(product));
  }

  private mapOpenFoodFacts(product: any): ExternalFoodCandidate {
    const nutrients = product.nutriments || {};
    return {
      source: "OPEN_FOOD_FACTS",
      externalId: String(product.code),
      name: String(product.product_name_es || product.product_name),
      imageUrl: product.image_front_small_url || null,
      unit: "g",
      calories: finite(nutrients["energy-kcal_100g"]),
      protein: finite(nutrients.proteins_100g),
      carbs: finite(nutrients.carbohydrates_100g),
      fat: finite(nutrients.fat_100g),
      fiber: finite(nutrients.fiber_100g),
      brand: product.brands || null,
      raw: product,
    };
  }

  async importCandidate(candidate: ExternalFoodCandidate, actorUserId: number) {
    if (!candidate.externalId || !candidate.name?.trim()) {
      throw { httpCode: 400, message: "El resultado externo no es válido" };
    }
    const source = candidate.source;
    if (!(["USDA", "OPEN_FOOD_FACTS"] as string[]).includes(source)) {
      throw { httpCode: 400, message: "Fuente externa no válida" };
    }
    const payloadHash = createHash("sha256")
      .update(JSON.stringify(candidate.raw ?? candidate))
      .digest("hex");
    const normalizedName = candidate.name.trim();
    let localizedImageUrl = candidate.imageUrl;
    if (candidate.imageUrl) {
      try {
        localizedImageUrl = await mediaService.mirrorExternalUrl(candidate.imageUrl, "ingredients", normalizedName);
      } catch {
        // Conservar la URL original permite importar los macros y reintentar la copia después.
      }
    }
    const existing =
      (await prisma.ingredient.findFirst({
        where: { externalSource: source, externalId: candidate.externalId },
        include: { variants: true },
      })) ??
      (await prisma.ingredient.findFirst({
        where: { name: { equals: normalizedName, mode: "insensitive" }, status: "GLOBAL" },
        include: { variants: true },
      }));

    const ingredient = existing
      ? await prisma.ingredient.update({
          where: { id: existing.id },
          data: {
            imageUrl: localizedImageUrl || existing.imageUrl,
            externalSource: source,
            externalId: candidate.externalId,
            externalImportedAt: new Date(),
            externalPayloadHash: payloadHash,
          },
        })
      : await prisma.ingredient.create({
          data: {
            name: normalizedName,
            unit: candidate.unit || "g",
            status: "GLOBAL",
            imageUrl: localizedImageUrl,
            externalSource: source,
            externalId: candidate.externalId,
            externalImportedAt: new Date(),
            externalPayloadHash: payloadHash,
          },
        });

    const defaultVariant = existing?.variants.find((variant) => variant.isDefault) ?? existing?.variants[0];
    const nutritionUpdate = {
      ...(candidate.calories != null ? { calories: candidate.calories } : {}),
      ...(candidate.protein != null ? { protein: candidate.protein } : {}),
      ...(candidate.carbs != null ? { carbs: candidate.carbs } : {}),
      ...(candidate.fat != null ? { fat: candidate.fat } : {}),
      ...(candidate.fiber != null ? { fiber: candidate.fiber } : {}),
    };
    if (defaultVariant) {
      await prisma.ingredientVariant.update({
        where: { id: defaultVariant.id },
        data: nutritionUpdate,
      });
    } else {
      await prisma.ingredientVariant.create({
        data: {
          ingredientId: ingredient.id,
          name: "Crudo",
          isDefault: true,
          calories: candidate.calories,
          protein: candidate.protein,
          carbs: candidate.carbs,
          fat: candidate.fat,
          fiber: candidate.fiber,
        },
      });
    }
    await prisma.ingredientAuditLog.create({
      data: {
        ingredientId: ingredient.id,
        actorUserId,
        action: "IMPORTED",
        details: { source, externalId: candidate.externalId, payloadHash },
      },
    });
    return prisma.ingredient.findUnique({
      where: { id: ingredient.id },
      include: { variants: true, conversions: true },
    });
  }
}

export const externalFoodService = new ExternalFoodService();
