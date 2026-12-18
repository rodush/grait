export function percentagesFor(output, label) {
  const row = output.split("\n").find((line) => label.test(line));
  return row?.replace(label, "").match(/\d+(?:\.\d+)?/g) ?? [];
}
