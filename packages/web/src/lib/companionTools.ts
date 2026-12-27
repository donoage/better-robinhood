export interface CompanionToolLink {
  readonly id: 'bigearnings' | 'bigtape';
  readonly name: string;
  readonly domain: string;
  readonly url: string;
  readonly tagline: string;
  readonly description: string;
  readonly keywords: readonly string[];
}

export const COMPANION_TOOLS: readonly CompanionToolLink[] = [
  {
    id: 'bigearnings',
    name: 'BigEarnings',
    domain: 'bigearnings.ai',
    url: 'https://bigearnings.ai/?utm_source=better-robinhood&utm_medium=app',
    tagline: 'Earnings transcripts, EPS surprises & estimates',
    description:
      'Live earnings transcripts, analyst estimates, EPS surprises & ownership shifts',
    keywords: [
      'bigearnings',
      'earnings',
      'transcripts',
      'eps',
      'estimates',
      'guidance',
      'companion',
    ],
  },
  {
    id: 'bigtape',
    name: 'BigTape',
    domain: 'bigtape.app',
    url: 'https://bigtape.app/?utm_source=better-robinhood&utm_medium=app',
    tagline: 'Dark pool prints & institutional block flow',
    description:
      'Unusually large lit and dark-pool block trades ranked against ticker history since 2016',
    keywords: [
      'bigtape',
      'dark',
      'pool',
      'darkpool',
      'block',
      'prints',
      'tape',
      'flow',
      'companion',
    ],
  },
] as const;

/**
 * Word-prefix matcher for Command Palette discovery.
 * Intentionally matches only explicit name/domain/keyword prefixes (never arbitrary
 * prose substrings) so valid stock tickers like UAL, NU, ALLY, or LIT never false-match.
 */
export function matchesCompanionToolQuery(
  tool: CompanionToolLink,
  queryTokens: readonly string[],
): boolean {
  if (queryTokens.length === 0) return true;
  const searchTerms = [
    tool.name.toLowerCase(),
    tool.domain.toLowerCase(),
    ...tool.domain.toLowerCase().split('.'),
    ...tool.keywords,
  ];
  return queryTokens.every((tok) => searchTerms.some((term) => term.startsWith(tok)));
}
