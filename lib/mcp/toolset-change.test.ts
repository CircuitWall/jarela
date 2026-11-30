import { describe, expect, it } from "vitest";
import { detectToolsetChanges } from "./toolset-change";

function toolsByServer(entries: Record<string, string[]>): Map<string, ReadonlySet<string>> {
  return new Map(Object.entries(entries).map(([server, names]) => [server, new Set(names)]));
}

describe("detectToolsetChanges", () => {
  it("does not report a server's first load", () => {
    expect(detectToolsetChanges(
      new Map(),
      toolsByServer({ filesystem: ["read_file", "write_file"] }),
    )).toEqual([]);
  });

  it("reports added tools", () => {
    const changes = detectToolsetChanges(
      toolsByServer({ filesystem: ["read_file"] }),
      toolsByServer({ filesystem: ["read_file", "write_file"] }),
    );

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      server: "filesystem",
      added: ["write_file"],
      removed: [],
    });
    expect(changes[0].before).toEqual(new Set(["read_file"]));
    expect(changes[0].after).toEqual(new Set(["read_file", "write_file"]));
  });

  it("reports removed tools", () => {
    const changes = detectToolsetChanges(
      toolsByServer({ filesystem: ["read_file", "write_file"] }),
      toolsByServer({ filesystem: ["read_file"] }),
    );

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      server: "filesystem",
      added: [],
      removed: ["write_file"],
    });
    expect(changes[0].before).toEqual(new Set(["read_file", "write_file"]));
    expect(changes[0].after).toEqual(new Set(["read_file"]));
  });

  it("reports both added and removed tools in one change", () => {
    const changes = detectToolsetChanges(
      toolsByServer({ filesystem: ["read_file", "list_dir"] }),
      toolsByServer({ filesystem: ["read_file", "write_file"] }),
    );

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      server: "filesystem",
      added: ["write_file"],
      removed: ["list_dir"],
    });
    expect(changes[0].before).toEqual(new Set(["read_file", "list_dir"]));
    expect(changes[0].after).toEqual(new Set(["read_file", "write_file"]));
  });

  it("reports each changed server and ignores first loads and unchanged servers", () => {
    const changes = detectToolsetChanges(
      toolsByServer({
        filesystem: ["read_file"],
        github: ["list_issues"],
        slack: ["post_message"],
      }),
      toolsByServer({
        filesystem: ["read_file", "write_file"],
        github: ["list_issues"],
        slack: ["post_message"],
        linear: ["create_issue"],
      }),
    );

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      server: "filesystem",
      added: ["write_file"],
      removed: [],
    });
  });

  it("returns nothing when the tool sets are unchanged", () => {
    expect(detectToolsetChanges(
      toolsByServer({ filesystem: ["read_file", "write_file"], github: ["list_issues"] }),
      toolsByServer({ filesystem: ["read_file", "write_file"], github: ["list_issues"] }),
    )).toEqual([]);
  });
});
