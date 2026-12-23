import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { copiedSdkBundle, CURSOR_SKILLS_ANCHOR, cursorSkillsContextFactory } from "../../sea-trial/vendor/support/copied-sdk-bundle.js";

const anchor = "return skillsService";
const factory = "const ctx=(0,$module.make$$)(),nested=options.loadNestedRules??!0";
const other = "const other=(0,otherModule.factory)(),flag=otherOptions.loadNestedRules";

function bundle(body: string): string {
  return `${other};async loadLocalExtensibility(options){${body};${anchor}};${other}`;
}

test("reads the context factory from the skill loader containing the observation anchor", () => {
  expect(cursorSkillsContextFactory(bundle(factory), anchor)).toBe("(0,$module.make$$)()");
});

test("an unrelated call cannot substitute for a missing loader context factory", () => {
  expect(() => cursorSkillsContextFactory(bundle("const ctx=(0,otherModule.factory)()"), anchor)).toThrow(/found 0/u);
});

test("two matching factory calls in the observed loader are ambiguous", () => {
  expect(() => cursorSkillsContextFactory(bundle(`${factory};${other}`), anchor)).toThrow(/found 2/u);
});

async function locate(...sources: readonly string[]): ReturnType<typeof copiedSdkBundle> {
  const dir = await mkdtemp(path.join(tmpdir(), "oar-cursor-bundle-"));
  try {
    await Promise.all(sources.map(async (source, index) => writeFile(path.join(dir, `${index}.js`), source)));
    return await copiedSdkBundle(dir, CURSOR_SKILLS_ANCHOR);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

const loader = (result: string, service: string): string =>
  `a();const ${result}={cursorRulesService:C,getAgentSkills:e=>${service}.getAllAgentSkills(e),subagentsService:x};return ${result}},async disposeLocalExtensibility(){}`;

test.each([["P", "E"], ["R", "E"], ["$r", "_1"]])("finds the loader when the minifier names it %s and its skills service %s", async (result, service) => {
  const { match } = await locate("other()", loader(result, service));
  expect(match.groups?.service).toBe(service);
  expect(match[0]).toMatch(/^const .*;return /u);
});

test("a second loader, in the same chunk or another, is ambiguous", async () => {
  await expect(locate(loader("P", "E") + loader("R", "F"))).rejects.toThrow(/found 2/u);
  await expect(locate(loader("P", "E"), loader("R", "F"))).rejects.toThrow(/found 2/u);
  await expect(locate(loader("P", "E").replace("return P}", "return Q}"))).rejects.toThrow(/found 0/u);
});
