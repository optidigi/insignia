export type Environment = 'production' | 'other' | 'sample';

/** Whose data a real dashboard shows, by its own address. Anything we don't know is not production. */
export const environmentOf = (origin: string): Environment =>
  origin === 'https://dashboard.insigniacustomizer.com' ? 'production' : 'other';
