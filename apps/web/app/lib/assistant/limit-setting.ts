// How the assistant reads a limit from the environment. A damaged value gives undefined, which stops the
// route: a typo must not turn a limit into its default.

export const positiveInteger = (raw: string | undefined): number | undefined =>
  /^[1-9]\d{0,8}$/.test(raw ?? '') ? Number(raw) : undefined;

/** The limit, `absent` only when it is not set at all, or undefined when it is damaged. */
export const limitSetting = (raw: string | undefined, absent: number): number | undefined =>
  raw === undefined ? absent : positiveInteger(raw);
