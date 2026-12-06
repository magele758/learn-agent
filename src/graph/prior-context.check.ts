import { classifyCalibration, retrievePriorContext } from "./prior-context.ts";
import type { Dependency, Graph, Proposition, PropositionStatus, ReasoningStep } from "./types.ts";
import type { ConfidenceLevel } from "./types.ts";

const reasons: string[] = [];

function check(ok: boolean, reason: string): void {
  if (!ok) reasons.push(reason);
}

function proposition(
  id: string,
  text: string,
  status: PropositionStatus,
  extra?: Partial<Proposition>,
): Proposition {
  return { id, text, status, evidence: [], ...extra };
}

function graphOf(
  propositions: Proposition[],
  extra?: Partial<Pick<Graph, "topic" | "dependencies" | "reasoning" | "practice">>,
): Graph {
  return {
    topic: extra?.topic ?? "systems",
    propositions,
    dependencies: extra?.dependencies ?? [],
    reasoning: extra?.reasoning ?? [],
    practice: extra?.practice ?? [],
  };
}

function edge(prerequisiteId: string, targetId: string): Dependency {
  return { id: `${prerequisiteId}->${targetId}`, prerequisiteId, targetId };
}

function because(propositionId: string, text: string, id = `${propositionId}-why`): ReasoningStep {
  return { id, propositionId, because: text, source: "teach" };
}

function idsOf(items: Array<{ id: string }>): string[] {
  return items.map((item) => item.id);
}

