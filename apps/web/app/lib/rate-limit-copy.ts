// What the Worker answers over each of its rate limits (workers/*-rate-limit.ts). The error page shows one of
// these texts when a page is refused, and no other text (error-copy.ts).
export const RATE_LIMIT_COPY = {
  pages: 'Твърде много отворени страници за кратко време. Опитай пак след минута.',
  search: 'Твърде много търсения за кратко време. Опитай пак след минута.',
  csv: 'Твърде много изтегляния на CSV за кратко време. Опитай пак след минута.',
  assistant: 'Твърде много заявки към асистента. Опитай отново след малко.',
} as const;
