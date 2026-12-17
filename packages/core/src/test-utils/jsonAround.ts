export const jsonAround = (shape: (text: string) => unknown): number =>
  JSON.stringify(shape("")).length
