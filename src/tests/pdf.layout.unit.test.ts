import { getRecipeHeaderVerticalLayout } from "../services/pdf.service";

describe("recipe PDF header layout", () => {
  it("places metadata below a multi-line title", () => {
    const layout = getRecipeHeaderVerticalLayout(72, true);

    expect(layout.chipsTop).toBeGreaterThanOrEqual(layout.titleBottom + 14);
    expect(layout.imageTop).toBeGreaterThan(layout.chipsBottom);
  });

  it("keeps the compact position for a one-line title", () => {
    const layout = getRecipeHeaderVerticalLayout(30, false);

    expect(layout.chipsTop).toBe(84);
  });
});
