import { userInfo } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { piCliEnvironment } from "../../packages/oar/src/runtimes/pi/environment.js";
import { environmentHome } from "../../packages/oar/src/shared/environment-home.js";

const WIN_INHERITED: NodeJS.ProcessEnv = {
  HOME: String.raw`C:\msys64\home\host`,
  USERPROFILE: String.raw`C:\Users\host`,
  pi_coding_agent_dir: String.raw`C:\stale\pi`,
  oar_pi_agent_dir: String.raw`C:\stale\oar`,
};

function keysMatching(env: Readonly<NodeJS.ProcessEnv>, name: string): string[] {
  return Object.keys(env).filter((key) => key.toUpperCase() === name.toUpperCase());
}

afterEach(() => {
  vi.unstubAllEnvs();
});

test("piCliEnvironment honors explicit agent directories in precedence order and preserves removals", () => {
  const inherited: NodeJS.ProcessEnv = {
    HOME: "/home/inherited",
    OAR_PI_AGENT_DIR: "/inherited/oar",
    PI_CODING_AGENT_DIR: "/inherited/pi",
    PI_PACKAGE_DIR: "/host/sea-package",
    HOST_SECRET_TO_DROP: "secret-value",
  };

  const oarWins = piCliEnvironment(
    { OAR_PI_AGENT_DIR: "/explicit/oar", PI_CODING_AGENT_DIR: "/explicit/pi", HOST_SECRET_TO_DROP: null },
    inherited,
    "linux",
  );
  expect(oarWins.agentDir).toBe("/explicit/oar");
  expect(oarWins.env.PI_CODING_AGENT_DIR).toBe("/explicit/oar");
  expect(Object.hasOwn(oarWins.env, "PI_PACKAGE_DIR")).toBe(false);
  expect(Object.hasOwn(oarWins.env, "HOST_SECRET_TO_DROP")).toBe(false);

  const piWins = piCliEnvironment({ OAR_PI_AGENT_DIR: null, PI_CODING_AGENT_DIR: "/explicit/pi" }, inherited, "linux");
  expect(piWins.agentDir).toBe("/explicit/pi");
  expect(piWins.env.PI_CODING_AGENT_DIR).toBe("/explicit/pi");
  expect(Object.hasOwn(piWins.env, "OAR_PI_AGENT_DIR")).toBe(false);
});

test("piCliEnvironment falls back to OS userInfo home when HOME is removed instead of host process.env.HOME", () => {
  vi.stubEnv("HOME", "/tmp/host-poison-home");
  vi.stubEnv("USERPROFILE", "/tmp/host-poison-win");
  vi.stubEnv("OAR_PI_AGENT_DIR", "/tmp/host-poison-oar");
  vi.stubEnv("PI_CODING_AGENT_DIR", "/tmp/host-poison-pi");
  const expected = path.resolve(path.join(userInfo().homedir, ".pi", "agent"));

  const removed = piCliEnvironment({ HOME: null, USERPROFILE: null, OAR_PI_AGENT_DIR: null, PI_CODING_AGENT_DIR: null });
  expect(removed.agentDir).toBe(expected);
  expect(removed.env.PI_CODING_AGENT_DIR).toBe(expected);
  expect(["HOME", "USERPROFILE", "OAR_PI_AGENT_DIR"].map((key) => Object.hasOwn(removed.env, key))).toEqual([false, false, false]);
});

test("environmentHome and piCliEnvironment distinguish explicit empty HOME from removed HOME", () => {
  const inherited: NodeJS.ProcessEnv = { HOME: "/tmp/host-poison-home", USERPROFILE: "/tmp/win-ignored" };
  const empty = piCliEnvironment({ HOME: "", OAR_PI_AGENT_DIR: null, PI_CODING_AGENT_DIR: null }, inherited, "linux");
  const removed = piCliEnvironment({ HOME: null, OAR_PI_AGENT_DIR: null, PI_CODING_AGENT_DIR: null }, inherited, "linux");
  const expectedRemoved = path.posix.resolve(path.posix.join(userInfo().homedir, ".pi", "agent"));
  expect(environmentHome({ HOME: "" }, "linux")).toBe("");
  expect(environmentHome({}, "linux")).toBe(userInfo().homedir);
  expect(empty.env.HOME).toBe("");
  expect(empty.agentDir).toBe(path.posix.resolve(".pi", "agent"));
  expect(Object.hasOwn(removed.env, "HOME")).toBe(false);
  expect(removed.agentDir).toBe(expectedRemoved);
});

test("piCliEnvironment on Windows prefers USERPROFILE over HOME and removes case-folded aliases", () => {
  const isolated = piCliEnvironment(
    { USERPROFILE: String.raw`C:\isolated\home`, OAR_PI_AGENT_DIR: null, PI_CODING_AGENT_DIR: null },
    WIN_INHERITED,
    "win32",
  );
  expect(isolated.agentDir).toBe(String.raw`C:\isolated\home\.pi\agent`);
  expect(isolated.env.PI_CODING_AGENT_DIR).toBe(String.raw`C:\isolated\home\.pi\agent`);
  expect(keysMatching(isolated.env, "PI_CODING_AGENT_DIR")).toEqual(["PI_CODING_AGENT_DIR"]);
  expect(keysMatching(isolated.env, "OAR_PI_AGENT_DIR")).toEqual([]);
});

test("piCliEnvironment on Windows replaces case-folded PI_CODING_AGENT_DIR and honors USERPROFILE removal", () => {
  const explicit = piCliEnvironment(
    { OAR_PI_AGENT_DIR: String.raw`C:\explicit\oar` },
    { HOME: String.raw`C:\msys64\home\host`, pi_coding_agent_dir: String.raw`C:\stale\pi` },
    "win32",
  );
  expect(explicit.agentDir).toBe(String.raw`C:\explicit\oar`);
  expect(explicit.env.PI_CODING_AGENT_DIR).toBe(String.raw`C:\explicit\oar`);
  expect(keysMatching(explicit.env, "PI_CODING_AGENT_DIR")).toEqual(["PI_CODING_AGENT_DIR"]);

  const winFallback = path.win32.resolve(path.win32.join(userInfo().homedir, ".pi", "agent"));
  const removed = piCliEnvironment({ USERPROFILE: null, OAR_PI_AGENT_DIR: null, PI_CODING_AGENT_DIR: null }, WIN_INHERITED, "win32");
  expect(removed.agentDir).toBe(winFallback);
  expect(keysMatching(removed.env, "USERPROFILE")).toEqual([]);
});
