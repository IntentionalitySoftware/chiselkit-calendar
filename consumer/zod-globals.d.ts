// zod's declarations name the WHATWG URL class (z.url()), which ES2023 alone does not declare. This is the
// only ambient declaration the consumer has; @chiselkit/calendar's own declarations need none.
declare class URL {
  constructor(url: string, base?: string);
  readonly href: string;
}
