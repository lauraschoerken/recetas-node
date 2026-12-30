import jwt from "jsonwebtoken";
import {
  DEFAULT_JWT_EXPIRES_IN,
  getJwtExpiresIn,
  signAuthToken,
  verifyAuthToken,
} from "../services/authToken";

describe("auth token lifetime", () => {
  const originalSecret = process.env.JWT_SECRET;
  const originalExpiry = process.env.JWT_EXPIRES_IN;

  beforeEach(() => {
    process.env.JWT_SECRET = "auth-token-test-secret";
    delete process.env.JWT_EXPIRES_IN;
  });

  afterAll(() => {
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;

    if (originalExpiry === undefined) delete process.env.JWT_EXPIRES_IN;
    else process.env.JWT_EXPIRES_IN = originalExpiry;
  });

  it("uses the documented development default when no override is set", () => {
    expect(getJwtExpiresIn()).toBe(DEFAULT_JWT_EXPIRES_IN);
  });

  it("signs new tokens with the configured expiration", () => {
    process.env.JWT_EXPIRES_IN = "90d";

    const decoded = jwt.decode(signAuthToken(42, "USER")) as jwt.JwtPayload;

    expect(decoded.exp).toBeDefined();
    expect(decoded.iat).toBeDefined();
    expect(decoded.exp! - decoded.iat!).toBe(90 * 24 * 60 * 60);
  });

  it("rejects expired tokens", () => {
    const expired = jwt.sign(
      { userId: 42, role: "USER" },
      process.env.JWT_SECRET!,
      { expiresIn: -1 },
    );

    expect(() => verifyAuthToken(expired)).toThrow(jwt.TokenExpiredError);
  });
});
