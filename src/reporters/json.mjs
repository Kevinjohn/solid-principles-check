export function formatJsonReport(result) {
  return `${JSON.stringify(result, null, 2)}\n`;
}
