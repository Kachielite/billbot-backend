const escape = (text: string) =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`).replace(/\n/g, '<br>');

/** People type some of this, so nothing in it may run or load when the email is opened. */
export function buildReportEmail(rows: Array<[string, string]>): string {
  const lines = rows.map(([label, value]) => `<p><b>${escape(label)}</b><br>${escape(value)}</p>`);
  return `<div style="font-family:sans-serif;font-size:15px">${lines.join('')}</div>`;
}
