const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  buildDailySecurityReport,
  getSecurityReportPeriod
} = require("../securityReport");

describe("daily security report", () => {
  it("uses the previous India-local calendar day for the report period", () => {
    const period = getSecurityReportPeriod(new Date("2026-12-30T02:30:00.000Z"));

    assert.equal(period.reportDate, "2026-12-29");
    assert.equal(period.periodStart.toISOString(), "2026-12-28T18:30:00.000Z");
    assert.equal(period.periodEnd.toISOString(), "2026-12-29T18:30:00.000Z");
  });

  it("marks denied admin checks for review and keeps the event counts", () => {
    const report = buildDailySecurityReport({
      reportDate: "2026-12-29",
      activity: {
        adminAccessGranted: 4,
        adminAccessDenied: 2,
        lastDeniedAt: "server timestamp"
      }
    });

    assert.equal(report.status, "review");
    assert.equal(report.adminAccessGranted, 4);
    assert.equal(report.adminAccessDenied, 2);
    assert.equal(report.lastDeniedAt, "server timestamp");
    assert.match(report.summary, /2 dashboard admin-access check/);
  });

  it("reports zero activity without claiming that no breach occurred", () => {
    const report = buildDailySecurityReport({ reportDate: "2026-12-29" });

    assert.equal(report.status, "no-recorded-denials");
    assert.equal(report.adminAccessGranted, 0);
    assert.equal(report.adminAccessDenied, 0);
    assert.match(report.limitations, /does not prove that no breach occurred/);
  });

  it("rejects invalid scheduler dates and report keys", () => {
    assert.throws(() => getSecurityReportPeriod(new Date("invalid")), TypeError);
    assert.throws(() => buildDailySecurityReport({ reportDate: "not-a-date" }), TypeError);
  });
});
