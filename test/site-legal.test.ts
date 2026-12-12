// gh-187: the docs site must ship /terms and /privacy with a last-updated date.
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const docs = join(process.cwd(), "docs");
const read = (f: string) => readFileSync(join(docs, f), "utf8");
const LAST_UPDATED = /^\*\*Last updated: (\d{4}-\d{2}-\d{2})\*\*$/m;

describe.each([
  ["terms", "Terms of Service"],
  ["privacy", "Privacy Policy"],
])("docs/%s", (slug, title) => {
  it("exists with its title", () => {
    expect(read(`${slug}.md`)).toMatch(new RegExp(`^# ${title}$`, "m"));
  });

  it("marks a valid last-updated date", () => {
    const m = read(`${slug}.md`).match(LAST_UPDATED);
    expect(m).not.toBeNull();
    expect(Number.isNaN(Date.parse(m![1]))).toBe(false);
  });

  it("is linked from the sidebar and sitemap", () => {
    expect(read("_sidebar.md")).toContain(`(${slug}.md)`);
    expect(read("sitemap.xml")).toContain(`#/${slug}</loc>`);
  });

  it(`serves /${slug} as a redirect to the docsify route`, () => {
    const f = join(docs, slug, "index.html");
    expect(existsSync(f)).toBe(true);
    expect(readFileSync(f, "utf8")).toContain(`../#/${slug}`);
  });
});
