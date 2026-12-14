import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BatchImportError,
  MAX_BATCH_ITEMS,
  importBatchItems,
  parseArxivAtomXml,
  parseBatchInput,
  previewBatchImport,
  type ArxivMetadata,
  type BatchImportDeps,
  type BatchImportRequestItem,
} from "./batch-import.ts";
import {
  documentPath,
  importPdf,
  importPdfBuffer,
  listDocuments,
  loadDocument,
} from "./import-pdf.ts";
import { createLearningTopic, listLearningTopics } from "./learning-topics.ts";
import type { WebReadingDocument } from "./types.ts";

function buildPdfContent(content: string): Buffer {
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n")];
  const offsets = [0];
  let cursor = chunks[0].length;
  for (const object of objects) {
    offsets.push(cursor);
    const chunk = Buffer.from(object);
    chunks.push(chunk);
    cursor += chunk.length;
  }
  let xref = "xref\n0 6\n0000000000 65535 f \n";
  for (let index = 1; index <= 5; index += 1) {
    xref += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${cursor}\n%%EOF\n`;
  chunks.push(Buffer.from(xref));
  return Buffer.concat(chunks);
}

function buildPdfBytes(text: string): Uint8Array {
  const content = `BT\n/F1 12 Tf\n72 720 Td\n(${text}) Tj\nET\n`;
  return new Uint8Array(buildPdfContent(content));
}

function batchError(status: number) {
  return (error: unknown) =>
    error instanceof BatchImportError && error.status === status && error.message.trim().length > 0;
}

function hasChinese(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function uploadDirs(dir: string): Promise<string[]> {
  try {
    return (await readdir(path.join(dir, "data", "reading", "uploads"))).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function writeWebDoc(dir: string, doc: WebReadingDocument): Promise<void> {
  const file = documentPath(dir, doc.id);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
}

function createOfflineWebImporter(
  calls: Array<{ url: string; selectedUrls: string[] }>,
  options?: { delayMs?: number; onStart?: () => void; onEnd?: () => void },
): NonNullable<BatchImportDeps["importWeb"]> {
  return async (targetDir, url, selectedUrls) => {
    options?.onStart?.();
    try {
      calls.push({ url, selectedUrls: [...selectedUrls] });
      if (options?.delayMs) await delay(options.delayMs);
      const anchor = selectedUrls[0] ?? url;
      const id = `web-${createHash("sha256").update(anchor).digest("hex").slice(0, 12)}`;
      const title = `Mock Web ${id}`;
      const doc: WebReadingDocument = {
        kind: "web",
        id,
        title,
        sourceUrl: url,
        importedAt: new Date().toISOString(),
        pages: selectedUrls.map((chapterUrl, index) => ({
          page: index + 1,
          text: `Content for ${chapterUrl}`,
          title: `Chapter ${index + 1}`,
          url: chapterUrl,
          path: [],
          order: index,
          blocks: [{ kind: "paragraph", text: `Content for ${chapterUrl}` }],
        })),
      };
      await writeWebDoc(targetDir, doc);
      return {
        document: {
          id: doc.id,
          title: doc.title,
          kind: "web",
          sourceUrl: doc.sourceUrl,
          pages: doc.pages,
        },
        alreadyImported: false,
        failures: [],
      };
    } finally {
      options?.onEnd?.();
    }
  };
}

async function testImportPdfMetadata(root: string): Promise<void> {
  const dir = path.join(root, "pdf-meta");
  await mkdir(dir, { recursive: true });

  // Backwards compatibility without metadata
  const plainPath = path.join(dir, "plain-note.pdf");
  await writeFile(plainPath, buildPdfBytes("Backwards compatible plain PDF."));
  const plain = await importPdf(dir, plainPath);
  assert.ok(plain.id.startsWith("doc-"));
  assert.equal(plain.title, "plain-note");
  assert.equal(plain.sourceUrl, undefined);
  assert.equal(plain.summary, undefined);
  assert.ok(plain.pages[0]?.text.includes("Backwards compatible plain PDF."));

  const loadedPlain = await loadDocument(dir, plain.id);
  assert.ok(loadedPlain.kind !== "web" && loadedPlain.kind !== "markdown");
  assert.equal(loadedPlain.title, "plain-note");
  assert.equal(loadedPlain.sourceUrl, undefined);
  assert.equal(loadedPlain.summary, undefined);

  // Import with optional metadata (title, sourceUrl, summary)
  const paperPath = path.join(dir, "1706.03762.pdf");
  await writeFile(paperPath, buildPdfBytes("Self attention replaces recurrence cleanly."));
  const paper = await importPdf(dir, paperPath, {
    title: "Attention Is All You Need",
    sourceUrl: "https://arxiv.org/abs/1706.03762",
    summary: "Introduces the Transformer architecture based solely on attention.",
  });
  assert.equal(paper.title, "Attention Is All You Need");
  assert.equal(paper.sourceUrl, "https://arxiv.org/abs/1706.03762");
  assert.equal(paper.summary, "Introduces the Transformer architecture based solely on attention.");

  const loadedPaper = await loadDocument(dir, paper.id);
  assert.ok(loadedPaper.kind !== "web" && loadedPaper.kind !== "markdown");
  assert.equal(loadedPaper.title, "Attention Is All You Need");
  assert.equal(loadedPaper.sourceUrl, "https://arxiv.org/abs/1706.03762");
  assert.equal(
    loadedPaper.summary,
    "Introduces the Transformer architecture based solely on attention.",
  );

  const listed = await listDocuments(dir);
  assert.equal(listed.length, 2);
  const listedPlain = listed.find((item) => item.id === plain.id);
  const listedPaper = listed.find((item) => item.id === paper.id);
  assert.ok(listedPlain);
  assert.equal(listedPlain.sourceUrl, undefined);
  assert.ok(listedPaper);
  assert.equal(listedPaper.title, "Attention Is All You Need");
  assert.equal(listedPaper.sourceUrl, "https://arxiv.org/abs/1706.03762");

  // loadDocument validates optional string sourceUrl and summary
  const corruptDir = path.join(root, "pdf-meta-corrupt");
  const badUrlId = "doc-badsourceurl";
  const badUrlFile = documentPath(corruptDir, badUrlId);
  await mkdir(path.dirname(badUrlFile), { recursive: true });
  await writeFile(
    badUrlFile,
    JSON.stringify({
      id: badUrlId,
      title: "Bad URL",
      sourcePath: paperPath,
      sourceUrl: 12345,
      importedAt: "2026-01-01T00:00:00.000Z",
      pages: [{ page: 1, text: "hello" }],
    }),
    "utf8",
  );
  await assert.rejects(loadDocument(corruptDir, badUrlId));

  const badSummaryId = "doc-badsummary";
  await writeFile(
    documentPath(corruptDir, badSummaryId),
    JSON.stringify({
      id: badSummaryId,
      title: "Bad Summary",
      sourcePath: paperPath,
      summary: ["not-a-string"],
      importedAt: "2026-01-01T00:00:00.000Z",
      pages: [{ page: 1, text: "hello" }],
    }),
    "utf8",
  );
  await assert.rejects(loadDocument(corruptDir, badSummaryId));
}

async function testImportPdfBuffer(root: string): Promise<void> {
  const dir = path.join(root, "pdf-buffer");
  await mkdir(dir, { recursive: true });

  const originalBytes = buildPdfBytes("Buffer import test document.");
  const first = await importPdfBuffer(dir, new Uint8Array(originalBytes), {
    filename: "buffer-paper.pdf",
    title: "Buffer Paper",
    sourceUrl: "https://arxiv.org/abs/2401.12345",
    summary: "Imported directly from raw PDF bytes.",
  });
  assert.equal(first.alreadyImported, false);
  assert.ok(first.document.id.startsWith("doc-"));
  assert.equal(first.document.title, "Buffer Paper");
  assert.equal(first.document.sourceUrl, "https://arxiv.org/abs/2401.12345");
  assert.equal(first.document.summary, "Imported directly from raw PDF bytes.");
  assert.ok(first.document.pages[0]?.text.includes("Buffer import test document."));
  assert.equal((await uploadDirs(dir)).length, 1);

  const loaded = await loadDocument(dir, first.document.id);
  assert.ok(loaded.kind !== "web" && loaded.kind !== "markdown");
  assert.equal(loaded.sourceUrl, "https://arxiv.org/abs/2401.12345");
  assert.equal(loaded.summary, "Imported directly from raw PDF bytes.");

  // Hash deduplication on identical bytes + cleanup of duplicate upload dir
  const duplicate = await importPdfBuffer(dir, new Uint8Array(originalBytes), {
    filename: "duplicate-copy.pdf",
    title: "Should Keep Original",
    sourceUrl: "https://example.org/duplicate.pdf",
  });
  assert.equal(duplicate.alreadyImported, true);
  assert.equal(duplicate.document.id, first.document.id);
  assert.equal((await uploadDirs(dir)).length, 1);
  const storedRaw = await readFile(first.document.sourcePath);
  assert.equal(storedRaw.subarray(0, 5).toString("ascii"), "%PDF-");

  // Reject invalid %PDF- header
  await assert.rejects(
    importPdfBuffer(dir, new TextEncoder().encode("<html>not a pdf</html>"), {
      filename: "fake.pdf",
    }),
  );
  assert.equal((await uploadDirs(dir)).length, 1);

  // Reject > 32 MiB payload (with valid %PDF- prefix so size check triggers)
  {
    const oversized = new Uint8Array(32 * 1024 * 1024 + 1);
    oversized.set(Buffer.from("%PDF-1.4\n"), 0);
    await assert.rejects(
      importPdfBuffer(dir, oversized, { filename: "too-large.pdf" }),
    );
  }
  assert.equal((await uploadDirs(dir)).length, 1);

  // Sanitize dangerous path traversal filename
  const sanitized = await importPdfBuffer(dir, buildPdfBytes("Safe filename verification."), {
    filename: "../evil/name.pdf",
  });
  assert.equal(sanitized.alreadyImported, false);
  const uploadsRoot = path.resolve(dir, "data", "reading", "uploads");
  const resolvedSource = path.resolve(sanitized.document.sourcePath);
  const relative = path.relative(uploadsRoot, resolvedSource);
  assert.ok(!relative.startsWith("..") && !path.isAbsolute(relative));
  const baseName = path.basename(resolvedSource);
  assert.ok(!baseName.includes(".."));
  assert.ok(baseName.toLowerCase().endsWith(".pdf"));
  const sanitizedRaw = await readFile(resolvedSource);
  assert.equal(sanitizedRaw.subarray(0, 5).toString("ascii"), "%PDF-");
  assert.equal((await uploadDirs(dir)).length, 2);
}

function testParseBatchInput(): void {
  assert.equal(MAX_BATCH_ITEMS, 20);

  // Mixed formats, separators, list prefixes, and Markdown links
  const mixedInput = [
    "1. 2401.12345",
    "2) arXiv:2305.10601, hep-th/9905111",
    "- [Attention Paper](https://arxiv.org/abs/1706.03762)",
    "* https://arxiv.org/pdf/2005.14165.pdf; https://arxiv.org/html/2402.01234",
    "[1] https://ar5iv.labs.arxiv.org/html/2303.08774，https://example.org/files/survey.pdf https://docs.example.org/guide/intro",
  ].join("\n");

  const mixed = parseBatchInput(mixedInput);
  assert.equal(mixed.invalid.length, 0);
  assert.equal(mixed.entries.length, 9);

  assert.equal(mixed.entries[0].kind, "arxiv-pdf");
  assert.equal(mixed.entries[0].arxivId, "2401.12345");
  assert.equal(mixed.entries[0].url, "https://arxiv.org/pdf/2401.12345.pdf");

  assert.equal(mixed.entries[1].kind, "arxiv-pdf");
  assert.equal(mixed.entries[1].arxivId, "2305.10601");
  assert.equal(mixed.entries[1].url, "https://arxiv.org/pdf/2305.10601.pdf");

  assert.equal(mixed.entries[2].kind, "arxiv-pdf");
  assert.equal(mixed.entries[2].arxivId, "hep-th/9905111");
  assert.equal(mixed.entries[2].url, "https://arxiv.org/pdf/hep-th/9905111.pdf");

  assert.equal(mixed.entries[3].kind, "arxiv-pdf");
  assert.equal(mixed.entries[3].arxivId, "1706.03762");
  assert.equal(mixed.entries[3].url, "https://arxiv.org/pdf/1706.03762.pdf");

  assert.equal(mixed.entries[4].kind, "arxiv-pdf");
  assert.equal(mixed.entries[4].arxivId, "2005.14165");
  assert.equal(mixed.entries[4].url, "https://arxiv.org/pdf/2005.14165.pdf");

  assert.equal(mixed.entries[5].kind, "arxiv-html");
  assert.equal(mixed.entries[5].arxivId, "2402.01234");
  assert.equal(mixed.entries[5].url, "https://arxiv.org/html/2402.01234");

  assert.equal(mixed.entries[6].kind, "arxiv-html");
  assert.equal(mixed.entries[6].arxivId, "2303.08774");
  assert.equal(mixed.entries[6].url, "https://arxiv.org/html/2303.08774");

  assert.equal(mixed.entries[7].kind, "remote-pdf");
  assert.equal(mixed.entries[7].arxivId, undefined);
  assert.equal(mixed.entries[7].url, "https://example.org/files/survey.pdf");

  assert.equal(mixed.entries[8].kind, "web-page");
  assert.equal(mixed.entries[8].arxivId, undefined);
  assert.equal(mixed.entries[8].url, "https://docs.example.org/guide/intro");

  // Versioned arXiv ID + extensionless /pdf/<id>
  const versioned = parseBatchInput("2401.12345v2\nhttps://arxiv.org/pdf/2005.14165");
  assert.equal(versioned.invalid.length, 0);
  assert.equal(versioned.entries.length, 2);
  assert.equal(versioned.entries[0].kind, "arxiv-pdf");
  assert.match(versioned.entries[0].arxivId ?? "", /^2401\.12345(?:v2)?$/);
  assert.equal(
    versioned.entries[0].url,
    `https://arxiv.org/pdf/${versioned.entries[0].arxivId}.pdf`,
  );
  assert.equal(versioned.entries[1].kind, "arxiv-pdf");
  assert.equal(versioned.entries[1].arxivId, "2005.14165");
  assert.equal(versioned.entries[1].url, "https://arxiv.org/pdf/2005.14165.pdf");

  // Deduplication by canonicalKey preserving original order
  const dedup = parseBatchInput(
    [
      "https://docs.example.org/guide/intro",
      "2401.12345",
      "https://arxiv.org/abs/2401.12345",
      "https://arxiv.org/pdf/2401.12345.pdf",
      "arXiv:2401.12345",
      "https://example.org/files/survey.pdf",
      "https://docs.example.org/guide/intro",
      "https://example.org/files/survey.pdf",
    ].join("\n"),
  );
  assert.equal(dedup.invalid.length, 0);
  assert.equal(dedup.entries.length, 3);
  assert.deepEqual(
    dedup.entries.map((entry) => entry.kind),
    ["web-page", "arxiv-pdf", "remote-pdf"],
  );
  assert.deepEqual(
    dedup.entries.map((entry) => entry.url),
    [
      "https://docs.example.org/guide/intro",
      "https://arxiv.org/pdf/2401.12345.pdf",
      "https://example.org/files/survey.pdf",
    ],
  );
  assert.equal(new Set(dedup.entries.map((entry) => entry.canonicalKey)).size, 3);

  // Private, localhost, file://, and garbage inputs are blocked with Chinese reasons
  const blockedInputs = [
    "http://localhost:3000/a.pdf",
    "http://127.0.0.1/secret.pdf",
    "http://[::1]/a.pdf",
    "http://10.0.0.1/internal.pdf",
    "http://192.168.1.1/a.pdf",
    "file:///etc/passwd",
    "not-a-url",
  ];
  const blocked = parseBatchInput(blockedInputs.join("\n"));
  assert.equal(blocked.entries.length, 0);
  assert.equal(blocked.invalid.length, blockedInputs.length);
  for (const expectedRaw of blockedInputs) {
    const matched = blocked.invalid.find((item) => item.raw === expectedRaw);
    assert.ok(matched, `expected invalid entry for ${expectedRaw}`);
    assert.ok(matched.reason.trim().length > 0 && hasChinese(matched.reason));
  }

  // Overflow beyond MAX_BATCH_ITEMS (23 unique IDs + 1 duplicate -> 20 entries, 3 invalid)
  const manyIds = Array.from(
    { length: 23 },
    (_, index) => `2401.${String(index + 1).padStart(5, "0")}`,
  );
  const overflow = parseBatchInput([manyIds[0], manyIds[0], ...manyIds.slice(1)].join("\n"));
  assert.equal(overflow.entries.length, MAX_BATCH_ITEMS);
  assert.equal(overflow.invalid.length, 3);
  assert.equal(overflow.entries[0].arxivId, "2401.00001");
  assert.equal(overflow.entries[MAX_BATCH_ITEMS - 1].arxivId, "2401.00020");
  assert.deepEqual(
    overflow.invalid.map((item) => item.raw),
    ["2401.00021", "2401.00022", "2401.00023"],
  );
  for (const item of overflow.invalid) {
    assert.ok(item.reason.trim().length > 0 && hasChinese(item.reason));
  }
}

