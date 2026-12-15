import { multilineText } from "./document-pdf";

describe("multilineText bold (owner 15.12)", () => {
  it("prints a closed <b>…</b> pair as bold, keeps line breaks", () => {
    expect(multilineText("<b>Koll på pengarna</b>\n• Offerter")).toBe(
      "<b>Koll på pengarna</b><br>• Offerter",
    );
  });
  it("keeps any other markup escaped", () => {
    expect(multilineText('<i>x</i> <b onclick="y">z</b> <b>open')).toBe(
      '&lt;i&gt;x&lt;/i&gt; &lt;b onclick=&quot;y&quot;&gt;z&lt;/b&gt; &lt;b&gt;open',
    );
  });
});
