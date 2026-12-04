import { signupNames } from "./signup-names";

describe("signupNames (optional names at sign-up)", () => {
  it("keeps names the visitor typed", () => {
    expect(
      signupNames({
        email: "a@b.se",
        companyName: " Bygg AB ",
        userName: " Anna ",
      }),
    ).toEqual({ companyName: "Bygg AB", userName: "Anna" });
  });

  it("company from a firm domain, person from the address", () => {
    expect(signupNames({ email: "anna.svensson@byggab.se" })).toEqual({
      companyName: "Byggab",
      userName: "Anna Svensson",
    });
    expect(signupNames({ email: "alex@alexgeho.dev", companyName: "" })).toEqual(
      { companyName: "Alexgeho", userName: "Alex" },
    );
  });

  it("free mail: both from the address", () => {
    expect(signupNames({ email: "kalle_bygg@gmail.com" })).toEqual({
      companyName: "Kalle Bygg",
      userName: "Kalle Bygg",
    });
  });
});
