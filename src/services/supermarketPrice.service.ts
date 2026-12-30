const compareUrl = "https://supercomparador-i9tw.onrender.com/api/v1/compare-basket";
const retailers = [
  "Mercadona", "Carrefour", "Dia", "Consum", "Eroski", "El Corte Inglés",
  "ahorramas", "BM", "Alcampo",
];
const requestTimes: number[] = [];

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function secureLink(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export async function searchSupermarketPrices(input: unknown) {
  const [result] = await compareSupermarketPrices([input]);
  return result;
}

export async function compareSupermarketPrices(input: unknown) {
  const queries = Array.isArray(input)
    ? input.map((query: unknown) => typeof query === "string" ? query.trim() : "")
    : [];
  if (queries.length < 1 || queries.length > 10 || queries.some((query) => query.length < 2 || query.length > 120)) {
    throw { httpCode: 400, message: "La búsqueda debe tener entre 2 y 120 caracteres" };
  }

  // The provider's quota is shared by all users behind this backend's IP.
  const now = Date.now();
  while (requestTimes.length && requestTimes[0] <= now - 60_000) {
    requestTimes.shift();
  }
  if (requestTimes.length >= 3) {
    throw { httpCode: 429, message: "SUPERMARKET_PRICE_RATE_LIMIT" };
  }
  requestTimes.push(now);

  let payload: unknown;
  try {
    const response = await fetch(compareUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: queries.map((query) => ({ query, quantity: 1 })),
        retailers,
        include_delivery: false,
      }),
      signal: AbortSignal.timeout(20_000),
      redirect: "error",
    });
    if (response.status === 429) {
      throw new Error("SUPERMARKET_PRICE_RATE_LIMIT");
    }
    if (!response.ok) throw new Error("Superfudis request failed");
    payload = await response.json();
  } catch (error) {
    if (error instanceof Error && error.message === "SUPERMARKET_PRICE_RATE_LIMIT") {
      throw { httpCode: 429, message: error.message };
    }
    throw { httpCode: 502, message: "No se pudo consultar Superfudis" };
  }

  const items = isRecord(payload) ? payload.items : undefined;
  if (!Array.isArray(items)) {
    throw { httpCode: 502, message: "Respuesta de precios no válida" };
  }
  // Use echoed queries to prevent an omitted or reordered item shifting prices.
  const itemsByQuery = new Map<string, JsonRecord>();
  for (const item of items) {
    if (isRecord(item) && typeof item.query === "string") itemsByQuery.set(item.query, item);
  }
  return queries.map((query) => {
    const item = itemsByQuery.get(query);
    return { query, offers: readOffers(item?.offers) };
  });
}

function readOffers(value: unknown) {
  if (!Array.isArray(value)) return [];
  const offers = value.flatMap((offer: unknown) => {
    if (!isRecord(offer) || typeof offer.retailer !== "string" ||
        typeof offer.name !== "string" || !isPrice(offer.price_eur)) return [];

    return [{
      retailer: offer.retailer,
      name: offer.name,
      price: offer.price_eur,
      unitPrice: isPrice(offer.eur_per_unit) ? offer.eur_per_unit : null,
      unit: typeof offer.comparison_unit === "string" ? offer.comparison_unit : null,
      match: offer.match_type === "exact_ean" || offer.match_type === "exact_master"
        ? "exact" as const
        : offer.match_type === "substitute" ? "substitute" as const : "unknown" as const,
      sourceUrl: secureLink(offer.source_url),
    }];
  });
  return offers.sort((a, b) => a.price - b.price);
}
