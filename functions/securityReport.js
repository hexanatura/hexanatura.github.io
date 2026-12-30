function getThalasseryDateKey(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new TypeError("A valid date is required.");
  }

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function getPreviousDateKey(dateKey) {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day) - 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
}

function getSecurityReportPeriod(scheduledAt) {
  const currentDate = getThalasseryDateKey(scheduledAt);
  const reportDate = getPreviousDateKey(currentDate);
  return {
    reportDate,
    periodStart: new Date(`${reportDate}T00:00:00+05:30`),
    periodEnd: new Date(`${currentDate}T00:00:00+05:30`)
  };
}

function readCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function buildDailySecurityReport({ reportDate, activity = {} }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate || "")) {
    throw new TypeError("A valid report date is required.");
  }

  const adminAccessGranted = readCount(activity.adminAccessGranted);
  const adminAccessDenied = readCount(activity.adminAccessDenied);
  return {
    reportDate,
    adminAccessGranted,
    adminAccessDenied,
    status: adminAccessDenied > 0 ? "review" : "no-recorded-denials",
    summary: adminAccessDenied > 0
      ? `${adminAccessDenied} dashboard admin-access check(s) were denied and should be reviewed.`
      : "No denied dashboard admin-access checks were recorded during this period.",
    monitoringScope: "Counts authenticated calls to the dashboard admin-access check. Repeated checks by the same account and outcome within five minutes are grouped.",
    limitations: "This report does not monitor failed password sign-ins, direct Firestore or Storage requests, Google Cloud IAM activity, or third-party provider accounts. A report with no recorded denials does not prove that no breach occurred.",
    lastDeniedAt: activity.lastDeniedAt || null
  };
}

module.exports = {
  buildDailySecurityReport,
  getSecurityReportPeriod,
  getThalasseryDateKey
};
