import { expect, test } from "vitest";
import { projectKimiUsage } from "../../packages/oar/src/runtimes/kimi/account-usage.js";

const exhausted = { used: "100", limit: "100" };
const wallet = {
  balance: { type: "BOOSTER", amount: "200", amountLeft: "100" },
  monthlyChargeLimitEnabled: true,
  monthlyChargeLimit: { priceInCents: "200" },
  monthlyUsed: { priceInCents: "50" },
};

test.each([{}, { usages: {} }, { limits: [] }, { usages: {}, limits: [] }])("Kimi no-data quota is unsupported, not zero usage (%#)", payload => {
  expect(projectKimiUsage(payload)).toEqual({ kind: "unsupported", reason: "quota_unavailable" });
});

test.each([undefined, null, [], "broken", { usage: {} }, { limits: [{}] }, { usages: null }, { usages: [] }, { usages: { limit_7d: { used_ratio: "broken" } } }])("Kimi refuses a malformed quota response with no usable windows (%#)", (payload) => {
  expect(() => projectKimiUsage(payload)).toThrow(/Kimi usage response/u);
});

test.each([null, "broken", "", " ", false, {}, [], -1, -0.5, Number.NaN, Number.POSITIVE_INFINITY])("a damaged present metric is not zero usage (%#)", (used) => {
  expect(() => projectKimiUsage({ usage: { used, limit: "100" } })).toThrow(/no usable quota windows/u);
  expect(projectKimiUsage({ usage: exhausted, limits: [{ detail: { used, limit: "100" } }] })).toEqual({
    kind: "available", rateLimited: true, windows: [{ label: "Weekly limit", usedRatio: 1, scope: { kind: "account" } }],
  });
});

test("the quota rows current kimi reads project like its own Web answer", () => {
  expect(projectKimiUsage({ usages: {
    limit_5h: { used_ratio: 0.5, reset_time: "2030-01-01T00:00:00Z" }, limit_7d: { used_ratio: "0.25" },
    limit_month_total: { used_ratio: 0 }, limit_month_code: { used_ratio: 1, reset_time: "broken" }, limit_new: { used_ratio: 1 },
  } })).toEqual({ kind: "available", rateLimited: true, windows: [
    { label: "5h limit", usedRatio: 0.5, scope: { kind: "account" }, resetsAt: "2030-01-01T00:00:00.000Z" },
    { label: "Weekly limit", usedRatio: 0.25, scope: { kind: "account" } },
    { label: "Monthly limit", usedRatio: 0, scope: { kind: "account" } },
    { label: "Monthly code limit", usedRatio: 1, scope: { kind: "account" } },
  ] });
});

test("Extra Usage headroom lifts an exhausted current quota row", () => {
  const usages = { limit_7d: { used_ratio: 1 } };
  expect(projectKimiUsage({ usages })).toMatchObject({ rateLimited: true });
  expect(projectKimiUsage({ usages, boosterWallet: wallet })).toMatchObject({ rateLimited: false, windows: [{ label: "Weekly limit", usedRatio: 1 }, { label: "Extra Usage monthly limit", usedRatio: 0.25 }] });
});

test("current rows win over the older shape, which still serves when none is usable", () => {
  expect(projectKimiUsage({ usages: { limit_7d: { used_ratio: 0.25 } }, usage: exhausted })).toMatchObject({ rateLimited: false, windows: [{ usedRatio: 0.25 }] });
  expect(projectKimiUsage({ usages: { limit_7d: { used_ratio: -1 } }, usage: exhausted })).toMatchObject({ rateLimited: true, windows: [{ usedRatio: 1 }] });
});

test("a valid secondary window survives a damaged primary window", () => {
  expect(projectKimiUsage({ usage: { used: "broken", limit: "100" }, limits: [{ name: "Daily cap", detail: { used: 3, limit: 10 } }] })).toEqual({
    kind: "available", rateLimited: false, windows: [{ label: "Daily cap", usedRatio: 0.3 }],
  });
});

test.each([0, "0", undefined])("valid zero and native omitted usage remain readable (%#)", (used) => {
  expect(projectKimiUsage({ usage: { used, limit: "100" } })).toEqual({
    kind: "available", rateLimited: false, windows: [{ label: "Weekly limit", usedRatio: 0, scope: { kind: "account" } }],
  });
});

test.each([
  { ...wallet, monthlyChargeLimitEnabled: "broken" },
  { ...wallet, monthlyUsed: { priceInCents: "broken" } },
  { ...wallet, monthlyChargeLimit: { priceInCents: "broken" } },
  { ...wallet, balance: { ...wallet.balance, amountLeft: "broken" } },
  { ...wallet, balance: { ...wallet.balance, amountLeft: null } },
])("damaged Extra Usage does not invent headroom or a numeric window (%#)", (boosterWallet) => {
  expect(projectKimiUsage({ usage: exhausted, boosterWallet })).toEqual({
    kind: "available", rateLimited: true, windows: [{ label: "Weekly limit", usedRatio: 1, scope: { kind: "account" } }],
  });
});
