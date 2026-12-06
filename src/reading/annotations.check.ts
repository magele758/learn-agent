import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  addAnnotation,
  annotationsFile,
  getAnnotation,
  listAnnotations,
  loadAnnotations,
  recordTurn,
  setAnnotationStatus,
  setPinnedNote,
} from "./annotations.ts";
import type { AnnotationStatus, ReadingDocument } from "./types.ts";

const reasons: string[] = [];

function check(ok: boolean, reason: string): void {
  if (!ok) reasons.push(reason);
}

async function rejects(run: () => Promise<unknown>, reason: string): Promise<void> {
  try {
    await run();
    reasons.push(reason);
  } catch (error) {
    check(error instanceof Error, `${reason} threw a non-Error`);
  }
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

const document: ReadingDocument = {
  id: "doc-1",
  title: "Sample",
  sourcePath: "sample.pdf",
  importedAt: "2026-01-01T00:00:00.000Z",
  pages: [
    { page: 1, text: "The quick brown fox" },
    { page: 2, text: "jumps over the lazy dog" },
  ],
};

try {
  const dir = await mkdtemp(path.join(os.tmpdir(), "annotations-"));
  const file = annotationsFile(dir);
  if (!file.startsWith(`${dir}${path.sep}`)) {
    throw new Error(`annotations file is outside the temp dir: ${file}`);
  }

  await rejects(
    () => addAnnotation(dir, { documentId: "doc-1", page: 1, quote: "   " }),
    "empty quote was accepted",
  );
  await rejects(
    () =>
      addAnnotation(dir, {
        documentId: "doc-1",
        page: 1,
        quote: "not on this page",
        document,
      }),
    "quote missing from page text was accepted",
  );

  try {
    await access(file);
    reasons.push("annotations file exists after rejected quote");
  } catch (error) {
    if (!isEnoent(error)) reasons.push(`expected missing file, got ${String(error)}`);
  }

  const wrapped = await addAnnotation(dir, {
    documentId: "doc-1",
    page: 1,
    quote: "quick\nbrown",
    document,
  });
  check(wrapped.quote === "quick\nbrown", `wrapped quote was rewritten: ${JSON.stringify(wrapped.quote)}`);

  const first = await addAnnotation(dir, {
    documentId: "doc-1",
    page: 1,
    quote: "  quick brown  ",
    note: "  margin  ",
    document,
  });
  const second = await addAnnotation(dir, {
    documentId: "doc-2",
    page: 2,
    quote: "other doc",
  });
  const third = await addAnnotation(dir, {
    documentId: "doc-1",
    page: 1,
    quote: "The quick",
    document,
  });

  check(first.id.startsWith("ann-"), `id=${first.id}`);
  check(first.quote === "quick brown", `quote=${first.quote}`);
  check(first.note === "margin", `note=${first.note}`);
  check(first.page === 1, `page=${String(first.page)}`);
  check(first.documentId === "doc-1", `documentId=${first.documentId}`);
  check(first.turns.length === 0, `turns=${String(first.turns.length)}`);
  check(Number.isFinite(Date.parse(first.createdAt)), `createdAt=${first.createdAt}`);
  check(first.status === "thinking", `status=${first.status}`);
  check(first.pinnedNote === "", `pinnedNote=${JSON.stringify(first.pinnedNote)}`);
  check(wrapped.status === "thinking" && wrapped.pinnedNote === "", "wrapped annotation is not thinking with an empty pinned note");
  check(second.status === "thinking" && second.pinnedNote === "", "second annotation is not thinking with an empty pinned note");
  check(third.status === "thinking" && third.pinnedNote === "", "third annotation is not thinking with an empty pinned note");

  const listed = await listAnnotations(dir, "doc-1");
  check(
    listed.map((item) => item.id).join(",") === [wrapped.id, first.id, third.id].join(","),
    `list filter=${listed.map((item) => item.id).join(",")}`,
  );

  await rejects(() => recordTurn(dir, first.id, "   ", "because"), "blank question was accepted");

  const withTurn = await recordTurn(dir, first.id, "  why this line?  ", "  because it anchors the claim  ");
  check(withTurn.turns.length === 1, `turn count=${String(withTurn.turns.length)}`);
  const turn = withTurn.turns[0];
  check(turn?.id.startsWith("turn-") === true, `turn id=${turn?.id ?? "missing"}`);
  check(turn?.question === "why this line?", `question=${turn?.question ?? "missing"}`);
  check(turn?.answer === "because it anchors the claim", `answer=${turn?.answer ?? "missing"}`);
  check(withTurn.id === first.id, "recordTurn returned a different annotation");
  check(withTurn.status === "thinking", `recordTurn status=${withTurn.status}`);
  check(withTurn.pinnedNote === "", `recordTurn pinnedNote=${JSON.stringify(withTurn.pinnedNote)}`);

  const others = await listAnnotations(dir, "doc-2");
  check(
    others.length === 1 && others[0]?.id === second.id && others[0].turns.length === 0,
    "other annotation changed",
  );

  const raw = await readFile(file, "utf8");
  const stored: unknown = JSON.parse(raw);
  check(Array.isArray(stored) && stored.length === 4, `stored length=${Array.isArray(stored) ? stored.length : "not-array"}`);
  check(raw === `${JSON.stringify(stored, null, 2)}\n`, "file is not pretty JSON with a trailing newline");
  check(
    Array.isArray(stored) &&
      stored.every(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          (item as { status?: unknown }).status === "thinking" &&
          (item as { pinnedNote?: unknown }).pinnedNote === "",
      ),
    "stored annotations are not thinking with an empty pinned note",
  );

  const again = await loadAnnotations(dir);
  const reloaded = again.find((item) => item.id === first.id);
  check(reloaded?.quote === "quick brown", `reloaded quote=${reloaded?.quote ?? "missing"}`);
  check(reloaded?.turns.length === 1, `reloaded turns=${String(reloaded?.turns.length ?? "missing")}`);
  check(reloaded?.turns[0]?.answer === "because it anchors the claim", "reloaded answer mismatch");
  check(reloaded?.createdAt === first.createdAt, "reloaded createdAt mismatch");
  check(reloaded?.status === "thinking" && reloaded.pinnedNote === "", "reloaded fresh annotation lost defaults");
  check(
    again.map((item) => item.id).join(",") === [wrapped.id, first.id, second.id, third.id].join(","),
    "reload order changed",
  );

  const fetched = await getAnnotation(dir, first.id);
  check(fetched.turns[0]?.id === turn?.id, `getAnnotation turn=${fetched.turns[0]?.id ?? "missing"}`);

  try {
    await getAnnotation(dir, "ann-missing");
    reasons.push("missing annotation was returned");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    check(message.includes("ann-missing"), `missing id error=${message}`);
  }

  const legacyDir = await mkdtemp(path.join(os.tmpdir(), "annotations-legacy-"));
  const legacyFile = annotationsFile(legacyDir);
  await mkdir(path.dirname(legacyFile), { recursive: true });
  const legacyTurn = {
    id: "turn-old",
    question: "why",
    answer: "because",
    createdAt: "2026-01-02T00:00:00.000Z",
  };
  const legacyRaw = `${JSON.stringify(
    [
      {
        id: "ann-old",
        documentId: "doc-old",
        page: 1,
        quote: "legacy quote",
        note: "kept",
        createdAt: "2026-01-01T00:00:00.000Z",
        turns: [legacyTurn],
      },
    ],
    null,
    2,
  )}\n`;
  await writeFile(legacyFile, legacyRaw, "utf8");
  const loadedLegacy = await loadAnnotations(legacyDir);
  const legacy = loadedLegacy[0];
  check(loadedLegacy.length === 1, `legacy length=${String(loadedLegacy.length)}`);
  check(legacy?.status === "thinking", `legacy status=${legacy?.status ?? "missing"}`);
  check(legacy?.pinnedNote === "", `legacy pinnedNote=${JSON.stringify(legacy?.pinnedNote)}`);
  check(legacy?.turns[0]?.id === legacyTurn.id, "legacy turn was dropped");
  check((await readFile(legacyFile, "utf8")) === legacyRaw, "plain load rewrote annotations file");

  const bareDir = await mkdtemp(path.join(os.tmpdir(), "annotations-bare-"));
  const bareFile = annotationsFile(bareDir);
  await mkdir(path.dirname(bareFile), { recursive: true });
  const bareRaw = `${JSON.stringify(
    [
      {
        id: "ann-bare",
        documentId: "doc-bare",
        page: 1,
        quote: "bare quote",
        note: "",
        createdAt: "2026-01-01T00:00:00.000Z",
        status: "nope",
      },
    ],
    null,
    2,
  )}\n`;
  await writeFile(bareFile, bareRaw, "utf8");
  const loadedBare = await loadAnnotations(bareDir);
  const bare = loadedBare[0];
  check(bare?.status === "thinking", `invalid stored status=${bare?.status ?? "missing"}`);
  check(bare?.pinnedNote === "", `bare pinnedNote=${JSON.stringify(bare?.pinnedNote)}`);
  check(bare?.turns.length === 0, `bare turns=${String(bare?.turns?.length ?? "missing")}`);
  check((await readFile(bareFile, "utf8")) === bareRaw, "plain load rewrote a file with an invalid status");

  const mastered = await setAnnotationStatus(legacyDir, "ann-old", "mastered");
  check(mastered.status === "mastered", `mastered status=${mastered.status}`);
  check(mastered.pinnedNote === "", `mastered pinnedNote=${JSON.stringify(mastered.pinnedNote)}`);
  check(
    mastered.turns.length === 1 && mastered.turns[0]?.id === legacyTurn.id && mastered.turns[0]?.answer === "because",
    "setAnnotationStatus changed turns",
  );
  const reloadedMastered = (await loadAnnotations(legacyDir)).find((item) => item.id === "ann-old");
  check(reloadedMastered?.status === "mastered", `reloaded mastered status=${reloadedMastered?.status ?? "missing"}`);
  check(
    reloadedMastered?.turns.length === 1 && reloadedMastered.turns[0]?.id === legacyTurn.id,
    "reloaded mastered turns changed",
  );

  const pinned = await setPinnedNote(legacyDir, "ann-old", "  一句话  ");
  check(pinned.pinnedNote === "一句话", `pinnedNote=${JSON.stringify(pinned.pinnedNote)}`);
  check(pinned.status === "mastered", `pinned status=${pinned.status}`);

  const turned = await recordTurn(legacyDir, "ann-old", " still? ", " yes ");
  check(turned.status === "mastered", `turned status=${turned.status}`);
  check(turned.pinnedNote === "一句话", `turned pinnedNote=${JSON.stringify(turned.pinnedNote)}`);
  check(turned.turns.length === 2 && turned.turns[0]?.id === legacyTurn.id, "recordTurn dropped the old turn");

  const beforeInvalid = await readFile(legacyFile, "utf8");
  await rejects(
    () => setAnnotationStatus(legacyDir, "ann-old", "nope" as AnnotationStatus),
    "invalid status was accepted",
  );
  const afterInvalid = await readFile(legacyFile, "utf8");
  check(afterInvalid === beforeInvalid, "invalid status wrote the file");
  check(!afterInvalid.includes("nope"), "invalid status was stored");
  const still = (await loadAnnotations(legacyDir)).find((item) => item.id === "ann-old");
  check(still?.status === "mastered", `status after invalid write=${still?.status ?? "missing"}`);
  check(still?.pinnedNote === "一句话", `pinnedNote after invalid write=${JSON.stringify(still?.pinnedNote)}`);

  try {
    await setAnnotationStatus(legacyDir, "ann-missing", "distilled");
    reasons.push("missing annotation status update was accepted");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    check(message === "annotation not found: ann-missing", `status missing id error=${message}`);
  }
  try {
    await setPinnedNote(legacyDir, "ann-missing", "nope");
    reasons.push("missing annotation pin was accepted");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    check(message === "annotation not found: ann-missing", `pin missing id error=${message}`);
  }
  check((await readFile(legacyFile, "utf8")) === afterInvalid, "missing id wrote the file");

  const distilled = await setAnnotationStatus(legacyDir, "ann-old", "distilled");
  check(distilled.status === "distilled", `distilled status=${distilled.status}`);
  check(distilled.pinnedNote === "一句话", `distilled pinnedNote=${JSON.stringify(distilled.pinnedNote)}`);
  const cleared = await setPinnedNote(legacyDir, "ann-old", "   ");
  check(cleared.pinnedNote === "", `cleared pinnedNote=${JSON.stringify(cleared.pinnedNote)}`);
  check(cleared.status === "distilled", `cleared status=${cleared.status}`);

  const raceDir = await mkdtemp(path.join(os.tmpdir(), "annotations-race-"));
  const concurrent = await Promise.all(
    Array.from({ length: 6 }, (_, index) =>
      addAnnotation(raceDir, {
        documentId: "doc-race",
        page: 1,
        quote: `concurrent quote ${String(index)}`,
        note: `note ${String(index)}`,
      }),
    ),
  );
  const loadedRace = await loadAnnotations(raceDir);
  check(loadedRace.length === concurrent.length, `concurrent race lost writes: ${String(loadedRace.length)}`);
} catch (error) {
  reasons.push(error instanceof Error ? error.message : String(error));
}

if (reasons.length > 0) {
  for (const reason of reasons) console.log(reason);
  process.exitCode = 1;
} else {
  console.log("ok");
}