function testParseArxivAtomXml(): void {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>ArXiv Query</title>
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <updated>2023-08-02T00:00:00Z</updated>
    <published>2017-06-12T17:57:34Z</published>
    <title>Attention Is All
      You Need &amp; Beyond</title>
    <summary>  The dominant sequence
      transduction &lt;models&gt; &amp; transformers.  </summary>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
    <link href="http://arxiv.org/abs/1706.03762v7" rel="alternate" type="text/html"/>
    <link title="pdf" href="http://arxiv.org/pdf/1706.03762v7" rel="related" type="application/pdf"/>
  </entry>
  <entry>
    <id>http://arxiv.org/api/errors#incorrect_id_format_for_badid</id>
    <title>Error</title>
    <summary>incorrect id format for badid</summary>
    <author><name>arXiv api core</name></author>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/hep-th/9905111v3</id>
    <published>1999-05-15T00:00:00Z</published>
    <title>Large N Field Theories,
      String Theory &amp; Gravity</title>
    <summary>Review of AdS/CFT &quot;duality&quot;.</summary>
    <author><name>Ofer Aharony</name></author>
  </entry>
</feed>`;

  const parsed = parseArxivAtomXml(xml);
  assert.equal(parsed.length, 2);

  const [modern, legacy] = parsed;
  assert.match(modern.arxivId, /^1706\.03762(?:v7)?$/);
  assert.equal(modern.title, "Attention Is All You Need & Beyond");
  assert.deepEqual(modern.authors, ["Ashish Vaswani", "Noam Shazeer"]);
  assert.ok(modern.published.startsWith("2017-06-12"));
  assert.equal(modern.summary, "The dominant sequence transduction <models> & transformers.");
  assert.ok(modern.pdfUrl.startsWith("https://arxiv.org/pdf/1706.03762"));
  assert.ok(modern.absUrl.startsWith("https://arxiv.org/abs/1706.03762"));
  assert.ok(modern.htmlUrl.startsWith("https://arxiv.org/html/1706.03762"));

  assert.match(legacy.arxivId, /^hep-th\/9905111(?:v3)?$/);
  assert.equal(legacy.title, "Large N Field Theories, String Theory & Gravity");
  assert.deepEqual(legacy.authors, ["Ofer Aharony"]);
  assert.ok(legacy.published.startsWith("1999-05-15"));
  assert.equal(legacy.summary, 'Review of AdS/CFT "duality".');
  assert.ok(legacy.pdfUrl.startsWith("https://arxiv.org/pdf/hep-th/9905111"));
  assert.ok(legacy.absUrl.startsWith("https://arxiv.org/abs/hep-th/9905111"));
  assert.ok(legacy.htmlUrl.startsWith("https://arxiv.org/html/hep-th/9905111"));

  assert.deepEqual(parseArxivAtomXml(`<feed xmlns="http://www.w3.org/2005/Atom"></feed>`), []);
}

async function testPreviewBatchImport(root: string): Promise<void> {
  const dir = path.join(root, "preview");
  await mkdir(dir, { recursive: true });

  const failIfCalled: NonNullable<BatchImportDeps["fetchArxivMetadata"]> = async () => {
    throw new Error("fetchArxivMetadata must not be called");
  };

  // Blank/whitespace input throws BatchImportError(400)
  await assert.rejects(previewBatchImport(dir, "", { fetchArxivMetadata: failIfCalled }), batchError(400));
  await assert.rejects(
    previewBatchImport(dir, "   \n\t  ", { fetchArxivMetadata: failIfCalled }),
    batchError(400),
  );

  // Web & remote PDF only: must NOT call fetchArxivMetadata
  let metadataCalls = 0;
  const nonArxiv = await previewBatchImport(
    dir,
    "https://example.org/files/survey.pdf\nhttps://docs.example.org/guide/intro",
    {
      fetchArxivMetadata: async () => {
        metadataCalls += 1;
        return new Map();
      },
    },
  );
  assert.equal(metadataCalls, 0);
  assert.equal(nonArxiv.maxItems, MAX_BATCH_ITEMS);
  assert.equal(nonArxiv.invalid.length, 0);
  assert.equal(nonArxiv.items.length, 2);
  assert.equal(nonArxiv.items[0].kind, "remote-pdf");
  assert.equal(nonArxiv.items[1].kind, "web-page");
  assert.ok(nonArxiv.items[0].title.trim().length > 0);
  assert.ok(nonArxiv.items[1].title.trim().length > 0);

  // Seed already-imported arXiv PDF and already-imported web doc
  const existingPdf = await importPdfBuffer(dir, buildPdfBytes("Already imported attention paper."), {
    filename: "1706.03762.pdf",
    title: "Attention Is All You Need",
    sourceUrl: "https://arxiv.org/abs/1706.03762",
  });
  const existingWebDoc: WebReadingDocument = {
    kind: "web",
    id: "web-existing-guide",
    title: "Existing Guide",
    sourceUrl: "https://docs.example.org/guide/intro",
    importedAt: "2026-01-01T00:00:00.000Z",
    pages: [
      {
        page: 1,
        text: "Existing guide intro.",
        title: "Intro",
        url: "https://docs.example.org/guide/intro",
        path: [],
        order: 0,
        blocks: [{ kind: "paragraph", text: "Existing guide intro." }],
      },
    ],
  };
  await writeWebDoc(dir, existingWebDoc);

  // Preview mixed batch with arXiv metadata enrichment & alreadyImported detection
  const queriedIds: string[] = [];
  const metaMap = new Map<string, ArxivMetadata>([
    [
      "1706.03762",
      {
        arxivId: "1706.03762",
        title: "Attention Is All You Need",
        authors: ["Ashish Vaswani", "Noam Shazeer"],
        published: "2017-06-12T17:57:34Z",
        summary: "Transformer sequence transduction model.",
        pdfUrl: "https://arxiv.org/pdf/1706.03762.pdf",
        absUrl: "https://arxiv.org/abs/1706.03762",
        htmlUrl: "https://arxiv.org/html/1706.03762",
      },
    ],
    [
      "2402.01234",
      {
        arxivId: "2402.01234",
        title: "Scaling Reasoning Agents",
        authors: ["Alice Researcher"],
        published: "2024-02-02T10:00:00Z",
        summary: "Evaluates structured reasoning traces.",
        pdfUrl: "https://arxiv.org/pdf/2402.01234.pdf",
        absUrl: "https://arxiv.org/abs/2402.01234",
        htmlUrl: "https://arxiv.org/html/2402.01234",
      },
    ],
  ]);

  const preview = await previewBatchImport(
    dir,
    [
      "1706.03762",
      "https://arxiv.org/html/2402.01234",
      "https://docs.example.org/guide/intro",
      "http://127.0.0.1/blocked.pdf",
    ].join("\n"),
    {
      fetchArxivMetadata: async (ids) => {
        queriedIds.push(...ids);
        return metaMap;
      },
    },
  );
  assert.deepEqual(queriedIds, ["1706.03762", "2402.01234"]);
  assert.equal(preview.invalid.length, 1);
  assert.equal(preview.invalid[0].raw, "http://127.0.0.1/blocked.pdf");
  assert.equal(preview.items.length, 3);

  const [itemArxivPdf, itemArxivHtml, itemWeb] = preview.items;
  assert.equal(itemArxivPdf.kind, "arxiv-pdf");
  assert.equal(itemArxivPdf.title, "Attention Is All You Need");
  assert.deepEqual(itemArxivPdf.authors, ["Ashish Vaswani", "Noam Shazeer"]);
  assert.ok(itemArxivPdf.published?.startsWith("2017-06-12"));
  assert.equal(itemArxivPdf.summary, "Transformer sequence transduction model.");
  assert.equal(itemArxivPdf.pdfUrl, "https://arxiv.org/pdf/1706.03762.pdf");
  assert.equal(itemArxivPdf.absUrl, "https://arxiv.org/abs/1706.03762");
  assert.equal(itemArxivPdf.htmlUrl, "https://arxiv.org/html/1706.03762");
  assert.equal(itemArxivPdf.alreadyImported, true);
  assert.equal(itemArxivPdf.existingDocumentId, existingPdf.document.id);

  assert.equal(itemArxivHtml.kind, "arxiv-html");
  assert.equal(itemArxivHtml.title, "Scaling Reasoning Agents");
  assert.deepEqual(itemArxivHtml.authors, ["Alice Researcher"]);
  assert.ok(itemArxivHtml.published?.startsWith("2024-02-02"));
  assert.equal(itemArxivHtml.summary, "Evaluates structured reasoning traces.");
  assert.equal(itemArxivHtml.pdfUrl, "https://arxiv.org/pdf/2402.01234.pdf");
  assert.equal(itemArxivHtml.absUrl, "https://arxiv.org/abs/2402.01234");
  assert.equal(itemArxivHtml.htmlUrl, "https://arxiv.org/html/2402.01234");
  assert.ok(!itemArxivHtml.alreadyImported);
  assert.equal(itemArxivHtml.existingDocumentId, undefined);

  assert.equal(itemWeb.kind, "web-page");
  assert.equal(itemWeb.alreadyImported, true);
  assert.equal(itemWeb.existingDocumentId, existingWebDoc.id);

  // Graceful degradation when fetchArxivMetadata throws
  const degraded = await previewBatchImport(dir, "2405.99999", {
    fetchArxivMetadata: async () => {
      throw new Error("arXiv upstream 503");
    },
  });
  assert.equal(degraded.items.length, 1);
  assert.equal(degraded.items[0].arxivId, "2405.99999");
  assert.ok(degraded.items[0].title.trim().length > 0);
  assert.ok((degraded.items[0].warning ?? "").trim().length > 0);

  // Graceful degradation when fetchArxivMetadata returns empty Map
  const emptyMeta = await previewBatchImport(dir, "2405.88888", {
    fetchArxivMetadata: async () => new Map(),
  });
  assert.equal(emptyMeta.items.length, 1);
  assert.equal(emptyMeta.items[0].arxivId, "2405.88888");
  assert.ok(emptyMeta.items[0].title.trim().length > 0);
}

async function testImportBatchItems(root: string): Promise<void> {
  const dir = path.join(root, "import-mixed");
  await mkdir(dir, { recursive: true });

  const forbiddenDeps: BatchImportDeps = {
    fetchArxivMetadata: async () => {
      throw new Error("unexpected fetchArxivMetadata");
    },
    fetchPdfBytes: async () => {
      throw new Error("unexpected fetchPdfBytes");
    },
    previewWeb: async () => {
      throw new Error("unexpected previewWeb");
    },
    importWeb: async () => {
      throw new Error("unexpected importWeb");
    },
  };

  // Reject empty array and > MAX_BATCH_ITEMS with BatchImportError(400)
  await assert.rejects(importBatchItems(dir, [], undefined, forbiddenDeps), batchError(400));
  const tooMany: BatchImportRequestItem[] = Array.from(
    { length: MAX_BATCH_ITEMS + 1 },
    (_, index) => ({
      url: `https://arxiv.org/pdf/2401.${String(index + 1).padStart(5, "0")}.pdf`,
      kind: "arxiv-pdf",
      arxivId: `2401.${String(index + 1).padStart(5, "0")}`,
    }),
  );
  await assert.rejects(importBatchItems(dir, tooMany, undefined, forbiddenDeps), batchError(400));

  // Mixed batch with partial failure, concurrency cap <= 3, and single-chapter web selection
  const graphPdfBytes = buildPdfBytes("Graph reasoning benchmark evaluation.");
  const importWebCalls: Array<{ url: string; selectedUrls: string[] }> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const trackStart = () => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
  };
  const trackEnd = () => {
    inFlight -= 1;
  };

  const mixedDeps: BatchImportDeps = {
    fetchPdfBytes: async (url) => {
      trackStart();
      try {
        await delay(15);
        if (url === "https://example.org/broken.pdf") {
          throw new Error("HTTP 404 Not Found");
        }
        return {
          url,
          bytes: new Uint8Array(graphPdfBytes),
          filename: "2401.12345.pdf",
        };
      } finally {
        trackEnd();
      }
    },
    previewWeb: async (url) => {
      if (url === "https://arxiv.org/html/2402.01234") {
        // Entry URL absent from chapters -> must select [chapters[0].url] only
        return {
          title: "HTML Paper",
          url,
          chapters: [
            { title: "Main Paper", url: "https://arxiv.org/html/2402.01234v1" },
            { title: "Appendix", url: "https://arxiv.org/html/2402.01234v1/appendix" },
          ],
        };
      }
      // Entry URL present among multiple chapters -> must select [entryUrl] only
      return {
        title: "Docs Book",
        url,
        chapters: [
          { title: "Chapter 1", url: "https://docs.example.org/book/chapter-1" },
          { title: "Chapter 2", url: "https://docs.example.org/book/chapter-2" },
          { title: "Chapter 3", url: "https://docs.example.org/book/chapter-3" },
        ],
      };
    },
    importWeb: createOfflineWebImporter(importWebCalls, {
      delayMs: 10,
      onStart: trackStart,
      onEnd: trackEnd,
    }),
  };

  const mixedItems: BatchImportRequestItem[] = [
    {
      url: "https://arxiv.org/pdf/2401.12345.pdf",
      kind: "arxiv-pdf",
      arxivId: "2401.12345",
      title: "Graph Reasoning",
      summary: "A paper on graph reasoning.",
      sourceUrl: "https://arxiv.org/abs/2401.12345",
    },
    {
      url: "https://example.org/broken.pdf",
      kind: "remote-pdf",
      title: "Broken PDF",
    },
    {
      url: "https://arxiv.org/html/2402.01234",
      kind: "arxiv-html",
      arxivId: "2402.01234",
      title: "HTML Paper",
    },
    {
      url: "https://docs.example.org/book/chapter-2",
      kind: "web-page",
      title: "Chapter 2",
    },
  ];

  const mixedResult = await importBatchItems(dir, mixedItems, undefined, mixedDeps);
  assert.ok(maxInFlight <= 3, `expected max concurrency <= 3, got ${maxInFlight}`);
  assert.equal(mixedResult.succeededCount, 3);
  assert.equal(mixedResult.failedCount, 1);
  assert.equal(mixedResult.results.length, 4);
  assert.deepEqual(
    mixedResult.results.map((item) => item.url),
    mixedItems.map((item) => item.url),
  );

  // Item 0: arxiv-pdf succeeded with metadata preserved
  const r0 = mixedResult.results[0];
  assert.equal(r0.ok, true);
  assert.equal(r0.kind, "arxiv-pdf");
  assert.equal(r0.arxivId, "2401.12345");
  assert.ok(r0.document);
  assert.equal(r0.document.title, "Graph Reasoning");
  assert.equal(r0.document.sourceUrl, "https://arxiv.org/abs/2401.12345");
  assert.equal(r0.document.pageCount, 1);
  const savedPdf = await loadDocument(dir, r0.document.id);
  assert.ok(savedPdf.kind !== "web" && savedPdf.kind !== "markdown");
  assert.equal(savedPdf.title, "Graph Reasoning");
  assert.equal(savedPdf.sourceUrl, "https://arxiv.org/abs/2401.12345");
  assert.equal(savedPdf.summary, "A paper on graph reasoning.");

  // Item 1: remote-pdf failed without aborting the rest
  const r1 = mixedResult.results[1];
  assert.equal(r1.ok, false);
  assert.equal(r1.kind, "remote-pdf");
  assert.ok((r1.error ?? "").trim().length > 0);
  assert.equal(r1.document, undefined);

  // Items 2 & 3: web imports selected strictly 1 chapter each
  const r2 = mixedResult.results[2];
  const r3 = mixedResult.results[3];
  assert.equal(r2.ok, true);
  assert.ok(r2.document);
  assert.equal(r2.document.kind, "web");
  assert.equal(r3.ok, true);
  assert.ok(r3.document);
  assert.equal(r3.document.kind, "web");

  assert.equal(mixedResult.importedDocumentIds.length, 3);
  assert.deepEqual(
    new Set(mixedResult.importedDocumentIds),
    new Set([r0.document.id, r2.document.id, r3.document.id]),
  );

  const arxivHtmlCall = importWebCalls.find((call) => call.url === "https://arxiv.org/html/2402.01234");
  const webPageCall = importWebCalls.find((call) => call.url === "https://docs.example.org/book/chapter-2");
  assert.ok(arxivHtmlCall);
  assert.deepEqual(arxivHtmlCall.selectedUrls, ["https://arxiv.org/html/2402.01234v1"]);
  assert.ok(webPageCall);
  assert.deepEqual(webPageCall.selectedUrls, ["https://docs.example.org/book/chapter-2"]);

  // Re-importing identical PDF bytes deduplicates by hash without extra upload dir
  const uploadsBeforeDedup = await uploadDirs(dir);
  const dedupResult = await importBatchItems(
    dir,
    [
      {
        url: "https://example.org/mirror-graph.pdf",
        kind: "remote-pdf",
        title: "Mirror Copy",
      },
    ],
    undefined,
    {
      fetchPdfBytes: async (url) => ({
        url,
        bytes: new Uint8Array(graphPdfBytes),
        filename: "mirror.pdf",
      }),
    },
  );
  assert.equal(dedupResult.succeededCount, 1);
  assert.equal(dedupResult.failedCount, 0);
  assert.equal(dedupResult.results[0].ok, true);
  assert.equal(dedupResult.results[0].alreadyImported, true);
  assert.equal(dedupResult.results[0].document?.id, r0.document.id);
  assert.equal((await uploadDirs(dir)).length, uploadsBeforeDedup.length);

  // options.newTopic (with stageTitle and without stageTitle)
  const newTopicDir = path.join(root, "import-new-topic");
  await mkdir(newTopicDir, { recursive: true });
  const topicWebCalls: Array<{ url: string; selectedUrls: string[] }> = [];
  const topicDeps: BatchImportDeps = {
    fetchPdfBytes: async (url) => ({
      url,
      bytes: buildPdfBytes(`Topic PDF for ${url}`),
      filename: "topic-paper.pdf",
    }),
    previewWeb: async (url) => ({
      title: "Topic Web",
      url,
      chapters: [{ title: "Overview", url }],
    }),
    importWeb: createOfflineWebImporter(topicWebCalls),
  };

  const withStage = await importBatchItems(
    newTopicDir,
    [
      {
        url: "https://arxiv.org/pdf/2403.11111.pdf",
        kind: "arxiv-pdf",
        arxivId: "2403.11111",
        title: "Core Paper One",
      },
      {
        url: "https://docs.example.org/transformers/overview",
        kind: "web-page",
        title: "Transformer Overview",
      },
    ],
    {
      newTopic: {
        title: "Transformer Research",
        goal: "Understand modern attention architectures",
        terms: ["attention", "transformer"],
      },
      stageTitle: "Core Papers",
    },
    topicDeps,
  );
  assert.equal(withStage.succeededCount, 2);
  assert.equal(withStage.importedDocumentIds.length, 2);
  assert.ok(withStage.topic);
  assert.equal(withStage.topic.title, "Transformer Research");
  assert.equal(withStage.topic.goal, "Understand modern attention architectures");
  for (const docId of withStage.importedDocumentIds) {
    assert.ok(withStage.topic.documentIds.includes(docId));
  }
  if (withStage.topic.stages.length > 0) {
    const stage = withStage.topic.stages.find((entry) => entry.title === "Core Papers");
    assert.ok(stage);
    for (const docId of withStage.importedDocumentIds) {
      assert.ok(stage.documentIds.includes(docId));
    }
  }
  const persistedTopics = await listLearningTopics(newTopicDir);
  const foundCreated = persistedTopics.find((topic) => topic.id === withStage.topic?.id);
  assert.ok(foundCreated);
  for (const docId of withStage.importedDocumentIds) {
    assert.ok(foundCreated.documentIds.includes(docId));
  }

  // options.newTopic without stageTitle
  const withoutStage = await importBatchItems(
    newTopicDir,
    [
      {
        url: "https://arxiv.org/pdf/2403.22222.pdf",
        kind: "arxiv-pdf",
        arxivId: "2403.22222",
        title: "Standalone Paper",
      },
    ],
    {
      newTopic: { title: "Quick Notes" },
    },
    topicDeps,
  );
  assert.ok(withoutStage.topic);
  assert.equal(withoutStage.topic.title, "Quick Notes");
  assert.equal(withoutStage.topic.goal, "Quick Notes");
  for (const docId of withoutStage.importedDocumentIds) {
    assert.ok(withoutStage.topic.documentIds.includes(docId));
  }

  // options.topicId attaching to an existing LearningTopic (without and with stageTitle)
  const attachDir = path.join(root, "import-attach-topic");
  await mkdir(attachDir, { recursive: true });
  const seedDoc = await importPdfBuffer(attachDir, buildPdfBytes("Initial seed reading."), {
    filename: "seed.pdf",
    title: "Seed Reading",
  });
  const existingTopic = await createLearningTopic(attachDir, {
    title: "Systems Reading",
    goal: "Study distributed systems",
    documentIds: [seedDoc.document.id],
  });

  const attachPlain = await importBatchItems(
    attachDir,
    [
      {
        url: "https://example.org/raft.pdf",
        kind: "remote-pdf",
        title: "Raft Paper",
      },
    ],
    { topicId: existingTopic.id },
    topicDeps,
  );
  assert.equal(attachPlain.succeededCount, 1);
  assert.ok(attachPlain.topic);
  assert.equal(attachPlain.topic.id, existingTopic.id);
  assert.ok(attachPlain.topic.documentIds.includes(seedDoc.document.id));
  assert.ok(attachPlain.topic.documentIds.includes(attachPlain.importedDocumentIds[0]));

  const attachStaged = await importBatchItems(
    attachDir,
    [
      {
        url: "https://docs.example.org/consensus/paxos",
        kind: "web-page",
        title: "Paxos Notes",
      },
    ],
    { topicId: existingTopic.id, stageTitle: "Week 2 Reading" },
    topicDeps,
  );
  assert.equal(attachStaged.succeededCount, 1);
  assert.ok(attachStaged.topic);
  assert.equal(attachStaged.topic.id, existingTopic.id);
  assert.ok(attachStaged.topic.documentIds.includes(seedDoc.document.id));
  assert.ok(attachStaged.topic.documentIds.includes(attachPlain.importedDocumentIds[0]));
  assert.ok(attachStaged.topic.documentIds.includes(attachStaged.importedDocumentIds[0]));
  if (attachStaged.topic.stages.length > 0) {
    const stage = attachStaged.topic.stages.find((entry) => entry.title === "Week 2 Reading");
    assert.ok(stage);
    assert.ok(stage.documentIds.includes(attachStaged.importedDocumentIds[0]));
  }
  const reloadedTopic = (await listLearningTopics(attachDir)).find(
    (topic) => topic.id === existingTopic.id,
  );
  assert.ok(reloadedTopic);
  assert.ok(reloadedTopic.documentIds.includes(seedDoc.document.id));
  assert.ok(reloadedTopic.documentIds.includes(attachPlain.importedDocumentIds[0]));
  assert.ok(reloadedTopic.documentIds.includes(attachStaged.importedDocumentIds[0]));

  // SSRF block directly inside importBatchItems (private URLs must never reach fetchers)
  const ssrfDir = path.join(root, "import-ssrf");
  await mkdir(ssrfDir, { recursive: true });
  const fetchedPdfUrls: string[] = [];
  const previewedWebUrls: string[] = [];
  const importedWebCalls: Array<{ url: string; selectedUrls: string[] }> = [];
  const ssrfResult = await importBatchItems(
    ssrfDir,
    [
      { url: "http://127.0.0.1/evil.pdf", kind: "remote-pdf" },
      { url: "http://localhost:3000/secret", kind: "web-page" },
      { url: "http://192.168.1.1/lan.pdf", kind: "remote-pdf" },
      { url: "https://example.org/safe.pdf", kind: "remote-pdf", title: "Safe PDF" },
    ],
    undefined,
    {
      fetchPdfBytes: async (url) => {
        fetchedPdfUrls.push(url);
        return {
          url,
          bytes: buildPdfBytes("Safe remote PDF payload."),
          filename: "safe.pdf",
        };
      },
      previewWeb: async (url) => {
        previewedWebUrls.push(url);
        return { title: "Unexpected", url, chapters: [{ title: "Unexpected", url }] };
      },
      importWeb: createOfflineWebImporter(importedWebCalls),
    },
  );
  assert.equal(ssrfResult.succeededCount, 1);
  assert.equal(ssrfResult.failedCount, 3);
  assert.equal(ssrfResult.results[0].ok, false);
  assert.ok((ssrfResult.results[0].error ?? "").trim().length > 0);
  assert.equal(ssrfResult.results[1].ok, false);
  assert.ok((ssrfResult.results[1].error ?? "").trim().length > 0);
  assert.equal(ssrfResult.results[2].ok, false);
  assert.ok((ssrfResult.results[2].error ?? "").trim().length > 0);
  assert.equal(ssrfResult.results[3].ok, true);
  assert.deepEqual(fetchedPdfUrls, ["https://example.org/safe.pdf"]);
  assert.deepEqual(previewedWebUrls, []);
  assert.deepEqual(importedWebCalls, []);

  // Audit regressions:
  // 1) Web import returning failures must NOT be reported as ok: true
  const webFailRes = await importBatchItems(
    dir,
    [{ url: "https://docs.example.org/ch2", kind: "web-page" }],
    undefined,
    {
      previewWeb: async (url) => ({ title: "Docs", url, chapters: [{ title: "Ch2", url }] }),
      importWeb: async (_d, url) => ({
        document: { id: "web-existing", title: "Docs", kind: "web", sourceUrl: url, pages: [{ page: 1 }] },
        alreadyImported: true,
        failures: [{ title: "Ch2", url, reason: "该章暂时无法读取。" }],
      }),
    },
  );
  assert.equal(webFailRes.succeededCount, 0);
  assert.equal(webFailRes.failedCount, 1);
  assert.equal(webFailRes.results[0].ok, false);
  assert.equal(webFailRes.results[0].error, "该章暂时无法读取。");

  // 2) Non-existent target topicId must fail fast with 404 BatchImportError
  await assert.rejects(
    importBatchItems(
      dir,
      [{ url: "https://example.org/p.pdf", kind: "remote-pdf" }],
      { topicId: "missing-topic-id" },
      {
        fetchPdfBytes: async (url) => ({ url, bytes: buildPdfBytes("unused"), filename: "p.pdf" }),
      },
    ),
    (err: unknown) => err instanceof BatchImportError && err.status === 404,
  );

  // 3) Internal unexpected errors must be sanitized (no filesystem paths leaked)
  const sanitizedRes = await importBatchItems(
    dir,
    [{ url: "https://example.org/secret.pdf", kind: "remote-pdf" }],
    undefined,
    {
      fetchPdfBytes: async () => {
        throw new Error("ENOENT: no such file or directory, open '/home/shinemo/secret/internal.pdf'");
      },
    },
  );
  assert.equal(sanitizedRes.failedCount, 1);
  assert.ok(!sanitizedRes.results[0].error?.includes("/home/shinemo"));

  // 4) Concurrent batch imports into same topic & stage preserve all docs in stage
  const concTopic = await createLearningTopic(dir, { title: "Concurrent Stage Topic" });
  await Promise.all([
    importBatchItems(
      dir,
      [{ url: "https://example.org/conc-a.pdf", kind: "remote-pdf", title: "Conc A" }],
      { topicId: concTopic.id, stageTitle: "并发阅读" },
      { fetchPdfBytes: async (url) => ({ url, bytes: buildPdfBytes("Conc A body"), filename: "conc-a.pdf" }) },
    ),
    importBatchItems(
      dir,
      [{ url: "https://example.org/conc-b.pdf", kind: "remote-pdf", title: "Conc B" }],
      { topicId: concTopic.id, stageTitle: "并发阅读" },
      { fetchPdfBytes: async (url) => ({ url, bytes: buildPdfBytes("Conc B body"), filename: "conc-b.pdf" }) },
    ),
  ]);
  const updatedConc = (await listLearningTopics(dir)).find((t) => t.id === concTopic.id);
  const concStage = updatedConc?.stages.find((s) => s.title === "并发阅读");
  assert.equal(concStage?.documentIds.length, 2, "concurrent batch imports into same stage must not overwrite each other");
}

const root = await mkdtemp(path.join(os.tmpdir(), "learn-agent-batch-import-"));
const writeLine = console.log.bind(console);
// pdfjs logs a standard-font miss with console.log. This script prints its own result later.
console.log = () => {};
try {
  await testImportPdfMetadata(root);
  await testImportPdfBuffer(root);
  testParseBatchInput();
  testParseArxivAtomXml();
  await testPreviewBatchImport(root);
  await testImportBatchItems(root);
} finally {
  console.log = writeLine;
  await rm(root, { recursive: true, force: true });
}

console.log("ok");
