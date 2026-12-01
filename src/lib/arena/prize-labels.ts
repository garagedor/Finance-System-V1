// Dependency-free (browser + server): short labels for a 317 LIVE ARENA prize line shown like a job row.

/** Short labels for a prize line shown like a job row: [where the address goes, where the payment method goes]. */
export function prizeRowLabels(label: string): [string, string] {
  const place = /· (1st place|2nd place|3rd place|Most Improved|place \d+) ·/.exec(label)?.[1] ?? "prize";
  const week = /week of (\d{4})-(\d{2})-(\d{2})/.exec(label);
  const share = /pays (\d+(?:\.\d+)?)% of/.exec(label);
  return [`🏆 Arena ${place}`, share ? `Manager ${share[1]}% share` : `Prize${week ? ` · week ${week[2]}/${week[3]}` : ""}`];
}
