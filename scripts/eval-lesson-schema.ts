import { runLessonSchemaFile } from "../src/session/lesson-schema-eval.ts";

const file = process.argv[2];
if (!file) {
  process.stderr.write("usage: scripts/eval-lesson-schema.ts <dataset.jsonl>\n");
  process.exit(2);
}
const result = await runLessonSchemaFile(file);
process.stdout.write(`${JSON.stringify(result)}\n`);
