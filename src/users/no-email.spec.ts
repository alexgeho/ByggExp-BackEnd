import { isPlaceholderEmail, placeholderEmail } from "./no-email";

describe("employees without e-post (owner 21.12)", () => {
  it("makes unique placeholders that the mail service never mails", () => {
    const a = placeholderEmail();
    expect(a).not.toBe(placeholderEmail());
    expect(isPlaceholderEmail(a)).toBe(true);
    expect(isPlaceholderEmail(`Juri <${a}>`)).toBe(true);
    expect(isPlaceholderEmail("mg@agry.se")).toBe(false);
    expect(isPlaceholderEmail("")).toBe(false);
  });
});
