import { pdfService } from "../services/pdf.service";

const attack = '"><script>alert(1)</script>';

describe("Exported recipe HTML", () => {
  const html = pdfService.generatePdfHtml({
    id: 1,
    title: attack,
    servings: 1,
    isPublic: false,
    user: { name: attack },
    imageUrl: `https://example.test/a.png${attack}`,
    description: "[pulsa](javascript:alert(1)) y [web](https://example.test/x)",
    instructions: "Paso",
    ingredients: [{ quantity: 1, unit: attack, ingredient: { name: attack, unit: "g" }, variant: { name: attack, isDefault: false } }],
    components: [{ name: attack, isOptional: false, options: [{ name: attack, quantity: 1, unit: attack, isDefault: true }] }],
  });

  it("never lets recipe text become markup", () => {
    expect(html).not.toContain("<script>");
  });

  it("keeps web links and drops the rest", () => {
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('<a href="https://example.test/x">web</a>');
  });
});
