// Type surface for scripts/authority-registers.mjs (ADR-0053), which runs directly under `node`.
export interface RegisterRow {
  eik: string;
  name: string;
  /** Set where the row does not come from the register itself. */
  source?: string;
}
export interface RegisterDefinition {
  register: string;
  typeGroup: string;
  title: string;
  url: string;
  expected: number;
  eik: RegExp;
}
export interface Register extends RegisterDefinition {
  asOf: string;
  rows: RegisterRow[];
}

export const REGISTERS: RegisterDefinition[];
export function isValidEik(eik: string): boolean;
export function checkedRegister(
  definition: RegisterDefinition,
  file: { asOf: string; rows: RegisterRow[] },
): Register;
export function registerChecksum(rows: RegisterRow[]): number;
export function publicEnterprises(seed: string): { asOf: string; rows: RegisterRow[] };
export function seedSql(registers: Register[]): string;
export function expectedLines(registers: Register[]): string;
export function registerCheckSql(schema?: string): string;
export function isRegisterCheck(rows: unknown): boolean;
export function registerProblems(rows: Record<string, unknown>[]): string[];
export function assertAuthorityRegisters(
  query: (sql: string) => Record<string, unknown>[],
  where: string,
  options?: { categories?: boolean; checkSql?: string },
): void;
