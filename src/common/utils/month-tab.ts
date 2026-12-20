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
