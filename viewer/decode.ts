// Boundary validators for the viewer's JSON input. Keeping `typeof` here
// confines representation checks to type predicates the rest of the code
// can branch on.

export function isString(value: unknown): value is string {
  return typeof value === "string"
}

export function isNumber(value: unknown): value is number {
  return typeof value === "number"
}
