/**
 * Stable, readable outcome labels for the Russian scanner UI.
 *
 * Venue payloads use "Home"/"Away", "1"/"2", "H"/"A" and occasionally the
 * team name. Do not expose the raw English role to the operator: the scanner
 * uses П1 / X / П2 consistently.
 */
export function outcomeDisplayLabel(value: string): string {
  const label = value.trim();
  if (!label) return label;
  switch (label.toLowerCase()) {
    case 'home':
    case 'h':
    case '1':
    case 'team 1':
    case 'team1':
    case 'хозяева':
      return 'П1';
    case 'away':
    case 'a':
    case '2':
    case 'team 2':
    case 'team2':
    case 'гости':
      return 'П2';
    case 'draw':
    case 'x':
    case 'ничья':
      return 'X';
    default:
      return label.charAt(0).toUpperCase() + label.slice(1);
  }
}
