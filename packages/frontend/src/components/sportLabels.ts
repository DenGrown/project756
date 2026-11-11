/** Human labels shared by the sport ribbon and the filter chips. */
export const SPORT_LABELS: Record<string, string> = {
  esports: 'Киберспорт',
  soccer: 'Футбол',
  basketball: 'Баскетбол',
  tennis: 'Теннис',
  'table-tennis': 'Наст. теннис',
  'ice-hockey': 'Хоккей',
  baseball: 'Бейсбол',
  volleyball: 'Волейбол',
  'american-football': 'Амер. футбол',
  'mixed-martial-arts': 'MMA',
  handball: 'Гандбол',
  cricket: 'Крикет',
  rugby: 'Регби',
  darts: 'Дартс',
  boxing: 'Бокс',
  snooker: 'Снукер',
  futsal: 'Футзал',
  badminton: 'Бадминтон',
  waterpolo: 'Водное поло',
};

export function sportLabel(sport: string): string {
  return SPORT_LABELS[sport] ?? sport;
}

/**
 * Fixed order of the regular-sport ribbon. Counts update in place; cards must
 * not jump around when a source produces a few more signals. Esports is a
 * separate group and is not part of this list.
 */
export const SPORT_ORDER: readonly string[] = [
  'soccer',
  'basketball',
  'tennis',
  'table-tennis',
  'ice-hockey',
  'volleyball',
  'baseball',
  'american-football',
  'mixed-martial-arts',
  'handball',
  'cricket',
  'rugby',
  'darts',
  'boxing',
  'snooker',
  'futsal',
  'badminton',
  'waterpolo',
];

export function sportRank(sport: string): number {
  const index = SPORT_ORDER.indexOf(sport);
  return index === -1 ? SPORT_ORDER.length + 1 : index;
}
