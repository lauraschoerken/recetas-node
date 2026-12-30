import { compareSupermarketPrices, searchSupermarketPrices } from "../services/supermarketPrice.service";

describe("admin supermarket prices", () => {
  let now = Date.now();
  beforeEach(() => {
    now += 60_001;
    jest.spyOn(Date, "now").mockReturnValue(now);
  });
  afterEach(() => jest.restoreAllMocks());

  it("keeps matches and alternatives distinct and only exposes HTTPS links", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(
      Response.json({
        items: [{
          query: "leche Pascual 1 L",
          offers: [
            { retailer: "Dia", name: "Pascual", price_eur: 1.29, match_type: "exact_ean",
              source_url: "https://www.dia.es/product" },
            { retailer: "Mercadona", name: "Hacendado", price_eur: 0.96, match_type: "substitute",
              eur_per_unit: 0.96, comparison_unit: "l", source_url: "javascript:alert(1)" },
            { retailer: "Carrefour", name: "Incomplete", price_eur: null },
          ],
        }],
      }),
    );

    const result = await searchSupermarketPrices("  leche Pascual 1 L  ");

    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toMatchObject({
      items: [{ query: "leche Pascual 1 L", quantity: 1 }],
      retailers: expect.arrayContaining(["Mercadona", "Carrefour", "Dia"]),
    });
    expect(result.offers).toHaveLength(2);
    expect(result.offers[0]).toMatchObject({
      match: "substitute", price: 0.96, unitPrice: 0.96, unit: "l", sourceUrl: null,
    });
    expect(result.offers[1]).toMatchObject({
      match: "exact", sourceUrl: "https://www.dia.es/product",
    });
  });

  it("returns an empty result and rejects searches over the shared quota", async () => {
    const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async () =>
      Response.json({ items: [{ query: "turrón", offers: [] }] }),
    );
    await expect(searchSupermarketPrices(" ")).rejects.toMatchObject({ httpCode: 400 });
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(searchSupermarketPrices("turrón")).resolves.toMatchObject({ offers: [] });
    }
    await expect(searchSupermarketPrices("turrón")).rejects.toMatchObject({ httpCode: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("matches batch results by query even if the provider reorders or omits items", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue(Response.json({
      items: [{ query: "leche", offers: [
        { retailer: "Dia", name: "Leche", price_eur: 1, match_type: "exact_ean" },
      ] }],
    }));
    await expect(compareSupermarketPrices(["turrón", "leche"])).resolves.toEqual([
      { query: "turrón", offers: [] },
      { query: "leche", offers: [expect.objectContaining({ price: 1 })] },
    ]);
  });

  it("reports upstream throttling and failures", async () => {
    jest.spyOn(global, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockRejectedValueOnce(new Error("network unavailable"));
    await expect(searchSupermarketPrices("turrón")).rejects.toMatchObject({ httpCode: 429 });
    await expect(searchSupermarketPrices("turrón")).rejects.toMatchObject({ httpCode: 502 });
  });
});
