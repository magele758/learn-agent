const base = process.env.READER_URL;
if (base === undefined || base === "") {
  console.error("READER_URL is required");
  process.exit(1);
}

const root = base.endsWith("/") ? base : `${base}/`;
const reasons: string[] = [];

function check(ok: boolean, reason: string): void {
  if (!ok) reasons.push(reason);
}

const home = await fetch(root);
const html = await home.text();
check(home.ok, `GET / status=${String(home.status)}`);
for (const needle of ['id="viewerContainer"', 'id="tab-rail"', "收成命题", "保存并提问"]) {
  check(html.includes(needle), `homepage missing ${needle}`);
}

const pdfResponse = await fetch(new URL("document.pdf", root));
const pdf = new Uint8Array(await pdfResponse.arrayBuffer());
const magic = new TextDecoder().decode(pdf.slice(0, 5));
check(pdfResponse.ok, `GET /document.pdf status=${String(pdfResponse.status)}`);
check(magic === "%PDF-", `pdf magic=${magic}`);
check(pdf.length > 1000, `pdf bytes=${String(pdf.length)}`);

const viewer = await fetch(new URL("vendor/web/pdf_viewer.css", root));
check(viewer.ok, `GET pdf_viewer.css status=${String(viewer.status)}`);
await viewer.arrayBuffer();

const highlightsResponse = await fetch(new URL("api/highlights", root));
const highlights: unknown = await highlightsResponse.json();
check(highlightsResponse.ok, `GET /api/highlights status=${String(highlightsResponse.status)}`);
check(Array.isArray(highlights), "highlights response is not an array");

const missing = await fetch(new URL("api/sidechats/missing-annotation/proposition", root), { method: "POST" });
check(missing.status === 404, `missing proposition status=${String(missing.status)}`);
await missing.text();

if (reasons.length > 0) {
  console.error(reasons.join("\n"));
  process.exit(1);
}

console.log("ok");
console.log(root);
