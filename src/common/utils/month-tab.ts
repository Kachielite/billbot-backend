const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

// Matches tabs named purely after a month ("April", "MAY EXPENSES", "June 2026 bills"),
// but not ones that merely mention it ("May's birthday").
const MONTH_TAB = new RegExp(
  `^\\s*(${MONTHS.join('|')})(\\s+\\d{4})?(\\s+(expenses?|bills?|budget))?(\\s+\\d{4})?\\s*$`,
  'i',
);

/** The month (0-11) a tab is named after, or null if it is an ordinary tab. */
export function monthOfTab(name: string): number | null {
  const match = MONTH_TAB.exec(name);
  if (!match) return null;
  return MONTHS.findIndex((m) => m.toLowerCase() === match[1].toLowerCase());
}

/** The same tab name for another month: "April Expenses" → "November Expenses". */
export function renameTabForMonth(name: string, date: Date): string {
  const month = MONTHS[date.getUTCMonth()];
  return name
    .trim()
    .replace(/^[a-z]+/i, (old) => (old === old.toUpperCase() ? month.toUpperCase() : month))
    .replace(/\d{4}/, String(date.getUTCFullYear()));
}

const SAME_YEAR_WINDOW_MS = 60 * 24 * 60 * 60 * 1000; // tells this November's tab from last year's

/** Whether this is the open tab for the month that `date` falls in. */
export function isTabForMonth(
  tab: { name: string; status: string; createdAt: Date },
  date: Date,
): boolean {
  return (
    tab.status === 'active' &&
    monthOfTab(tab.name) === date.getUTCMonth() &&
    Math.abs(tab.createdAt.getTime() - date.getTime()) < SAME_YEAR_WINDOW_MS
  );
}

/** What to call a new month's tab, in the style the group already uses. */
export function nameForMonth(existing: Array<{ name: string }>, date: Date): string {
  const previous = existing.find((tab) => monthOfTab(tab.name) !== null);
  return renameTabForMonth(previous?.name ?? 'December 2026', date);
}
