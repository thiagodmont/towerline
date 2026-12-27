import { describe, expect, it } from "bun:test";
import { labelList, labelsProblem, labelsText, MOST_LABELS } from "../src/labels.ts";

describe("labels", () => {
  it("are words, each once, and no system or processor, which Towerline knows", () => {
    for (const good of [[], ["chrome"], ["a", "node-24.x_y", "3d"], ["a".repeat(32)]]) {
      expect(labelsProblem(good)).toBeUndefined();
    }
    for (const bad of ["", "Chrome", "a b", "-a", ".a", "é", "a".repeat(33), "a\nb"]) {
      expect(labelsProblem(["ok", bad])).toBe(
        `a label is 1 to 32 lowercase letters, digits, \`.\`, \`_\` and \`-\`, a letter or a digit first: not \`${bad}\``,
      );
    }
    for (const value of ["chrome", undefined, null, { a: 1 }, [1]]) {
      expect(labelsProblem(value)).toBe("`labels` is a list of labels (`chrome`)");
    }
    expect(labelsProblem(["chrome", "macos"])).toContain("a job says those with `runs-on`");
    const many = Array.from({ length: MOST_LABELS + 1 }, (_, i) => `l${i}`);
    expect(labelsProblem(many)).toBe("16 labels at most");
    expect(labelsProblem([...many.slice(1), "l1"])).toBeUndefined();
    expect(labelList(["b", "a", "b"])).toEqual(["a", "b"]);
    expect([labelsText(["a", "b"]), labelsText([])]).toEqual(["a, b", "no label"]);
  });
});