function run(): void {
  const calibrationCases: Array<[boolean, ConfidenceLevel | undefined, string]> = [
    [false, "high", "overconfident"],
    [true, "low", "fragile"],
    [true, "medium", "calibrated"],
    [true, "high", "calibrated"],
    [false, "low", "calibrated"],
    [false, "medium", "calibrated"],
    [true, undefined, "calibrated"],
    [false, undefined, "calibrated"],
  ];
  for (const [passed, confidence, expected] of calibrationCases) {
    check(
      classifyCalibration(passed, confidence) === expected,
      `classifyCalibration(${String(passed)}, ${confidence ?? "none"}) !== ${expected}`,
    );
  }

  const goal = proposition("goal", "拥塞控制决定窗口", "learning");
  const stableDirect = proposition("stable-direct", "zzzz-direct", "stable");
  const stableDeep = proposition("stable-deep", "zzzz-deep", "stable");
  const learningDirect = proposition("learning-direct", "zzzz-learning", "learning");
  const unknownPrereq = proposition("unknown-prereq", "zzzz-unknown", "unknown");
  const exampleBridge = proposition("example-bridge", "definition claim should not leak", "stable", { isExample: true });
  const throughExample = proposition("through-example", "zzzz-through", "stable");
  const relatedStable = proposition("related-stable", "retransmission timer backs off", "stable", {
    evidence: ["旧证据", "最新证据：定时器退避"],
  });
  const relatedLearning = proposition("related-learning", "placeholder only", "learning");
  const unrelated = proposition("unrelated", "无关的未稳定主张", "stable");
  const unknownOverlap = proposition("unknown-overlap", "retransmission timer is unknown", "unknown");
  const single = proposition("single-han", "熵", "stable");
  const demoPrior = proposition("prior", "A definition used by the next claim", "stable");
  const demoClaim = proposition("claim", "The claim that depends on the definition", "unknown");
  const graph = graphOf(
    [
      goal,
      learningDirect,
      stableDeep,
      stableDirect,
      unknownPrereq,
      exampleBridge,
      throughExample,
      relatedStable,
      relatedLearning,
      unrelated,
      unknownOverlap,
      single,
      demoPrior,
      demoClaim,
    ],
    {
      dependencies: [
        edge("learning-direct", "goal"),
        edge("stable-direct", "goal"),
        edge("stable-deep", "learning-direct"),
        edge("unknown-prereq", "goal"),
        edge("example-bridge", "goal"),
        edge("through-example", "example-bridge"),
        edge("goal", "stable-deep"),
      ],
      reasoning: [
        because("related-learning", "the retransmission timer still needs practice"),
        because("related-stable", "   "),
      ],
    },
  );

  const result = retrievePriorContext(graph, {
    goal: "理解 retransmission timer",
    targetId: "goal",
    chapterTitle: "拥塞控制",
    chapterExcerpt: `${"x".repeat(1500)}latekeyword`,
    limit: 12,
  });
  check(!result.items.some((item) => item.id === "goal"), "target leaked into prior items");
  check(!result.items.some((item) => item.id === "example-bridge"), "example bridge was returned");
  check(!result.items.some((item) => item.id === "unrelated"), "unrelated proposition 无关的未稳定主张 was returned");
  check(!result.items.some((item) => item.id === "unknown-overlap"), "unknown lexical overlap was returned");
  check(!result.items.some((item) => item.id === "prior" || item.id === "claim"), "demo proposition was returned");
  check(!result.items.some((item) => item.id === "single-han"), "single-character 熵 matched a longer Han run");
  check(
    idsOf(result.items.filter((item) => item.relation === "prerequisite")).join(",") ===
      ["stable-direct", "stable-deep", "through-example", "learning-direct", "unknown-prereq"].join(","),
    `prerequisite order=${idsOf(result.items.filter((item) => item.relation === "prerequisite")).join(",")}`,
  );
  check(result.items.every((item) => item.relation === "prerequisite" || item.relation === "related"), "relation missing");
  const related = result.items.filter((item) => item.relation === "related").map((item) => item.id);
  check(related[0] === "related-stable", `stable related item did not outrank learning (${related.join(",")})`);
  check(related.includes("related-learning"), "learning proposition with reasoning overlap was dropped");
  check(result.items[0]?.relation === "prerequisite", "a related item sorted ahead of prerequisites");
  const longBecause = "因".repeat(150);
  const summary = retrievePriorContext(graphOf([
    proposition("summary-prop", "generic claim", "learning", { evidence: ["不应该用这条证据"] }),
  ], {
    reasoning: [
      because("summary-prop", "较早的理由"),
      because("summary-prop", longBecause, "summary-latest"),
    ],
  }), { goal: "generic claim" });
  check(summary.items[0]?.evidenceSummary.length === 120, `summary length=${summary.items[0]?.evidenceSummary.length ?? "missing"}`);
  check(summary.items[0]?.evidenceSummary === "因".repeat(120), "summary did not keep the latest because");
  check(result.allowedExistingIds.at(-1) === "goal", `allowedExistingIds=${result.allowedExistingIds.join(",")}`);
  check(result.allowedExistingIds.includes("goal"), "target missing from allowedExistingIds");
  check(new Set(result.allowedExistingIds).size === result.allowedExistingIds.length, "allowedExistingIds has duplicates");
  check(
    result.reusedStableIds.every((id) => result.items.find((item) => item.id === id)?.status === "stable"),
    "reusedStableIds included a non-stable item",
  );
  check(result.reusedStableIds.includes("stable-direct"), "stable prerequisite was not reused");
  check(result.reusedStableIds.includes("related-stable"), "stable related item was not reused");
  check(!result.reusedStableIds.includes("goal"), "target was marked reused");
  check(!result.reusedStableIds.includes("learning-direct"), "learning prerequisite was marked reused");
  const stableSummary = result.items.find((item) => item.id === "related-stable");
  check(stableSummary?.evidenceSummary === "最新证据：定时器退避", `evidence summary=${stableSummary?.evidenceSummary ?? "missing"}`);

  const tie = retrievePriorContext(
    graphOf([
      proposition("weak-stable", "alpha only", "stable"),
      proposition("wider-learning", "alpha beta extra", "learning"),
      proposition("deeper-learning", "alpha beta gamma extra", "learning"),
    ]),
    { goal: "alpha beta gamma", limit: 6 },
  );
  check(
    idsOf(tie.items).join(",") === "deeper-learning,weak-stable,wider-learning",
    `weight/tie order=${idsOf(tie.items).join(",")}`,
  );

  const ranked = retrievePriorContext(
    graphOf([
      proposition("r1", "w1", "stable"),
      proposition("r8", "w1 w2 w3 w4 w5 w6 w7 w8", "stable"),
      proposition("r3", "w1 w2 w3", "stable"),
      proposition("r5", "w1 w2 w3 w4 w5", "stable"),
      proposition("r2", "w1 w2", "stable"),
      proposition("r7", "w1 w2 w3 w4 w5 w6 w7", "stable"),
      proposition("r4", "w1 w2 w3 w4", "stable"),
      proposition("r6", "w1 w2 w3 w4 w5 w6", "stable"),
    ]),
    { goal: "w1 w2 w3 w4 w5 w6 w7 w8" },
  );
  check(idsOf(ranked.items).join(",") === "r8,r7,r6,r5,r4,r3", `default limit order=${idsOf(ranked.items).join(",")}`);

  const cappedProps = Array.from({ length: 14 }, (_, index) => {
    const n = index + 1;
    const words = Array.from({ length: n }, (_, word) => `k${String(word + 1)}`).join(" ");
    return proposition(`k${String(n).padStart(2, "0")}`, words, "learning");
  });
  const capped = retrievePriorContext(graphOf(cappedProps), {
    goal: Array.from({ length: 14 }, (_, index) => `k${String(index + 1)}`).join(" "),
    limit: 100,
  });
  check(capped.items.length === 12, `max limit returned ${String(capped.items.length)}`);
  check(capped.items[0]?.id === "k14", `highest overlap was ${capped.items[0]?.id ?? "missing"}`);

  const noItems = retrievePriorContext(graphOf([proposition("goal", "target text", "stable")]), {
    goal: "target text",
    targetId: "goal",
    limit: 0,
  });
  check(noItems.items.length === 0, "explicit zero limit returned items");
  check(noItems.allowedExistingIds.join(",") === "goal", `zero-limit allowed=${noItems.allowedExistingIds.join(",")}`);
  check(noItems.reusedStableIds.length === 0, "zero-limit reused a stable target");

  const missingTarget = retrievePriorContext(
    graphOf([proposition("real", "zzzz", "learning")], { dependencies: [edge("real", "missing")] }),
    { goal: "other", targetId: "missing" },
  );
  check(idsOf(missingTarget.items).join(",") === "real", `missing target ancestors=${idsOf(missingTarget.items).join(",")}`);
  check(!missingTarget.allowedExistingIds.includes("missing"), "absent target id was allowed");

  const prereqLimit = retrievePriorContext(
    graphOf(
      [
        proposition("s4", "s", "stable"),
        proposition("l2", "l", "learning"),
        proposition("s1", "s", "stable"),
        proposition("l4", "l", "learning"),
        proposition("s3", "s", "stable"),
        proposition("l1", "l", "learning"),
        proposition("s2", "s", "stable"),
        proposition("l3", "l", "learning"),
        proposition("goal", "g", "unknown"),
        proposition("related", "congestion control", "stable"),
      ],
      {
        dependencies: ["s4", "l2", "s1", "l4", "s3", "l1", "s2", "l3"].map((id) => edge(id, "goal")),
      },
    ),
    { goal: "congestion control", targetId: "goal" },
  );
  check(
    idsOf(prereqLimit.items).join(",") === "s1,s2,s3,s4,l1,l2",
    `prerequisite limit order=${idsOf(prereqLimit.items).join(",")}`,
  );
  check(!prereqLimit.items.some((item) => item.id === "related"), "related item consumed a prerequisite slot");

  const demo = retrievePriorContext(
    graphOf([demoPrior, demoClaim, proposition("mine", "definition of a queue", "learning")], { topic: "local-demo" }),
    { goal: "definition claim queue" },
  );
  check(idsOf(demo.items).join(",") === "mine", `legacy demo filter=${idsOf(demo.items).join(",")}`);

  const personal = retrievePriorContext(
    graphOf([
      proposition("prior", "A definition used by the next claim", "stable"),
      proposition("mine", "queue admits fifo", "learning"),
    ], { topic: "my-topic" }),
    { goal: "definition queue" },
  );
  check(personal.items.some((item) => item.id === "prior"), "personal copy of the demo sentence was hidden");

  const stopwords = retrievePriorContext(
    graphOf([
      proposition("empty-words", "the and of buffers", "learning"),
      proposition("queue-prop", "queue buffer", "learning"),
    ]),
    { goal: "the queue" },
  );
  check(idsOf(stopwords.items).join(",") === "queue-prop", `stopword filter=${idsOf(stopwords.items).join(",")}`);

  const han = retrievePriorContext(
    graphOf([
      proposition("window", "窗口拥塞控制算法", "learning"),
      proposition("noise", "无关的未稳定主张", "stable"),
      proposition("entropy", "熵", "stable"),
    ]),
    { goal: "拥塞控制", chapterTitle: "熵增" },
  );
  check(idsOf(han.items).join(",") === "window", `han overlap=${idsOf(han.items).join(",")}`);

  const singleHit = retrievePriorContext(graphOf([proposition("entropy", "熵", "stable")]), { goal: "熵" });
  check(idsOf(singleHit.items).join(",") === "entropy", "single Han character did not match a length-1 run");

  const excerpt = retrievePriorContext(graphOf([
    proposition("early", "earlytoken survives the cut", "learning"),
    proposition("late", "latekeyword should be ignored", "stable"),
  ]), {
    goal: "其他",
    chapterExcerpt: `earlytoken ${"x".repeat(1600)} latekeyword`,
  });
  check(idsOf(excerpt.items).join(",") === "early", `excerpt window=${idsOf(excerpt.items).join(",")}`);

  const titleHit = retrievePriorContext(
    graphOf([proposition("timer", "retransmission timer backs off", "learning")]),
    { goal: "其他目标", chapterTitle: "retransmission timer" },
  );
  check(idsOf(titleHit.items).join(",") === "timer", "chapter title tokens were ignored");

  const evidenceIgnored = retrievePriorContext(
    graphOf([proposition("ev", "placeholder", "stable", { evidence: ["congestion window"] })]),
    { goal: "congestion" },
  );
  check(evidenceIgnored.items.length === 0, "evidence text was used as a lexical signal");
  check(evidenceIgnored.reusedStableIds.length === 0, "unmatched stable id was reused");

  const fallback = retrievePriorContext(graphOf([proposition("bare", "zzzz", "stable")]), {
    goal: "zzzz",
  });
  check(fallback.items[0]?.evidenceSummary === "已稳定", `status label=${fallback.items[0]?.evidenceSummary ?? "missing"}`);

  const collapsed = retrievePriorContext(
    graphOf([proposition("spaced", "zzzz", "learning")], {
      reasoning: [because("spaced", "因为   所以\n成立")],
    }),
    { goal: "zzzz" },
  );
  check(collapsed.items[0]?.evidenceSummary === "因为 所以 成立", `collapsed summary=${collapsed.items[0]?.evidenceSummary ?? "missing"}`);

  const noTarget = retrievePriorContext(
    graphOf([proposition("root", "zzzz", "stable"), proposition("child", "congestion", "learning")], {
      dependencies: [edge("root", "child")],
    }),
    { goal: "congestion" },
  );
  check(idsOf(noTarget.items).join(",") === "child", `targetless walk=${idsOf(noTarget.items).join(",")}`);
  check(noTarget.items[0]?.relation === "related", "dependency was treated as a prerequisite without a target");

  const cjkGlueOnly = retrievePriorContext(
    graphOf([proposition("ocean", "因为海面温差大，所以需要考虑温跃层", "stable")]),
    { goal: "为什么需要复用 KV 缓存" },
  );
  check(cjkGlueOnly.items.length === 0, `cjk stopwords matched unrelated proposition: ${idsOf(cjkGlueOnly.items).join(",")}`);
}

try {
  run();
} catch (error) {
  reasons.push(error instanceof Error ? error.stack ?? error.message : String(error));
}

if (reasons.length > 0) {
  for (const reason of reasons) console.log(reason);
  process.exitCode = 1;
} else {
  console.log("ok");
}
